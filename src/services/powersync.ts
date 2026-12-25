import {
  CommonPowerSyncDatabase,
  CrudEntry,
  PowerSyncBackendConnector,
  SyncStreamConnectionMethod,
  UpdateType,
  type CrudTransaction,
} from '@powersync/common'
import type { SupabaseClient } from '@supabase/supabase-js'
import { chunk } from 'lodash-es'
import type { SyncResolver } from '@/sync/keys/resolver.js'
import { supabase, hasSupabaseAuthConfig, readPersistedSession } from '@/services/supabase.js'
import { classifyUploadError } from '@/services/uploadErrorClassifier.js'
import { sessionOfUser } from '@/services/accountSession.js'
import { replaceNul } from '@/utils/string.js'
import { holdTabWhile } from '@/utils/tabHold.js'
import { withLock } from '@/utils/webLock.js'
import { encryptUploadColumns, snapshotCekPerCall, type GetCek, type UploadMode } from '@/sync/transform.js'

// `§` references in this file cite docs/e2ee-design.html.

const powerSyncUrl = import.meta.env.VITE_POWERSYNC_URL?.trim()

const MAX_CRUD_ENTRIES_PER_UPLOAD_BATCH = 10_000
const MAX_TRANSACTIONS_PER_UPLOAD_BATCH = 25

/** Upper bound on CREATEs shipped in a single `apply_block_creates` RPC — same
 *  reasoning as {@link MAX_PATCHES_PER_SUPABASE_RPC}: that RPC runs one
 *  INSERT-or-touch per row inside one statement, so an uncapped batch (a bulk
 *  import lands as one big repo.tx and `collectUploadBatch` takes the first tx
 *  whole) would trip Postgres `statement_timeout`, which classifies transient and
 *  retries the oversized batch forever. */
export const MAX_CREATES_PER_SUPABASE_RPC = 500

/** Upper bound on patches shipped in a single `apply_block_patches` RPC.
 *  That RPC runs one UPDATE per patch (each firing the per-write server
 *  triggers) inside one statement, so an uncapped batch — a schema-swap
 *  reprojection or a bulk import lands as one big repo.tx, and
 *  `collectUploadBatch` always takes the first tx whole — runs tens of
 *  thousands of UPDATEs in one statement and trips Postgres
 *  `statement_timeout` (SQLSTATE 57014). A timeout classifies transient,
 *  so PowerSync retries the same oversized batch forever and the queue
 *  stops draining. Chunking keeps each RPC well under the timeout; the
 *  patches are column-narrow and idempotent, so splitting them across
 *  separate RPC transactions is safe. Mirrors `MAX_CREATES_PER_SUPABASE_RPC`. */
export const MAX_PATCHES_PER_SUPABASE_RPC = 500

export const hasPowerSyncServiceConfig = Boolean(powerSyncUrl)
export const hasRemoteSyncConfig = hasSupabaseAuthConfig && hasPowerSyncServiceConfig

/** Whether a session syncs: the build has the remote config and the user did
 *  not choose local-only. The boot and App's layout cache key must derive this
 *  the same way for App's first lookup to hit the prepared entry. */
export const remoteSyncEnabled = (localOnly: boolean): boolean => hasRemoteSyncConfig && !localOnly

type BlockUploadPayload = Record<string, unknown> & {id: string}

export type CompactedBlockOperation =
  | {
      kind: 'create'
      id: string
      payload: BlockUploadPayload
      order: number
    }
  | {
      kind: 'patch'
      id: string
      payload: Record<string, unknown>
      order: number
    }
  | {
      kind: 'delete'
      id: string
      order: number
    }

/** Seams the rejection-tolerant upload orchestrator pokes through so tests
 *  can mock the two side-effects (Supabase write + rejection-table write)
 *  without spinning up a real DB or HTTP client. The default wiring lives
 *  in `defaultUploadDeps` below. */
export interface UploadDeps {
  beforeUploadBatch?: () => Promise<void>
  applyOperations: (
    database: CommonPowerSyncDatabase,
    operations: readonly CompactedBlockOperation[],
  ) => Promise<void>
  recordRejection: (
    database: CommonPowerSyncDatabase,
    transaction: CrudTransaction,
    error: unknown,
  ) => Promise<void>
  /** Validate, compact and encrypt the original queue entries before transport. */
  prepareOperations?: (entries: readonly CrudEntry[]) => Promise<readonly CompactedBlockOperation[]>
}

/** Resolve a workspace's upload mode for the encrypt-on-upload decision. Answered
 *  for the ROW's own workspace, never the Repo's active one, so a write that
 *  lands while the active-workspace pin is moving is still sealed under the
 *  mode of the workspace it belongs to. The policy (mode pin, §6) is injected;
 *  production binds it to the §6 resolver in `repoProvider`. */
export type GetWorkspaceMode = (workspaceId: string) => UploadMode | Promise<UploadMode>

/** A recoverable hold leaves the operation in ps_crud for retry.
 * Pending local writes prevent the core from applying downloaded checkpoints. */
export class UploadHeldError extends Error {
  constructor(readonly workspaceId: string, reason = "the server says e2ee and this device's pin is not upgraded") {
    super(`upload held for ${workspaceId}: ${reason}`)
    this.name = 'UploadHeldError'
  }
}

class MissingUploadWorkspace extends Error {
  constructor() { super('Cannot upload block without workspace_id') }
}

const uploadWorkspaceId = (workspaceId: unknown): string => {
  if (typeof workspaceId !== 'string' || workspaceId.length === 0) throw new MissingUploadWorkspace()
  return workspaceId
}

/** Seal the content columns of each create/patch op whose workspace is e2ee,
 *  before they reach the wire (§9.2). Deletes and plaintext workspaces pass
 *  through untouched. */
const encryptUploadOps = async (
  ops: readonly CompactedBlockOperation[],
  getMode: GetWorkspaceMode,
  getCek: GetCek,
): Promise<CompactedBlockOperation[]> => {
  // The mode is constant per workspace, but a bulk upload (import,
  // reprojection, long-offline drain) carries up to ~10k ops — each
  // `getMode` is a synchronous localStorage read, so resolving it per op
  // means thousands of main-thread reads + awaits for one value per
  // workspace. Memoize per workspaceId (mirrors `materializabilityByWs` in
  // syncObserver/materialize.ts).
  const modeByWs = new Map<string, UploadMode>()
  const resolveMode = async (workspaceId: string): Promise<UploadMode> => {
    const cached = modeByWs.get(workspaceId)
    if (cached !== undefined) return cached
    const resolved = await getMode(workspaceId)
    modeByWs.set(workspaceId, resolved)
    return resolved
  }

  // One key read per workspace per call; the next call reads the store again.
  const batchCek = snapshotCekPerCall(getCek)

  const out: CompactedBlockOperation[] = []
  for (const op of ops) {
    // Never held, because never queued: blocks have no DELETE upload trigger (a
    // soft delete is a PATCH, which carries workspace_id and is held like any).
    if (op.kind === 'delete') {
      out.push(op)
      continue
    }
    const workspaceId = uploadWorkspaceId(op.payload.workspace_id)
    const mode = await resolveMode(workspaceId)
    if (mode === 'hold') throw new UploadHeldError(workspaceId)
    if (mode === 'none') {
      out.push(op)
      continue
    }
    const payload = await encryptUploadColumns(op.id, workspaceId, op.payload, mode, batchCek)
    out.push(
      op.kind === 'create'
        ? { ...op, payload: payload as BlockUploadPayload }
        : { ...op, payload },
    )
  }
  return out
}

/** Per-row apply primitives that `applyCompactedBlockOperations` dispatches
 *  to. Factored out so tests can substitute a controllable sink and assert
 *  which path each operation took. The default sink wires to Supabase. */
export interface BlockUploadSink {
  createRows: (rows: readonly BlockUploadPayload[]) => Promise<void>
  applyPatches: (
    patches: ReadonlyArray<{id: string; payload: Record<string, unknown>}>,
  ) => Promise<void>
  deleteRow: (id: string) => Promise<void>
}

// Per-id accumulator used by `compactBlockCrudEntries`.
//
// PATCHes that share a transaction with the create are folded into the
// create's payload (`createTxId` tracks which tx the create came from), so
// the bootstrap pattern `tx.create({props: {}}) → addTypeInTx (PATCH)`
// emits a single insert-or-skip CREATE rather than CREATE+PATCH — without
// fusion the PATCH overwrites the server's `properties_json` and wipes
// preferences when a deterministic-id row already exists server-side.
//
// PATCHes from a DIFFERENT tx than the create stay in the separate `patch`
// slot so they still emit as their own wire op: the CREATE may be a no-op
// insert-or-skip (server already has the row), but the cross-tx PATCH is a
// user-intentional edit that must land regardless. Its references may be an
// exception: see `splitCreatedReferences`.
type PerBlockState = {
  id: string
  order: number
  create?: BlockUploadPayload
  createTxId?: number
  patch?: Record<string, unknown>
  deleted?: true
}

const assertSupabase = () => {
  if (!supabase) {
    throw new Error('Supabase is not configured')
  }

  return supabase
}

/** A failed PostgREST upload request, as a named `Error`.
 *
 *  postgrest-js returns its errors as plain objects (the PostgREST envelope, or
 *  any other JSON error body as is). PowerSync's worker reports a thrown value
 *  without a string `name` and `message` as "Non-Error rejection", dropping the
 *  message, so the upload path never throws those objects raw. `toJSON` is the
 *  envelope a quarantine record stores in `ps_crud_rejected.error_message`,
 *  which the rejection dialog parses back into message, code, details and hint. */
class PostgrestUploadError extends Error {
  readonly code: unknown
  readonly details: unknown
  readonly hint: unknown

  constructor(body: Record<string, unknown>, readonly status: number) {
    super(typeof body.message === 'string' && body.message !== '' ? body.message : JSON.stringify(body))
    this.name = 'PostgrestError'
    this.code = body.code
    this.details = body.details
    this.hint = body.hint
  }

  toJSON() {
    return {message: this.message, code: this.code, details: this.details, hint: this.hint, status: this.status}
  }
}

/** Throw a Supabase/PostgREST error with the HTTP `status` attached.
 *
 *  PostgREST returns the HTTP status as a SIBLING of `{error}` in the
 *  response tuple — it is never a field on the `PostgrestError` object
 *  (which carries only `{message, details, hint, code}`). The upload-error
 *  classifier keys its 4xx handling off `err.status`, so unless the status is
 *  threaded onto the thrown error that handling is dead: a codeless 4xx (a
 *  generic 400, a 413, or any non-JSON body postgrest-js surfaces as
 *  `{message: body}` with no `code`) would fall through to `transient` and
 *  PowerSync would retry the same batch forever — the original queue jam. With
 *  the status attached, the classifier routes a non-retryable 4xx to
 *  `ambiguous` (bounded retry, then quarantine) and keeps the retryable subset
 *  (401/403/408/429) transient. See `uploadErrorClassifier.ts` and issue #190. */
const throwWithHttpStatus = (error: object, status: number): never => {
  throw new PostgrestUploadError(error as Record<string, unknown>, status)
}

const blockPayloadFromPut = (entry: CrudEntry): BlockUploadPayload => ({
  ...(entry.opData ?? {}),
  id: entry.id,
})

/** Wire-only PATCH key (issue #381): the row-version the edit was made
 *  against, stamped by the upload trigger from `OLD.updated_at`. Not a
 *  `blocks` column — see `blockUploadPatchJsonSql` in clientSchema.ts. */
const BASE_VERSION_KEY = 'base_updated_at'

/** Merge a later PATCH's columns over an earlier one, keeping the EARLIER
 *  base version — including when the earlier one HAS no base.
 *
 *  Every other column is last-write-wins — the newest value is the one to
 *  ship. The base is the exact opposite: it is a claim about the server
 *  state the burst STARTED from, and only the first patch in the burst
 *  knows that. Each subsequent local edit's trigger captured the previous
 *  LOCAL stamp as its base (the row is already dirty), which the server has
 *  never seen. Taking the last one would make an un-drifted burst look
 *  drifted (harmless — one extra echo) and, worse, could make a genuinely
 *  drifted burst look clean when the last local stamp happens to equal the
 *  server's current version, silently reintroducing #381.
 *
 *  An ABSENT base on the earlier patch is not "no opinion", it is the
 *  strongest opinion the protocol has: unknown base ⇒ assume drift. That
 *  happens for real during a version upgrade — `ps_crud` is persistent, so a
 *  PATCH queued offline by the previous bundle carries no base while a PATCH
 *  queued after the reload does. Letting the spread inherit the later base
 *  there would assert a starting point this burst never had, which is exactly
 *  the "looks clean but isn't" case above. So absence wins too, and the merged
 *  patch reaches the server with no base at all — which it reads as drifted. */
const mergePatchPayloads = (
  earlier: Record<string, unknown>,
  later: Record<string, unknown>,
): Record<string, unknown> => {
  const merged = {...earlier, ...later}
  if (BASE_VERSION_KEY in earlier) {
    merged[BASE_VERSION_KEY] = earlier[BASE_VERSION_KEY]
  } else {
    delete merged[BASE_VERSION_KEY]
  }
  return merged
}

/** `references_json` is computed from `content` and `properties_json`, so it
 *  ships with the operation that carries them. After a create, a patch holding
 *  neither has references computed from the created row: they go into the
 *  create, because the server ignores a create whose id exists and would apply
 *  the patch to a row they do not describe.
 *
 *  The rest of the patch still ships, even when only its stamps are left: its
 *  base is what tells the server this device has not seen the existing row, and
 *  so makes the echo newer than the local copy.
 *
 *  Accepted: a merge or rename retarget can also write references alone. Made
 *  in the same batch as an ignored create, it is ignored too, until the next
 *  parse of the block. Not covered: a create uploaded in an earlier batch
 *  than its references. */
const splitCreatedReferences = (
  create: BlockUploadPayload,
  patch: Record<string, unknown>,
): {create: BlockUploadPayload; patch: Record<string, unknown>} => {
  if (!('references_json' in patch) || 'content' in patch || 'properties_json' in patch) {
    return {create, patch}
  }
  const {references_json, ...rest} = patch
  return {create: {...create, references_json}, patch: rest}
}

const compactBlockCrudEntries = (entries: readonly CrudEntry[]): CompactedBlockOperation[] => {
  const byId = new Map<string, PerBlockState>()

  for (const [order, entry] of entries.entries()) {
    if (entry.table !== 'blocks') {
      throw new Error(`Unsupported table in upload queue: ${entry.table}`)
    }

    const existing = byId.get(entry.id)

    if (entry.op === UpdateType.PUT) {
      // A fresh PUT supersedes any prior state for this id in the batch —
      // it's a full row snapshot at INSERT time. Subsequent PATCHes in
      // this batch will fuse into the create or accumulate separately
      // depending on whether they share the PUT's tx (see PATCH branch).
      byId.set(entry.id, {
        id: entry.id,
        order,
        create: blockPayloadFromPut(entry),
        createTxId: entry.transactionId,
      })
      continue
    }

    if (entry.op === UpdateType.PATCH) {
      const patchData = entry.opData ?? {}
      // A PATCH that follows a DELETE in the same batch is a no-op (we
      // already decided the row is gone). This is defensive — repo.tx
      // shouldn't produce that sequence.
      if (existing?.deleted) continue

      // Same-tx fusion: when the PATCH shares the create's tx, merge its
      // columns into the create payload. The PATCH carries the final
      // post-update value for each column it touches, so `{...create,
      // ...patch}` is the right merge direction.
      if (
        existing?.create
        && existing.createTxId !== undefined
        && existing.createTxId === entry.transactionId
      ) {
        // Drop the wire-only base on the way into a CREATE payload: creates go
        // to `apply_block_creates`, which has no drift concept (an INSERT has
        // no prior version, and the ON CONFLICT branch is a no-op TOUCH that
        // must NOT advance the stamp — see #244). Its closed column list would
        // ignore the key anyway; stripping keeps the create payload to real
        // columns so a future strict-payload check can't trip on it.
        const createColumns = {...patchData}
        delete createColumns[BASE_VERSION_KEY]
        byId.set(entry.id, {
          ...existing,
          create: {...existing.create, ...createColumns},
        })
        continue
      }

      byId.set(entry.id, {
        id: entry.id,
        order: existing?.order ?? order,
        create: existing?.create,
        createTxId: existing?.createTxId,
        patch: existing?.patch ? mergePatchPayloads(existing.patch, patchData) : patchData,
      })
      continue
    }

    if (entry.op === UpdateType.DELETE) {
      // DELETE clears prior create/patch in the batch — they cancel out.
      // Soft-delete UPDATEs come through as PATCH ops (deleted=1), not
      // DELETE, so this only fires for hard deletes (not v1).
      byId.set(entry.id, {
        id: entry.id,
        order,
        deleted: true,
      })
      continue
    }

    throw new Error(`Unsupported CRUD operation: ${entry.op}`)
  }

  const operations: CompactedBlockOperation[] = []
  for (const state of byId.values()) {
    if (state.deleted) {
      operations.push({kind: 'delete', id: state.id, order: state.order})
      continue
    }
    const {create, patch} = state.create && state.patch
      ? splitCreatedReferences(state.create, state.patch)
      : state
    if (create) operations.push({kind: 'create', id: state.id, payload: create, order: state.order})
    if (patch) operations.push({kind: 'patch', id: state.id, payload: patch, order: state.order})
  }

  return operations.sort((left, right) => left.order - right.order)
}

/**
 * The creates as RPC-sized chunks, each a separate server transaction.
 *
 * Two rules, both load-bearing:
 *  - A parent is never in a LATER chunk than its child: the parent self-FK is
 *    DEFERRABLE within one transaction, not across them.
 *  - A row and the rows created under it share a chunk whenever that subtree
 *    fits in one. The server keeps the first create of an id, so a block two
 *    devices both create (at a deterministic id) must win or lose together
 *    with its own rows; split across two RPCs, a peer's upload landing between
 *    them would take the block from one device and its property machinery
 *    from the other. A subtree bigger than `cap` is split at its root: the
 *    root first, then its child subtrees, each kept whole where it fits.
 */
const chunkBlockUpserts = (
  rows: readonly BlockUploadPayload[],
  cap: number,
): BlockUploadPayload[][] => {
  const byId = new Map(rows.map(row => [row.id, row]))
  const parentOf = (row: BlockUploadPayload): BlockUploadPayload | undefined =>
    typeof row.parent_id === 'string' ? byId.get(row.parent_id) : undefined
  const children = new Map<string, BlockUploadPayload[]>()
  for (const row of rows) {
    const parent = parentOf(row)
    if (parent === undefined) continue
    const siblings = children.get(parent.id)
    if (siblings) siblings.push(row)
    else children.set(parent.id, [row])
  }

  // Preorder, so every parent precedes its children.
  const placed = new Set<string>()
  const subtree = (root: BlockUploadPayload): BlockUploadPayload[] => {
    const out: BlockUploadPayload[] = []
    const stack = [root]
    while (stack.length > 0) {
      const row = stack.pop()!
      if (placed.has(row.id)) continue
      placed.add(row.id)
      out.push(row)
      stack.push(...[...(children.get(row.id) ?? [])].reverse())
    }
    return out
  }

  const chunks: BlockUploadPayload[][] = []
  let current: BlockUploadPayload[] = []
  const add = (unit: BlockUploadPayload[]) => {
    if (current.length + unit.length > cap) {
      if (current.length > 0) chunks.push(current)
      current = []
    }
    current.push(...unit)
  }
  const place = (root: BlockUploadPayload) => {
    const whole = subtree(root)
    if (whole.length <= cap) {
      add(whole)
      return
    }
    // Too big for one transaction: un-place it and lay it out root first.
    for (const row of whole) placed.delete(row.id)
    placed.add(root.id)
    add([root])
    for (const child of children.get(root.id) ?? []) place(child)
  }

  for (const row of rows) {
    if (parentOf(row) === undefined && !placed.has(row.id)) place(row)
  }
  // What no root reaches hangs off a parent cycle (a self-parented row is one):
  // enter each cycle at the member found by walking up from the first unplaced
  // row, so one of its edges is reversed and every row below it still follows
  // its parent.
  for (const row of rows) {
    if (placed.has(row.id)) continue
    const walked = new Set<string>()
    let entry = row
    while (!walked.has(entry.id)) {
      walked.add(entry.id)
      entry = parentOf(entry)!
    }
    place(entry)
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

/** How long one upload request may run before it is aborted. A request that
 *  never settles would hold the upload lock ({@link uploadLockName}) against
 *  every later pass. Well above the server's statement timeout, so a request
 *  still running at the deadline is one the server is no longer executing.
 *  The abort surfaces as a codeless `status: 0` error, which classifies
 *  transient: the pass throws and the queue is retried. */
const UPLOAD_REQUEST_TIMEOUT_MS = 30_000
const uploadRequestDeadline = (): AbortSignal => AbortSignal.timeout(UPLOAD_REQUEST_TIMEOUT_MS)

/** Sends one upload request as `userId`. The session is read per request, not
 *  per pass: another account can sign in while a pass runs. The error has no
 *  code or status, so it classifies transient and the edits stay queued. */
const sendUpload = async <R>(userId: string, request: (client: SupabaseClient) => UploadRequest<R>): Promise<R> => {
  const client = assertSupabase()
  const session = await sessionOfUser(client, userId)
  if (!session) throw new Error('Not signed in to the account these changes belong to')
  return request(client)
    .setHeader('Authorization', `Bearer ${session.access_token}`)
    .abortSignal(uploadRequestDeadline())
}
interface UploadRequest<R> {
  setHeader(name: string, value: string): {abortSignal(signal: AbortSignal): PromiseLike<R>}
}

/** Ships every PATCH in the compacted batch as a single
 *  `apply_block_patches` RPC call. The server-side function loops the
 *  patches array and runs one column-narrow UPDATE per element, with the
 *  same semantics PostgREST `.update()` gave us before — just packed into
 *  one HTTP round trip instead of N. Per-key `properties_json` merge is
 *  out of scope here (see #51); each patch in the array writes its
 *  specified columns to its specified row id.
 *
 *  Server-missing rows raise SQLSTATE `P0002` inside the RPC, which
 *  rolls back the function's transaction so partial sibling UPDATEs do
 *  not commit. PostgREST surfaces the SQLSTATE on the error's `code`
 *  field; `uploadErrorClassifier` classifies it as permanent and the
 *  orchestrator's per-tx fallback (`uploadTransactionsWithFallback`)
 *  quarantines that single tx. */
const applyBlockPatchesRpc = async (
  userId: string,
  patches: ReadonlyArray<{id: string; payload: Record<string, unknown>}>,
) => {
  if (patches.length === 0) return

  // Chunk so one RPC never runs more than MAX_PATCHES_PER_SUPABASE_RPC
  // server-side UPDATEs in a single statement (see the constant for why).
  for (const batch of chunk(patches, MAX_PATCHES_PER_SUPABASE_RPC)) {
    console.debug('[powersync] PATCH batch', batch.length)
    const payload = batch.map(patch => ({id: patch.id, ...patch.payload}))
    const {error, status} = await sendUpload(userId, client => client.rpc('apply_block_patches', {patches: payload}))

    if (error) {
      throwWithHttpStatus(error, status)
    }
  }
}

const applyBlockDelete = async (userId: string, id: string) => {
  console.debug('[powersync] DELETE', id)
  // eslint-disable-next-line no-restricted-syntax -- programmatic delete: Supabase query builder, not a Block
  const {error, status} = await sendUpload(userId, client => client.from('blocks').delete().eq('id', id))

  if (error) {
    throwWithHttpStatus(error, status)
  }
}

// Insert-or-TOUCH on the id PK, via the `apply_block_creates` RPC. Used for
// client-originated CREATEs so a deterministic-id collision with an existing
// server row PRESERVES the server's state — user-prefs, user-page, and ui-state
// bootstrap on a fresh client all rely on this. Subsequent PATCH ops in the same
// batch still carry the user's intentional edits.
//
// Why an RPC and not `.upsert(..., {ignoreDuplicates:true})`: `DO NOTHING`
// preserves the server row but writes no heap tuple, so a client that raced the
// create against sync gets NO echo and strands an insert-or-skip phantom
// (issue #336 / #244). The RPC does `ON CONFLICT DO UPDATE SET updated_at =
// blocks.updated_at` — a no-op touch that changes no data but emits a WAL change,
// so PowerSync re-sends the authoritative row down and the observer reconciles
// the phantom via the normal sync path. This replaces the whole client-side
// self-heal outbox. See the migration for the full rationale + trigger analysis.
const applyBlockCreates = async (userId: string, rows: readonly BlockUploadPayload[]) => {
  if (rows.length === 0) return

  // Chunk for the same reason apply_block_patches does (see
  // MAX_CREATES_PER_SUPABASE_RPC): keep each RPC's per-row INSERT count under the
  // statement timeout. How the chunks are cut is `chunkBlockUpserts`'s.
  for (const batch of chunkBlockUpserts(rows, MAX_CREATES_PER_SUPABASE_RPC)) {
    console.debug('[powersync] CREATE batch', batch.length)
    const {error, status} = await sendUpload(userId, client => client.rpc('apply_block_creates', {creates: batch}))

    if (error) {
      throwWithHttpStatus(error, status)
    }
  }
}

const applyCompactedBlockOperations = async (
  _database: CommonPowerSyncDatabase,
  operations: readonly CompactedBlockOperation[],
  sink: BlockUploadSink,
) => {
  const creates: BlockUploadPayload[] = []
  const patches: Array<{id: string; payload: Record<string, unknown>}> = []
  const deletes: string[] = []

  for (const operation of operations) {
    if (operation.kind === 'create') {
      creates.push(operation.payload)
    } else if (operation.kind === 'patch') {
      patches.push({id: operation.id, payload: operation.payload})
    } else {
      deletes.push(operation.id)
    }
  }

  // Creates establish missing rows before patches and preserve existing rows on replay.
  await sink.createRows(creates)

  if (patches.length > 0) {
    await sink.applyPatches(patches)
  }

  for (const id of deletes) {
    await sink.deleteRow(id)
  }
}

/** Production sink: Supabase, under `userId`'s own session. Tests pass a mock
 *  sink to `applyCompactedBlockOperations` so they can assert which path each
 *  operation took. */
const supabaseUploadSink = (userId: string): BlockUploadSink => ({
  createRows: rows => applyBlockCreates(userId, rows),
  applyPatches: patches => applyBlockPatchesRpc(userId, patches),
  deleteRow: id => applyBlockDelete(userId, id),
})

const collectUploadBatch = async (
  database: CommonPowerSyncDatabase,
): Promise<CrudTransaction[]> => {
  const transactions: CrudTransaction[] = []
  const iterator = database.getCrudTransactions()[Symbol.asyncIterator]()
  let entryCount = 0

  while (
    transactions.length < MAX_TRANSACTIONS_PER_UPLOAD_BATCH &&
    (transactions.length === 0 || entryCount < MAX_CRUD_ENTRIES_PER_UPLOAD_BATCH)
  ) {
    const next = await iterator.next()
    if (next.done || !next.value) break
    transactions.push(next.value)
    entryCount += next.value.crud.length
  }

  return transactions
}

/** Records a permanently-rejected upload to the `ps_crud_rejected`
 *  quarantine table so the bucket can keep draining. The row preserves
 *  enough context (original ps_crud id, tx id, full envelope, error
 *  code + message, wall-clock time) for a later UI surface or for
 *  manual inspection via `kmagent sql`. */
const recordRejectionToTable = async (
  database: CommonPowerSyncDatabase,
  transaction: CrudTransaction,
  error: unknown,
): Promise<void> => {
  const errorCode = errorCodeOf(error)
  const errorMessage = errorMessageOf(error)
  const rejectedAt = Date.now()
  const txId = transaction.transactionId ?? transaction.crud[0]?.transactionId ?? 0

  // Preserve every entry in the rejected tx — a single CrudTransaction can
  // carry many CrudEntries (multi-row repo.tx). We write one ps_crud_rejected
  // row per entry so a future UI can count "N changes couldn't sync" directly.
  //
  // Atomic + idempotent: the whole set runs in one writeTransaction, so a
  // mid-loop INSERT failure rolls back cleanly (never a partial record), and
  // each entry replaces its own earlier record, so a re-run changes nothing.
  // Without that, a failure between recording and the caller's complete() —
  // which is a separate step — would re-insert duplicate rows for this tx on the
  // next upload pass (the tx isn't drained, so it's quarantined again). Its own
  // only: `retryRejectedUpload` can leave other records of this transaction
  // behind, and they are the only copy of what they hold.
  await database.writeTransaction(async tx => {
    // One statement: only `tx_id` is indexed, so a delete per entry would walk
    // the transaction's records once for each of them.
    await tx.execute(
      `DELETE FROM ps_crud_rejected WHERE tx_id = ? AND original_id IN (SELECT value FROM json_each(?))`,
      [txId, JSON.stringify(transaction.crud.map(entry => entry.clientId))],
    )
    for (const entry of transaction.crud) {
      await tx.execute(
        `INSERT INTO ps_crud_rejected
           (original_id, tx_id, data, error_code, error_message, rejected_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          entry.clientId,
          txId,
          JSON.stringify(crudEntryEnvelope(entry)),
          errorCode,
          errorMessage,
          rejectedAt,
        ],
      )
    }
  })
}

const errorCodeOf = (error: unknown): string | null => {
  if (typeof error === 'object' && error !== null) {
    const candidate = (error as {code?: unknown; status?: unknown}).code
      ?? (error as {status?: unknown}).status
    if (typeof candidate === 'string' || typeof candidate === 'number') {
      return String(candidate)
    }
  }
  return null
}

const errorMessageOf = (error: unknown): string => {
  if (error instanceof PostgrestUploadError) return JSON.stringify(error)
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

/** Reconstruct the JSON envelope that the upload-routing triggers wrote
 *  into `ps_crud.data` (see clientSchema.ts). Keeping the same shape
 *  here means a rejected row carries the exact wire payload, so the
 *  rejection log reads symmetrically with the original queue. */
const crudEntryEnvelope = (entry: CrudEntry): Record<string, unknown> => {
  const opName =
    entry.op === UpdateType.PUT ? 'PUT'
    : entry.op === UpdateType.PATCH ? 'PATCH'
    : 'DELETE'
  const data = entry.opData ?? {}
  return entry.op === UpdateType.DELETE
    ? {op: opName, type: entry.table, id: entry.id}
    : {op: opName, type: entry.table, id: entry.id, data}
}

/** Writes store no U+0000 in `content`, but a row stored or queued before they
 *  were made to can carry one. */
const withSendableContent = (op: CompactedBlockOperation): CompactedBlockOperation => {
  if (op.kind === 'delete' || typeof op.payload.content !== 'string') return op
  const content = replaceNul(op.payload.content)
  return op.kind === 'create'
    ? {...op, payload: {...op.payload, content}}
    : {...op, payload: {...op.payload, content}}
}

const prepareBlockUpload = async (entries: readonly CrudEntry[], mode: GetWorkspaceMode, cek: GetCek) => {
  // Compaction merges payloads. A later patch must never supply a missing
  // workspace ID for the earlier transaction that actually needs quarantine.
  for (const entry of entries) {
    if (entry.op !== UpdateType.DELETE) uploadWorkspaceId(entry.opData?.workspace_id)
  }
  return encryptUploadOps(compactBlockCrudEntries(entries).map(withSendableContent), mode, cek)
}

const makeUploadDeps = (
  userId: string,
  getWorkspaceMode: GetWorkspaceMode,
  getCek: GetCek,
): UploadDeps => ({
  applyOperations: (database, operations) =>
    applyCompactedBlockOperations(database, operations, supabaseUploadSink(userId)),
  recordRejection: recordRejectionToTable,
  prepareOperations: entries => prepareBlockUpload(entries, getWorkspaceMode, getCek),
})

/** How many upload passes an `ambiguous` tx (a suspected-permanent 4xx with no
 *  confirming code) is retried before it's quarantined. The first
 *  `AMBIGUOUS_RETRY_BUDGET - 1` passes re-throw (so PowerSync retries and a
 *  transient blip can clear); the last records the rejection and completes,
 *  draining the tx so the queue doesn't jam forever on a real permanent error.
 *  Counts are kept per `transactionId` for the lifetime of the connector (in
 *  memory — a restart resets the budget, which is itself a fresh "try again"). */
export const AMBIGUOUS_RETRY_BUDGET = 5

/** Records one more failed pass for an `ambiguous` tx and reports whether its
 *  retry budget is now spent. A tx with no stable `transactionId` can't be
 *  tracked across passes, so it's treated as already-exhausted (quarantine now)
 *  rather than retried unbounded. */
const ambiguousBudgetExhausted = (
  attempts: Map<number, number>,
  transaction: CrudTransaction,
): boolean => {
  const id = transaction.transactionId
  if (id === undefined) return true
  const next = (attempts.get(id) ?? 0) + 1
  attempts.set(id, next)
  return next >= AMBIGUOUS_RETRY_BUDGET
}

/** Clears a tx's ambiguous retry counter once it has drained (succeeded or been
 *  quarantined), so the map stays bounded by the count of currently-stuck txs. */
const forgetAmbiguousAttempts = (
  attempts: Map<number, number>,
  transaction: CrudTransaction,
): void => {
  if (transaction.transactionId !== undefined) attempts.delete(transaction.transactionId)
}

/** Optimistic-batch / pessimistic-per-tx upload orchestrator.
 *
 *  Happy path: one compacted batch → one applyOperations call → complete
 *  the tail tx (which drains every preceding tx from ps_crud). Identical
 *  perf to the original handler.
 *
 *  On ANY batch failure: drop into the per-tx fallback. We do NOT fast-path a
 *  transient error back into a whole-batch retry — applyOperations runs creates
 *  before patches, so a transient failure on a later op can leave the earlier
 *  creates already landed server-side, and re-throwing the whole batch would
 *  replay them every retry. Because the create path is now insert-or-TOUCH (ON
 *  CONFLICT DO UPDATE, not DO NOTHING), each replay is a real WAL write + a
 *  fleet-wide echo — unbounded amplification for the life of the transient.
 *  Per-tx draining bounds it to the succeeded PREFIX: every tx before the first
 *  failing one drains (one extra per-tx pass — complete() is a prefix
 *  checkpoint) so those creates stop re-touching. The failing tx and the suffix
 *  after it still retry — and their creates still re-touch — each pass until the
 *  transient clears; the win is the prefix, which for the common ordering (a
 *  create backlog queued ahead of a later edit) is all of it.
 *  The per-tx fallback applies each tx individually and classifies its error
 *  (see uploadErrorClassifier): complete() on success; re-throw (retry) on a
 *  transient error; record to ps_crud_rejected + complete() (quarantine) on a
 *  permanent error; and on an ambiguous error retry it across
 *  AMBIGUOUS_RETRY_BUDGET upload passes, then quarantine. This way one bad tx no
 *  longer jams the bucket — the rest of the queue drains and the bad one lands
 *  in ps_crud_rejected for inspection.
 *
 *  Encrypt-on-upload (§9.2) is part of that isolation: a tx for an e2ee
 *  workspace whose key is momentarily missing/unreadable, or for a workspace
 *  whose upload is held ({@link UploadHeldError}), makes upload preparation throw.
 *  The BATCH encryption is guarded so that failure DOESN'T abort the whole
 *  preflight — it falls through to the per-tx loop, which drains every
 *  earlier (encryptable) tx and then stops at the un-encryptable one (its
 *  per-tx preparation throws out of the loop). `complete()` is a checkpoint
 *  that drains all PRECEDING txs, so we can't skip the bad tx and complete a
 *  later one — instead PowerSync retries from it once the key is back. A
 *  missing key is treated as transient (retry), never a rejection (which would
 *  discard the edit). */
const uploadTransactionsWithFallback = async (
  database: CommonPowerSyncDatabase,
  transactions: readonly CrudTransaction[],
  deps: UploadDeps,
  ambiguousAttempts: Map<number, number> = new Map(),
): Promise<void> => {
  const prepare = deps.prepareOperations ?? compactBlockCrudEntries
  const quarantine = async (transaction: CrudTransaction, error: unknown) => {
    console.warn(`[powersync] tx ${transaction.transactionId} rejected — quarantining`, error)
    await deps.recordRejection(database, transaction, error)
    await transaction.complete()
    forgetAmbiguousAttempts(ambiguousAttempts, transaction)
  }

  // Guard the batch encryption: if a tx in the batch can't be encrypted (e2ee
  // key unavailable), fall through to the per-tx fallback rather than aborting
  // the whole batch before any of it can drain.
  let batchOps: readonly CompactedBlockOperation[] | null = null
  try {
    batchOps = await prepare(transactions.flatMap(t => t.crud))
  } catch (err) {
    // A hold recurs on every retry until the pin is upgraded, so it is not news.
    if (err instanceof UploadHeldError) console.debug('[powersync] batch holds a write —', err.message)
    else console.warn('[powersync] batch encryption failed — isolating per tx', err)
  }

  if (batchOps) {
    try {
      await deps.applyOperations(database, batchOps)
      await transactions[transactions.length - 1]?.complete()
      // The whole batch drained — clear any ambiguous retry counters it carried
      // (an earlier pass's transient blip cleared and the batch went through).
      for (const transaction of transactions) {
        forgetAmbiguousAttempts(ambiguousAttempts, transaction)
      }
      return
    } catch (err) {
      // ANY batch error (transient included) drops into the per-tx loop — see
      // the function doc above for why we don't fast-path a transient back into
      // a whole-batch retry (it would re-touch every already-landed create each
      // pass, now that the create path is insert-or-TOUCH). The loop drains the
      // succeeded prefix and re-throws the still-failing tx, classifying each
      // (transient → re-throw, ambiguous → retry-budget, permanent → quarantine).
      console.warn(
        `[powersync] batch upload failed — isolating ${transactions.length} tx(s)`,
        err,
      )
    }
  }

  // Per-tx fallback. Within-tx compaction still runs so the bootstrap
  // PUT+PATCH fusion (clientSchema.ts upload triggers + addTypeInTx) is
  // preserved — losing it would clobber properties_json on a server row
  // the deterministic-id bootstrap already created.
  for (const transaction of transactions) {
    let txOps: readonly CompactedBlockOperation[]
    try {
      txOps = await prepare(transaction.crud)
    } catch (err) {
      // A key or mode lookup may recover. Only a malformed envelope is permanent.
      if (!(err instanceof MissingUploadWorkspace)) throw err
      await quarantine(transaction, err)
      continue
    }
    try {
      await deps.applyOperations(database, txOps)
      await transaction.complete()
      forgetAmbiguousAttempts(ambiguousAttempts, transaction)
    } catch (err) {
      const classification = classifyUploadError(err)
      if (classification === 'transient') {
        console.error('[powersync] per-tx upload failed (transient, will retry)', err)
        throw err
      }
      // An ambiguous error (a suspected-permanent 4xx with no confirming code)
      // is retried across a few upload passes before we give up: re-throw until
      // the budget is spent, then fall through to quarantine. A genuinely
      // transient blip clears within the budget; a real permanent error
      // quarantines instead of jamming the queue forever.
      if (classification === 'ambiguous' && !ambiguousBudgetExhausted(ambiguousAttempts, transaction)) {
        console.warn(
          `[powersync] tx ${transaction.transactionId} ambiguous upload error — retrying`,
          err,
        )
        throw err
      }
      await quarantine(transaction, err)
    }
  }
}

const runUploadLoop = async (
  database: CommonPowerSyncDatabase,
  deps: UploadDeps,
  ambiguousAttempts: Map<number, number>,
): Promise<void> => {
  while (true) {
    const transactions = await collectUploadBatch(database)
    if (transactions.length === 0) break
    // Check the queue after collecting the exact batch, outside per-tx
    // rejection handling. A later batch can contain writes queued during an RPC.
    await deps.beforeUploadBatch?.()
    await uploadTransactionsWithFallback(database, transactions, deps, ambiguousAttempts)
  }
}

const fetchCredentials = async (userId: string) => {
  const client = assertSupabase()

  // getSession() refreshes an expired token before resolving; offline
  // that fails (and can hang on retries). Fall back to the last
  // persisted session so we still hand PowerSync a token to retry the
  // connection with once the network returns — and return null instead
  // of throwing when there's truly nothing, so an offline boot doesn't
  // spam the console with refresh failures.
  let session = readPersistedSession()
  try {
    const {data, error} = await client.auth.getSession()
    if (error) throw error
    if (data.session) session = data.session
  } catch (error) {
    if (!session) {
      console.debug('[powersync] fetchCredentials: no session available (offline?)', error)
      return null
    }
  }

  // Another account's token would stream that account's rows into this database.
  if (session?.user.id !== userId || !session.access_token || !powerSyncUrl) {
    return null
  }

  return {
    endpoint: powerSyncUrl,
    token: session.access_token,
    expiresAt: session.expires_at
      ? new Date(session.expires_at * 1000)
      : undefined,
  }
}

/** The Web Lock one upload pass holds, per database file. */
export const uploadLockName = (dbFilename: string): string => `km-upload-${dbFilename}`

/** The connector's `uploadData`, one pass at a time per database.
 *
 *  The SDK's own upload lock does not cover this. Whenever its shared worker
 *  reconnects, which every other tab connecting causes, it stops WAITING on the
 *  tab's `uploadData` and releases that lock while the pass and its request
 *  still run. Unserialized, the pass it starts next re-sends the same queue,
 *  and the server keeps whichever request it applies last. Behind this lock
 *  the next pass reads the queue only after the earlier one has settled.
 *
 *  A Web Lock, not an in-tab chain: the worker hands the next pass to the
 *  newest tab. */
const serializedUploadData = (
  dbFilename: string,
  deps: UploadDeps,
): PowerSyncBackendConnector['uploadData'] => {
  // Per-connector so `ambiguous` retry counts persist across the repeated
  // `uploadData` invocations PowerSync makes while a tx stays queued.
  const ambiguousAttempts = new Map<number, number>()
  return database => withLock(
    uploadLockName(dbFilename),
    // Unloading would release this lock with the request still on its way, and
    // the next tab's newer one could then be applied before it.
    () => holdTabWhile(() => runUploadLoop(database, deps, ambiguousAttempts)),
  )
}

export interface PowerSyncConnectorOptions {
  /** The account whose database this is. The connector uploads and downloads
   *  under that account's session or not at all. */
  readonly userId: string
  readonly beforeUploadBatch?: UploadDeps['beforeUploadBatch']
  /** The local database file this connector uploads from. */
  readonly dbFilename: string
  /** Defence in depth: every connector resolves the workspace's upload mode before sending. */
  readonly encryption: {
    readonly getWorkspaceMode: GetWorkspaceMode
    readonly getCek: GetCek
  }
}

export const createPowerSyncConnector = (
  options: PowerSyncConnectorOptions,
): PowerSyncBackendConnector => ({
  fetchCredentials: () => fetchCredentials(options.userId),
  uploadData: serializedUploadData(options.dbFilename, {
    ...makeUploadDeps(options.userId, options.encryption.getWorkspaceMode, options.encryption.getCek),
    beforeUploadBatch: options.beforeUploadBatch,
  }),
})

// The deployed service uses WebSockets. PowerSync 2 defaults to HTTP streaming.
const workspaceTransport = {connectionMethod: SyncStreamConnectionMethod.WEB_SOCKET}

export const createWorkspaceConnector = (
  userId: string, dbFilename: string, resolver: SyncResolver, beforeUploadBatch?: UploadDeps['beforeUploadBatch'],
) =>
  createPowerSyncConnector({userId, dbFilename, beforeUploadBatch, encryption: {getWorkspaceMode: resolver.getUploadMode, getCek: resolver.getCek}})

/** Without a `connector`, downloads only, under `userId`'s session. */
export const connectWorkspaceSync = (
  db: CommonPowerSyncDatabase, userId: string, connector?: PowerSyncBackendConnector,
): Promise<void> => {
  if (connector) return db.connect(connector, workspaceTransport)
  if (!powerSyncUrl) throw new Error('Set VITE_POWERSYNC_URL to connect for downloads')
  return db.connect({
    ...workspaceTransport,
    powerSyncEndpoint: powerSyncUrl,
    authenticator: {async resolveCredentials() {
      const credentials = await fetchCredentials(userId)
      if (!credentials) throw new Error('PowerSync session unavailable')
      return credentials.token
    }},
  })
}

export const __prepareBlockUploadForTest = prepareBlockUpload
export const __encryptUploadOpsForTest = encryptUploadOps
export const __compactBlockCrudEntriesForTest = compactBlockCrudEntries
export const __chunkBlockUpsertsForTest = chunkBlockUpserts
export const __uploadTransactionsWithFallbackForTest = uploadTransactionsWithFallback
export const __runUploadLoopForTest = runUploadLoop
export const __applyCompactedBlockOperationsForTest = applyCompactedBlockOperations
export const __supabaseUploadSinkForTest = supabaseUploadSink
export const __recordRejectionToTableForTest = recordRejectionToTable

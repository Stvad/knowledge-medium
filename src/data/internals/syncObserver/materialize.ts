/**
 * Layout B observer — materialization core (design doc §9.2).
 *
 * Turns `blocks_synced` staging rows into the app-visible plaintext `blocks`
 * table. This is the data-movement heart of the observer, kept separate from
 * the change-subscription wiring (which decides *when* to run it) and the
 * invalidation relocation (which decides *who to notify* afterwards) so it can
 * be exhaustively tested against a real DB.
 *
 * For each staging row it answers, via the pure {@link decideStagingRow}:
 *
 *   - apply (decrypt)  — e2ee workspace with the WK loaded: run the content
 *     columns through {@link decodeFromWire}, write plaintext to `blocks`.
 *   - apply (copy)     — plaintext workspace: write the row through unchanged.
 *   - defer            — not materializable yet (locked/key-required e2ee, or
 *     encryption-uncertain): leave it in staging for a later drain.
 *   - skip-stale       — materializable, but a local edit the row predates must
 *     not be clobbered: one still uploading, or one acknowledged since the row
 *     was staged. Let the upload echo reconcile.
 *
 * and, for a row it would apply, writes nothing when `blocks` already holds
 * exactly that row ({@link localHoldsStagedRow}) — the echo of this device's
 * own write, typically.
 *
 * And for ids that left the synced set (`removed`) it hard-deletes the local
 * `blocks` row (membership revoke / workspace delete / true stream-exit).
 *
 * EVERY write here leaves `tx_context.source` NULL — identical to how
 * PowerSync's own CRUD-apply path writes the tables it manages. The
 * upload-routing triggers gate on `source IS NOT NULL`, so they skip these
 * writes (no echo-upload loop), while the ungated derived-index triggers
 * (aliases / types / FTS) still fire and keep those indexes current.
 */

import {
  BLOCK_STORAGE_COLUMNS,
  BLOCKS_TABLE_COLUMN_NAMES,
  parseBlockRow,
  type BlockRow,
} from '@/data/blockSchema.js'
import { normalizeReferences, type BlockData, type BlockReference } from '@/data/api'
import { PENDING_UPLOAD_IDS_SQL } from '@/data/pendingUploadsSql.js'
import type { PowerSyncDb } from '@/data/internals/commitPipeline.js'
import type { TxDb } from '@/data/internals/txEngine.js'
import { syncBulkLoadScope } from '@/data/internals/clientSchema.js'
import { devAssertionsEnabled } from '@/data/internals/devAssertions.js'
import { buildInClause, MAX_IDS_PER_IN_CLAUSE } from '@/data/internals/sqlBinds.js'
import type { ReferenceTargetLookups } from '@/data/internals/referenceTargetProcessor.js'
import {
  blocksAlreadyReflects,
  decideStagingRow,
  localHoldsStagedRow,
  syncedColumnsEqual,
} from './reconcile.js'
import {deriveReferenceTargetsAtArrival} from './arrivalProcessors.js'
import {
  decodeFromWire,
  requireCek,
  snapshotCekPerCall,
  type GetCek,
  type GetMaterializability,
  type Materializability,
} from '@/sync/transform.js'

export type { GetMaterializability, Materializability } from '@/sync/transform.js'

const COLUMN_NAMES = BLOCK_STORAGE_COLUMNS.map(column => column.name)
const PLACEHOLDERS = COLUMN_NAMES.map(() => '?').join(', ')
/** Columns whose text SQLite reads as JSON, in triggers on this row and on others. */
const JSON_COLUMNS: ReadonlySet<string> = new Set(['properties_json', 'references_json'])
/** `json('')` raises 'malformed JSON'; `json(<the text>)` would instead rewrite
 *  JSON5 and store it. Without this check only some triggers raise, and none do
 *  for a tombstone in a bulk window. Accepted: a tombstone an earlier build
 *  stored that way still fails its own delete. */
const CHECKED_VALUES = COLUMN_NAMES
  .map(name => JSON_COLUMNS.has(name) ? `iif(json_valid(${name}), ${name}, json(''))` : name)
  .join(', ')
const UPDATE_ASSIGNMENTS = COLUMN_NAMES
  .filter(name => name !== 'id')
  .map(name => `${name} = excluded.${name}`)
  .join(', ')

// ON CONFLICT DO UPDATE (not INSERT OR REPLACE): an UPDATE keeps the FTS
// rowid stable in the derived-index triggers, whereas DELETE+INSERT would
// reallocate `blocks_fts_rowids`. No WHERE-diff guard — Phase 2 checks
// `localHoldsStagedRow` against the row it is about to overwrite, so a row that
// reaches this write always differs from the local row.
const ROWS_PER_UPSERT = Math.floor(MAX_IDS_PER_IN_CLAUSE / COLUMN_NAMES.length)
const upsertBlocksSql = (count: number): string => `
  WITH arrived(${COLUMN_NAMES.join(', ')}) AS (
    VALUES ${Array.from({length: count}, () => `(${PLACEHOLDERS})`).join(', ')}
  )
  INSERT INTO blocks (${COLUMN_NAMES.join(', ')})
  SELECT ${CHECKED_VALUES} FROM arrived
  WHERE true -- else ON CONFLICT parses as a join constraint
  ON CONFLICT(id) DO UPDATE SET ${UPDATE_ASSIGNMENTS}
`

/** Whether the JSON columns, as parsed, have the shape every reader assumes. A
 *  same-tx processor reads rows it did not write, so one that throws on a
 *  misshapen row refuses the edits of others. Asked of the parsed value and not
 *  of the text in SQL: the two read a repeated key differently. Accepted: a
 *  misshapen deletion is refused too, and a block it deletes stays shown. */
const hasBlockShape = ({properties, references}: BlockData): boolean =>
  typeof properties === 'object' && properties !== null && !Array.isArray(properties)
  && Array.isArray(references)
  && references.every((ref: Partial<Record<keyof BlockReference, unknown>> | null) =>
    typeof ref?.id === 'string' && typeof ref.alias === 'string'
    && (ref.sourceField === undefined || typeof ref.sourceField === 'string'))

/** Upsert `rows`, returning the ids of those whose JSON SQLite cannot read.
 *
 *  The server stores the JSON columns as opaque text, so any writer of a shared
 *  workspace can sync some. One such row must not fail the window: the drain
 *  queue is shared by every workspace.
 *
 *  SQLite is the judge, in {@link CHECKED_VALUES} and in the index triggers, since
 *  it refuses JSON that `JSON.parse` accepts (deep nesting, a non-JSON string
 *  where a reference object belongs). Every other error propagates, so a full
 *  disk or a closed connection retries the window rather than setting rows aside.
 *  A failed statement undoes itself and leaves the transaction open. */
const upsertReadableRows = async (
  tx: Pick<TxDb, 'execute'>, rows: readonly BlockRow[],
): Promise<string[]> => {
  try {
    await tx.execute(upsertBlocksSql(rows.length), rows.flatMap(blockRowParams))
    return []
  } catch (error) {
    if (!/malformed JSON/i.test(String(error))) throw error
    if (rows.length === 1) {
      console.warn(`[materializeStagingRows] quarantined block ${rows[0]!.id}, its JSON is unreadable:`, error)
      return [rows[0]!.id]
    }
    const unreadable: string[] = []
    for (const row of rows) unreadable.push(...await upsertReadableRows(tx, [row]))
    return unreadable
  }
}

/** Each binds one JSON list: `[id, parent id, workspace id]` of rows, and
 *  `[id, workspace id]` of rows. CROSS JOIN keeps the list as the outer loop, so
 *  an entry costs an index seek. Two arms because the `parent_id` indexes are
 *  partial on `deleted`. */
export const STORED_PARENT_ELSEWHERE_SQL = `
  WITH arrived(id, parent_id, workspace_id) AS (
    SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]') FROM json_each(?)
  )
  SELECT arrived.id FROM arrived CROSS JOIN blocks AS parent ON parent.id = arrived.parent_id
   WHERE parent.workspace_id <> arrived.workspace_id`
export const STORED_CHILD_ELSEWHERE_SQL = `
  WITH arrived(id, workspace_id) AS (
    SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)
  )
  SELECT arrived.id FROM arrived CROSS JOIN blocks AS child ON child.parent_id = arrived.id AND child.deleted = 0
   WHERE child.workspace_id <> arrived.workspace_id
  UNION ALL
  SELECT arrived.id FROM arrived CROSS JOIN blocks AS child ON child.parent_id = arrived.id AND child.deleted = 1
   WHERE child.workspace_id <> arrived.workspace_id`

/** Ids of the `arriving` rows that would move a stored block to another
 *  workspace, or join a parent and child of two workspaces.
 *
 *  `blocks` never holds either, and that is what keeps one workspace's text out
 *  of another: child listings, and the projections built from them, do not
 *  filter by workspace, and the workspace of a row decides whether its upload is
 *  sealed. The server's foreign key promises the same, but the server is not
 *  trusted with an encrypted workspace. A parent not stored yet is allowed; the
 *  edge is judged again when it arrives. Accepted: an id hard-deleted in one
 *  workspace and reused in another within one window waits for its next delivery. */
const crossWorkspaceRowIds = async (
  tx: RowsReader, arriving: readonly BlockRow[], localById: ReadonlyMap<string, BlockRow>,
): Promise<Set<string>> => {
  const workspaceById = new Map(arriving.map(row =>
    [row.id, localById.get(row.id)?.workspace_id ?? row.workspace_id]))
  const crossing = new Set<string>()
  const underStored: string[][] = []
  const newHere: string[][] = []
  for (const {id, parent_id: parentId, workspace_id: workspaceId} of arriving) {
    if (workspaceById.get(id) !== workspaceId) crossing.add(id)
    // Only new ids, for cost: a stored block's children were judged already.
    if (!localById.has(id)) newHere.push([id, workspaceId])
    if (parentId === null) continue
    const arrivingParentWorkspace = workspaceById.get(parentId)
    if (arrivingParentWorkspace === undefined) underStored.push([id, parentId, workspaceId])
    else if (arrivingParentWorkspace !== workspaceId) crossing.add(id)
  }
  for (const [sql, rows] of [
    [STORED_PARENT_ELSEWHERE_SQL, underStored], [STORED_CHILD_ELSEWHERE_SQL, newHere],
  ] as const) {
    if (rows.length === 0) continue
    for (const {id} of await tx.getAll<{id: string}>(sql, [JSON.stringify(rows)])) crossing.add(id)
  }
  return crossing
}

const DELETE_BLOCK_SQL = 'DELETE FROM blocks WHERE id = ?'

const setNeedsApplySql = (value: 0 | 1, count: number): string =>
  `UPDATE blocks_synced SET needs_apply = ${value} `
  + `WHERE rowid IN (${buildInClause(count)}) AND needs_apply <> ${value}`

/** What the drain decided about ONE staged version, and which version it was.
 *
 *  The row is load-bearing, not bookkeeping: Phase 1 reads the staging rows
 *  OUTSIDE the write lock, so a newer delivery can replace one before Phase 2
 *  commits — and that delivery has already reset the flag, correctly, for a
 *  version nobody has judged yet. Writing by id alone would wipe that reset and
 *  leave the newer row reading as applied while `blocks` holds the older
 *  content. The whole row, not its stamp: a replacement can carry the same
 *  `updated_at` (#1163). */
interface FlagDecision {
  readonly id: string
  /** The staged row as Phase 1 read it — raw, not decoded. */
  readonly staged: BlockRow
  /** The drain's answer: does `blocks` still need this row applied? */
  readonly needsApply: boolean
}

const blockRowParams = (row: BlockRow): unknown[] =>
  COLUMN_NAMES.map(name => row[name])

/** Minimal read surface both the auto-commit DB and an open write-tx (`TxDb`)
 *  satisfy, so the bulk gate reads run either outside the write tx (Phase 1
 *  pre-gate) or inside it (Phase 2 authoritative re-check). */
type RowsReader = {
  getAll<T>(sql: string, params?: unknown[]): Promise<T[]>
}

/** SQL surface the derive-at-arrival lookups get — the open Phase-2 write
 *  tx, so alias reads see the rows this very window just upserted. */
export interface DeriveTxReader {
  getOptional<T>(sql: string, params?: unknown[]): Promise<T | null>
  getAll<T>(sql: string, params?: unknown[]): Promise<T[]>
}

export interface MaterializeDeps {
  readonly getMaterializability: GetMaterializability
  /** Workspace-key lookup, threaded to {@link decodeFromWire} for decrypt. */
  readonly getCek: GetCek
  /** §9 arrival-order repair hook: called after a materialize pass whose
   *  arrivals GAINED alias values — the repair executor (a deferred,
   *  batched, CAS-safe re-derive over NULL-column rows) lives on Repo;
   *  the materializer only reports names. Optional (harness tests skip). */
  readonly onAliasTargetsAdded?: (workspaceId: string, aliases: readonly string[]) => void
  /** Derive-at-arrival seam: build the reference-target
   *  lookups bound to this write tx. Sync-applied rows never pass through
   *  `repo.tx`, so `core.deriveReferenceTarget` can't stamp the LOCAL
   *  `reference_target_id` column for them — the materializer re-derives it
   *  for content-changed arrivals, inside the same write tx and before the
   *  invalidation fan-out, so recognition never lags reader visibility.
   *  Optional so storage-only harness tests skip derivation. */
  readonly referenceTargetLookups?: (tx: DeriveTxReader) => ReferenceTargetLookups
}

/** The staging-table delta to process: ids whose staging row changed, and ids
 *  whose staging row was deleted. A `removed` id only hard-deletes the local
 *  row if its `blocks_synced` row is actually gone — a delete whose staging row
 *  is still present is an INSERT OR REPLACE re-delivery artifact, not a
 *  stream-exit (see the Phase 2 removed loop). */
export interface StagingChange {
  readonly upserted: readonly string[]
  readonly removed: readonly string[]
}

/** Before/after pair for a row the pass changed. Sides are full `BlockData`;
 *  the slim `ChangeSnapshotSide` the invalidation rules see is a structural
 *  subset, so this map feeds `snapshotsToChangeNotification` directly. */
export interface SyncSnapshot {
  readonly before: BlockData | null
  readonly after: BlockData | null
  /** The server sent `after` having ruled on every write this device has made
   *  to the block, so it replaces `before` even at an older stamp. It accepted
   *  each or refused it, and a refused one is kept in `ps_crud_rejected`. False
   *  or absent when that is not known. */
  readonly answersLocalWrites?: boolean
}

/** Where one pass's wall time went. The three stages are consecutive and cover
 *  the pass up to the end of its write transaction; `writeMs` includes the wait
 *  for the write lock, so a drain queued behind other writers shows up there. */
export interface MaterializeTimings {
  /** Staging rows, their local counterparts and the upload queue, read outside
   *  the write lock. */
  readonly readMs: number
  /** Gate decisions and decryption of the rows that passed them. */
  readonly decodeMs: number
  /** The write transaction: lock wait, re-gate reads, flag writes, upserts
   *  with their triggers, reference derivation, commit. 0 when the pass had
   *  nothing to write. */
  readonly writeMs: number
}

/** What the pass did. `snapshots` carries the before/after for every applied
 *  (after set) and deleted (after null) row — the observer's invalidation
 *  layer consumes it; the id lists are for tests and bookkeeping. */
export interface MaterializeOutcome {
  readonly timings: MaterializeTimings
  readonly snapshots: ReadonlyMap<string, SyncSnapshot>
  /** Ids materialized into `blocks` (decrypted or copied). */
  readonly applied: readonly string[]
  /** Ids left in staging (workspace not materializable yet). */
  readonly deferred: readonly string[]
  /** Ids not written: a local edit the row predates wins (pending, or
   *  acknowledged since the row was staged), or `blocks` already holds exactly
   *  the staged row. */
  readonly skippedStale: readonly string[]
  /** Ids whose ciphertext could not be decrypted (corrupt / tampered /
   *  well-formed-but-invalid), whose JSON is unusable
   *  ({@link upsertReadableRows}), or that cross workspaces
   *  ({@link crossWorkspaceRowIds}). Left staged; deliberately do NOT wedge the
   *  drain so the rest of the batch still materializes. */
  readonly quarantined: readonly string[]
  /** Ids hard-deleted from `blocks`. */
  readonly deleted: readonly string[]
  /** Ids whose `needs_apply` flag this pass CLEARED — rows that arrived flagged
   *  and that it decided leave `blocks` correct: applied, skip-staled (a pending
   *  local edit wins, or `blocks` already holds the row), or already reflected
   *  by `blocks` even though the drain could not apply it
   *  (`blocksAlreadyReflects`). The rows it
   *  did NOT clear are the durable gap `WORKSPACE_UNAPPLIED_SQL` reports.
   *
   *  A row that was ALREADY clear is not here, however the pass decided it. The
   *  flag moving is the whole claim — a re-pass over a settled workspace
   *  (`RematerializeScope` 'all') decides every row it reads and must report
   *  having repaired none of them. */
  readonly resolved: readonly string[]
  /** The other direction: ids whose `needs_apply` flag this pass SET, having
   *  found a row it cannot apply that `blocks` does not already reflect.
   *  Near-always empty on the queue path — a delivery arrives flagged, so its
   *  own arrival does this, not a decision. */
  readonly reflagged: readonly string[]
}

interface ApplyCandidate {
  readonly plaintext: BlockRow
  /** The staged row `plaintext` was decoded from, as Phase 1 read it. */
  readonly staged: BlockRow
  readonly materializability: Exclude<Materializability, 'defer'>
}

type PreparedStagingRow =
  | { readonly kind: 'apply'; readonly candidate: ApplyCandidate }
  | { readonly kind: 'deferred' | 'skippedStale' | 'quarantined'; readonly decision: FlagDecision }

// Bound outstanding crypto work independently of the database window size.
const DECODE_CONCURRENCY = 16

// Max ids per `WHERE id IN (...)` staging read. A large initial sync or a long
// observer-down backlog can queue far more changed ids than the shared ceiling.
// One oversized IN read would throw before any row materialized, and since the
// queue is only consumed AFTER a successful pass, the batch would wedge and
// every retry refail.
const STAGING_READ_CHUNK = MAX_IDS_PER_IN_CLAUSE

/** A staging row as Phase 1 read it, with where it sits in `blocks_synced`. */
interface StagingRead {
  readonly row: BlockRow
  readonly rowid: number
}

/** Read staging rows for `ids` in bounded chunks so the IN-clause never exceeds
 *  SQLite's bound-parameter limit. Missing ids (already removed) are simply
 *  absent from the result. */
const readStagingRows = async (
  db: PowerSyncDb,
  ids: readonly string[],
  chunkSize: number,
): Promise<StagingRead[]> => {
  const out: StagingRead[] = []
  for (let i = 0; i < ids.length; i += chunkSize) {
    const chunk = ids.slice(i, i + chunkSize)
    const rows = await db.getAll<BlockRow & {staging_rowid: number}>(
      `SELECT ${COLUMN_NAMES.join(', ')}, rowid AS staging_rowid FROM blocks_synced
        WHERE id IN (${buildInClause(chunk.length)})`,
      chunk,
    )
    for (const {staging_rowid, ...row} of rows) out.push({row, rowid: staging_rowid})
  }
  return out
}

/** Full `blocks` rows for `ids`, keyed by id — what the no-op check compares
 *  against in both phases, and in Phase 2 also the invalidation `before`
 *  snapshot (parent-edge / plugin channels need the prior parent_id, content,
 *  properties, etc.). Absent ids = no local row. Chunked like the staging read. */
const readBlocksByIds = async (
  db: RowsReader, ids: readonly string[], chunkSize: number,
): Promise<Map<string, BlockRow>> => {
  const out = new Map<string, BlockRow>()
  for (let i = 0; i < ids.length; i += chunkSize) {
    const chunk = ids.slice(i, i + chunkSize)
    // Full live-table list (includes local-only columns): the before-rows
    // both gate the write and carry `reference_target_id` into the
    // invalidation `before` snapshots + the preserve-on-arrival path.
    const rows = await db.getAll<BlockRow>(
      `SELECT ${BLOCKS_TABLE_COLUMN_NAMES.join(', ')} FROM blocks WHERE id IN (${buildInClause(chunk.length)})`,
      chunk,
    )
    for (const row of rows) out.set(row.id, row)
  }
  return out
}

/** Block ids with an unsent local edit queued for upload. A pending edit always
 *  wins over an incoming snapshot (the echo reconciles), so the gate needs this
 *  set. One read of the whole upload queue rather than a per-row probe: it holds
 *  only local, not-yet-synced edits (tiny in steady state, empty during a large
 *  initial download). */
const readPendingUploadIds = async (db: RowsReader): Promise<Set<string>> => {
  const rows = await db.getAll<{ id: string }>(PENDING_UPLOAD_IDS_SQL)
  return new Set(rows.map(row => row.id))
}

interface StagedNow extends StagingRead {
  readonly needsApply: boolean
}

/** The staged rows now at the `rowids` Phase 1 read, by id, read INSIDE the
 *  write tx so the decision and its record commit together.
 *
 *  By rowid, not by id: a window's rows sit together in `blocks_synced` (they
 *  arrived together), so this walks a few table pages instead of probing the
 *  id index once per row. Each rowid answers for the row found there, by that
 *  row's own id: a row replaced since Phase 1 (PowerSync's put is a REPLACE,
 *  which re-inserts) is either absent or found at another window rowid, and
 *  `syncedColumnsEqual` then decides it by content. An unchanged re-delivery
 *  that moved outside the window is left to its own queue entry. */
const readStagedNow = async (
  db: RowsReader, rowids: readonly number[], chunkSize: number,
): Promise<Map<string, StagedNow>> => {
  const out = new Map<string, StagedNow>()
  for (let i = 0; i < rowids.length; i += chunkSize) {
    const chunk = rowids.slice(i, i + chunkSize)
    const rows = await db.getAll<BlockRow & { needs_apply: number; staging_rowid: number }>(
      `SELECT ${COLUMN_NAMES.join(', ')}, needs_apply, rowid AS staging_rowid FROM blocks_synced
        WHERE rowid IN (${buildInClause(chunk.length)})`,
      chunk,
    )
    for (const {needs_apply, staging_rowid, ...row} of rows) {
      out.set(row.id, { row, needsApply: needs_apply === 1, rowid: staging_rowid })
    }
  }
  return out
}

/** For each of `ids` the queue still holds a delivery of: has this device
 *  written the block since the staged version arrived? A write marks every
 *  entry of its block, so an unmarked one is newer than any marked. An id with
 *  no entry is absent: nothing says which came first for a delivery already
 *  consumed, by an earlier drain (a workspace rescan re-reads those) or by
 *  another tab's during this one. */
const readWrittenOver = async (
  db: RowsReader, ids: readonly string[], chunkSize: number,
): Promise<Map<string, boolean>> => {
  const out = new Map<string, boolean>()
  for (let i = 0; i < ids.length; i += chunkSize) {
    const chunk = ids.slice(i, i + chunkSize)
    const rows = await db.getAll<{ id: string; local_write_since: number }>(
      `SELECT id, MIN(local_write_since) AS local_write_since FROM blocks_synced_changes
        WHERE id IN (${buildInClause(chunk.length)}) GROUP BY id`,
      chunk,
    )
    for (const row of rows) out.set(row.id, row.local_write_since === 1)
  }
  return out
}

/** Subset of `ids` that still have a row in the `blocks_synced` staging table.
 *  Chunked like the other id-keyed reads. */
const readExistingStagingIds = async (
  db: RowsReader, ids: readonly string[], chunkSize: number,
): Promise<Set<string>> => {
  const out = new Set<string>()
  for (let i = 0; i < ids.length; i += chunkSize) {
    const chunk = ids.slice(i, i + chunkSize)
    const rows = await db.getAll<{ id: string }>(
      `SELECT id FROM blocks_synced WHERE id IN (${buildInClause(chunk.length)})`,
      chunk,
    )
    for (const row of rows) out.add(row.id)
  }
  return out
}

/** Tunables (batch sizing). Defaults are production values; tests override. */
export interface MaterializeOptions {
  readonly readChunkSize?: number
  /** Workspaces this window is bulk-loading — see `syncBulkLoadScope`. */
  readonly bulkLoadWorkspaceIds?: readonly string[]
}

/**
 * Process one staging-table delta: decrypt/copy materializable rows into
 * `blocks`, leave non-materializable rows staged, skip rows a local edit
 * should win, and hard-delete rows that left the synced set.
 *
 * Two phases. Phase 1 (outside the write tx) resolves materializability, runs
 * the staleness gate, and decrypts ONLY the rows that pass it — so a stale
 * (and possibly undecryptable: tampered, opened with the wrong key) ciphertext
 * we're going to skip anyway never reaches `decodeFromWire` and can't abort
 * the batch. Phase 2 (inside the write tx) re-runs the gate authoritatively
 * before writing: the two write transactions are serialized, but the Phase-1
 * reads are not in the lock, so a local edit can land in between and must
 * still win. Keeping decrypt out of the lock also keeps the write window
 * short.
 */
export const materializeStagingRows = async (
  db: PowerSyncDb,
  change: StagingChange,
  deps: MaterializeDeps,
  options: MaterializeOptions = {},
): Promise<MaterializeOutcome> => {
  const { getMaterializability, getCek } = deps
  const readChunkSize = options.readChunkSize ?? STAGING_READ_CHUNK
  const deferred: string[] = []
  const skippedStale: string[] = []
  const quarantined: string[] = []
  /** One entry per staged version this pass judged — see {@link FlagDecision}.
   *  Written back in the write tx, before the upserts, in BOTH directions: the flag is
   *  the drain's latest decision, not a one-way ratchet. Clear-only would mean
   *  a row it once ruled invisible (a tombstone whose local counterpart was
   *  also gone) stays cleared after the local row comes back, with nothing that
   *  ever re-examines it short of a fresh delivery. */
  const decisions: FlagDecision[] = []

  const startedAt = performance.now()
  const stagingReads = await readStagingRows(db, change.upserted, readChunkSize)
  const stagingRows = stagingReads.map(read => read.row)
  const stagingRowidById = new Map(stagingReads.map(read => [read.row.id, read.rowid]))

  // Bulk-read the gate's local state for the whole batch up front, rather than
  // two awaited probes per row. On a large backlog those per-row probes — a
  // `blocks` lookup plus a `ps_crud` json_extract scan, each a serialized
  // round-trip to the SQLite worker — were the dominant cost, not the copy.
  // Full rows, outside the lock: the no-op check below compares them, so an
  // own-write echo is settled here and Phase 2 only records its flag.
  const localRowById = await readBlocksByIds(
    db, stagingRows.map(row => row.id), readChunkSize,
  )
  const pendingUploadIds = await readPendingUploadIds(db)
  const readDoneAt = performance.now()

  const materializabilityByWs = new Map<string, Promise<Materializability>>()
  const resolveMaterializability = async (workspaceId: string): Promise<Materializability> => {
    const cached = materializabilityByWs.get(workspaceId)
    if (cached !== undefined) return cached
    const answer = Promise.resolve(getMaterializability(workspaceId))
    materializabilityByWs.set(workspaceId, answer)
    return answer
  }

  // One key snapshot per workspace in this window (see `snapshotCekPerCall`).
  const getWindowCek = snapshotCekPerCall(getCek)

  // ── Phase 1 (outside the write tx): decide, then decrypt only survivors. ──
  const prepareRow = async (row: BlockRow): Promise<PreparedStagingRow> => {
    const materializability = await resolveMaterializability(row.workspace_id)
    const localRow = localRowById.get(row.id)
    const decided = (
      kind: 'deferred' | 'skippedStale' | 'quarantined', needsApply: boolean,
    ): PreparedStagingRow => ({kind, decision: {id: row.id, staged: row, needsApply}})
    // Asked before the branch that depends on materializability, because this
    // does not: `defer` is not only the locked-workspace case — a failed
    // key-store read lands there too — so an unchanged re-delivery arriving in
    // that window would otherwise be recorded as a durable gap with nothing in
    // flight, on a device whose one-time reconcile rescan has long since run.
    const alreadyReflected = blocksAlreadyReflects(row, localRow)
    if (materializability === 'defer') {
      return decided('deferred', !alreadyReflected)
    }
    const action = decideStagingRow(materializability, {
      hasPendingUpload: pendingUploadIds.has(row.id),
    })
    if (action.kind !== 'apply') {
      // Skip-stale BEFORE decrypt: a stale ciphertext never gets decoded.
      // RESOLVED, not a gap: the local row holds an unsent edit, whose echo
      // re-delivers and resets the flag, so nothing is lost by clearing it now.
      return decided('skippedStale', false)
    }
    const mode = materializability === 'decrypt' ? 'e2ee' : 'none'
    // A key-store failure must leave the window queued for retry, rather than
    // classifying every record that shares the key as corrupt ciphertext.
    const key = mode === 'e2ee' ? await requireCek(getWindowCek, row.workspace_id) : null
    let plaintext: BlockRow
    try {
      plaintext = await decodeFromWire(row, mode, async () => key)
    } catch (err) {
      // Undecryptable despite a well-formed `enc:v1:` envelope (the server can
      // only validate envelope SHAPE, so corrupt/tampered bytes or a direct
      // writer can produce this; a key race can too). Quarantine THIS row so it
      // can't wedge the whole drain — the batch continues, later valid rows
      // still materialize, and the watermark advances past it. It stays as
      // ciphertext in staging (never shown) and re-materializes if the server
      // re-uploads valid bytes or a drainWorkspace re-pass runs. Plaintext
      // copy-through never reaches here (decodeFromWire is identity for 'none').
      console.warn(`[materializeStagingRows] quarantined undecryptable block ${row.id}:`, err)
      // Same answer as the defer branch: this row could not be opened either.
      return decided('quarantined', !alreadyReflected)
    }
    if (localHoldsStagedRow(localRow, plaintext)) {
      // Nothing to write. A PRE-FILTER only, kept for lock time: Phase 2 asks
      // the same of the row it would overwrite, so deleting this changes no
      // outcome, only how much of an echo-heavy window is read under the lock.
      return decided('skippedStale', false)
    }
    return {kind: 'apply', candidate: {plaintext, staged: row, materializability}}
  }

  const candidates: ApplyCandidate[] = []
  const decidedIds = {deferred, skippedStale, quarantined}
  for (let i = 0; i < stagingRows.length; i += DECODE_CONCURRENCY) {
    // Settle the group before failing so a retry cannot overlap its crypto work.
    const prepared = await Promise.allSettled(stagingRows.slice(i, i + DECODE_CONCURRENCY).map(prepareRow))
    // Preserve staging order for writes and snapshots, regardless of which
    // WebCrypto operation completed first.
    for (const settled of prepared) {
      if (settled.status === 'rejected') throw settled.reason
      const result = settled.value
      if (result.kind === 'apply') candidates.push(result.candidate)
      else {
        decidedIds[result.kind].push(result.decision.id)
        decisions.push(result.decision)
      }
    }
  }

  const decodeDoneAt = performance.now()
  const stagesBeforeWrite = {readMs: readDoneAt - startedAt, decodeMs: decodeDoneAt - readDoneAt}

  const snapshots = new Map<string, SyncSnapshot>()
  const applied: string[] = []
  const deleted: string[] = []

  const resolved: string[] = []
  const reflagged: string[] = []
  // `decisions` counts too: a window whose every row skip-staled writes no
  // `blocks` row and still has flags to clear, and leaving them set would make
  // an echo-only drain look like a permanent gap.
  if (candidates.length === 0 && change.removed.length === 0 && decisions.length === 0) {
    return {
      timings: {...stagesBeforeWrite, writeMs: 0},
      snapshots, applied, deferred, skippedStale, quarantined, deleted, resolved, reflagged,
    }
  }

  // ── Phase 2 (inside the write tx): authoritative re-gate, then write. ──
  await db.writeTransaction(async tx => {
    // Bracket the writes in a source-NULL tx_context so the upload triggers
    // skip them, with the scope that says whether this window is a bulk load.
    // DEFENCE IN DEPTH, both columns: NULL is their resting state between
    // local transactions, and each is written on every pass so a value left
    // by anything else decides nothing here.
    const bulkLoadScope = syncBulkLoadScope(options.bulkLoadWorkspaceIds ?? [])
    await tx.execute('UPDATE tx_context SET source = NULL, scope = ? WHERE id = 1', [bulkLoadScope])

    // Re-gate authoritatively INSIDE the lock, but bulk-read the inputs once.
    // Candidate ids are distinct (deduped upstream) so no upsert below feeds a
    // later candidate's before-row, and the NULL-source upserts never touch
    // `ps_crud` — so one up-front read of each input equals a per-row probe,
    // with far fewer round-trips. The before-rows double as the `before`
    // invalidation snapshots.
    const beforeRowById = await readBlocksByIds(
      tx, candidates.map(candidate => candidate.plaintext.id), readChunkSize,
    )
    const pendingNow = await readPendingUploadIds(tx)
    // Ids are disjoint between the two lists: a row is either decided in
    // Phase 1 or carried here as a candidate.
    const stagedNow = await readStagedNow(
      tx,
      [...decisions.map(decision => decision.id), ...candidates.map(candidate => candidate.plaintext.id)]
        .map(id => stagingRowidById.get(id)!)
        .sort((a, b) => a - b),
      readChunkSize,
    )
    const stillStaged = (id: string, judged: BlockRow): boolean => {
      const now = stagedNow.get(id)
      return now !== undefined && syncedColumnsEqual(now.row, judged)
    }

    // A block with no local row has nothing written over.
    const writtenOver = await readWrittenOver(tx, [...beforeRowById.keys()], readChunkSize)

    const rowsToWrite: BlockRow[] = []
    for (const candidate of candidates) {
      const { plaintext, staged, materializability } = candidate
      if (!stillStaged(plaintext.id, staged)) {
        // Replaced since Phase 1, so `plaintext` is no longer the staged
        // version. Writing it would show an older row, and judging it would
        // clear the replacement's flag; the replacement's own delivery is
        // queued and re-drives it.
        skippedStale.push(plaintext.id)
        continue
      }
      const beforeRow = beforeRowById.get(plaintext.id) ?? null
      const action = decideStagingRow(materializability, {
        hasPendingUpload: pendingNow.has(plaintext.id),
      })
      if (action.kind === 'apply' && !writtenOver.get(plaintext.id)
        && !localHoldsStagedRow(beforeRow, plaintext)) {
        rowsToWrite.push(plaintext)
      } else {
        // A local edit the row predates wins, pending or since acknowledged,
        // or the row became the staged one between Phase 1 and the lock.
        // Accepted: a peer's edit in a skipped row stays unseen until the local
        // edit's own delivery, so an edit made to the same column before then
        // wins over it.
        skippedStale.push(plaintext.id)
      }
      // Decided either way — written, or ruled against by the gate.
      decisions.push({id: plaintext.id, staged, needsApply: false})
    }

    // The decision and its record commit together — that is the whole reason
    // this is a column on the staging row rather than something a reader
    // re-derives. A pass that reads the flag inside its own write transaction
    // is excluded from this one by the write lock, so it never sees a decision
    // half-made. Only for the version actually judged: a row replaced since
    // Phase 1 belongs to whoever judges THAT version. `stagedNow` is still
    // current here — nothing in this transaction writes `blocks_synced`.
    //
    // Before the upserts and by rowid, for the page cache: these are the rows
    // `readStagedNow` just read, and after the upserts' index writes their
    // pages are cold again — a page read per row once the database outgrows
    // the cache (scripts/bench/materialize-page-reads.ts).
    for (const decision of decisions) {
      if (!stillStaged(decision.id, decision.staged)) continue
      const now = stagedNow.get(decision.id)!
      // Only rows whose flag actually MOVES — see `resolved` / `reflagged` on
      // MaterializeOutcome. The write is a no-op either way; the report is not.
      if (decision.needsApply === now.needsApply) continue
      if (decision.needsApply) reflagged.push(decision.id)
      else resolved.push(decision.id)
    }
    for (const [value, ids] of [[0, resolved], [1, reflagged]] as const) {
      const rowids = ids.map(id => stagedNow.get(id)!.rowid).sort((a, b) => a - b)
      for (let i = 0; i < rowids.length; i += readChunkSize) {
        const chunk = rowids.slice(i, i + readChunkSize)
        // `needs_apply <> value` is DEFENCE IN DEPTH now that the lists carry
        // only movers: it filters on the read they were built from, in this lock.
        await tx.execute(setNeedsApplySql(value, chunk.length), chunk)
      }
    }

    // Keep per-row triggers, ordering, and the authoritative in-tx gates, but
    // send several rows per SQLite worker round trip under the bind ceiling.
    const setAside = await crossWorkspaceRowIds(tx, rowsToWrite, beforeRowById)
    for (const id of setAside) {
      console.warn(`[materializeStagingRows] quarantined block ${id}, it crosses workspaces`)
    }
    const afterById = new Map(rowsToWrite.map(row => [row.id, parseBlockRow(row)]))
    for (const [id, after] of afterById) {
      if (hasBlockShape(after)) continue
      setAside.add(id)
      console.warn(`[materializeStagingRows] quarantined block ${id}, its properties or references are malformed`)
    }
    const allowedRows = rowsToWrite.filter(row => !setAside.has(row.id))
    for (let i = 0; i < allowedRows.length; i += ROWS_PER_UPSERT) {
      for (const id of await upsertReadableRows(tx, allowedRows.slice(i, i + ROWS_PER_UPSERT))) setAside.add(id)
    }
    for (const id of setAside) {
      quarantined.push(id)
      // The same answer as for an undecryptable row: a deletion of a block this
      // device never had shows nothing, so it leaves no gap to wait for.
      if (blocksAlreadyReflects(stagedNow.get(id)!.row, beforeRowById.get(id))) continue
      // Undo the flag decision above for a row that was then not written.
      const cleared = resolved.indexOf(id)
      if (cleared >= 0) resolved.splice(cleared, 1)
      else reflagged.push(id)
      await tx.execute(setNeedsApplySql(1, 1), [stagedNow.get(id)!.rowid])
    }

    for (const row of allowedRows) {
      if (setAside.has(row.id)) continue
      const after = afterById.get(row.id)!
      if (devAssertionsEnabled()) {
        // Arrived `references_json` is trusted canonical: every writer
        // runs `core.normalizeReferences` before upload, and sync-applied
        // rows bypass `repo.tx`, so nothing re-checks it here. Deliberately
        // NOT fixed by normalizing every arrival — a JSON round-trip per
        // synced row to guard a risk that has never occurred. Dev-only, so
        // a writer that stops normalizing fails in CI before it breaks the
        // set-equality consumers (`json_each` backlinks index, Map-keyed
        // invalidation). #404 item 2.
        const canonical = normalizeReferences(after.references)
        if (JSON.stringify(canonical) !== JSON.stringify(after.references)) {
          throw new Error(
            `[materialize] arrived references_json is not canonical for block ${row.id} — ` +
            'every writer is expected to normalize before upload (core.normalizeReferences)',
          )
        }
      }
      const before = beforeRowById.get(row.id)
      snapshots.set(row.id, {
        before: before ? parseBlockRow(before) : null,
        after,
        answersLocalWrites: writtenOver.get(row.id) === false,
      })
      applied.push(row.id)
    }

    // Resolve against this window's complete alias index before invalidation.
    await deriveReferenceTargetsAtArrival(tx, snapshots, deps)

    const removedBeforeById = await readBlocksByIds(tx, change.removed, readChunkSize)
    // A 'delete' whose staging row still exists is an INSERT OR REPLACE
    // re-delivery artifact, not a stream-exit: SQLite's REPLACE fires the
    // staging delete trigger then the insert trigger, which would enqueue
    // delete-then-upsert for one row. The `blocks_synced_changes_insert` trigger
    // now collapses that pair at enqueue (it drops a pending same-id 'delete'
    // before appending its 'upsert'), so a REPLACE nets a single 'upsert' and a
    // lone 'delete' with a still-present staging row should not normally reach
    // here. This guard stays as defense-in-depth: if such a 'delete' ever
    // arrives, deleting the local row would be wrong — its still-present staging
    // row proves the row is alive, and any trailing upsert is gated (skip-stale
    // on a pending local edit / newer local stamp), so the block would vanish
    // and an unsent edit be lost. Only hard-delete ids whose staging row is
    // truly gone; the upsert (this window or a later one) reconciles the rest
    // through the gate.
    const removedStillStaged = await readExistingStagingIds(tx, change.removed, readChunkSize)
    for (const id of change.removed) {
      if (removedStillStaged.has(id)) continue
      await tx.execute(DELETE_BLOCK_SQL, [id])
      deleted.push(id)
      // Only a row that actually existed locally has anything to invalidate.
      const beforeRow = removedBeforeById.get(id)
      if (beforeRow) snapshots.set(id, { before: parseBlockRow(beforeRow), after: null })
    }
    // A hard-deleted property field/value child leaves its owner's projected
    // cell holding an orphaned key. Not repaired here: reprojecting would
    // write `properties_json`, a SYNCED column, from the arrival path — see
    // `arrivalProcessors.ts`. Accepted: a user delete is a soft delete and
    // arrives as an upsert, so only an out-of-band hard delete reaches this
    // branch. #404 item 6.

    // Back to the resting state: another source-NULL writer to `blocks` must
    // not inherit this window's exemption.
    if (bulkLoadScope !== null) await tx.execute('UPDATE tx_context SET scope = NULL WHERE id = 1')
  })
  const timings: MaterializeTimings = {...stagesBeforeWrite, writeMs: performance.now() - decodeDoneAt}

  // §9 arrival-order repair, alias half: a
  // `[[alias]]` row that arrived BEFORE its target derived to NULL, and
  // later content-unchanged deliveries preserve that NULL forever. When an
  // arrival GAINS an alias, hand the alias names to the repair queue —
  // DEFERRED, never scanned inside the write tx: the candidate probe is an
  // unindexed content scan, and on a fresh device every page arrival is an
  // alias-gaining arrival (before === null), so in-tx scans would turn
  // first sync into O(pages × table) inside the drain lock.
  if (deps.onAliasTargetsAdded && snapshots.size > 0) {
    const aliasStrings = (properties: Record<string, unknown> | undefined): string[] => {
      const raw = properties?.alias
      return Array.isArray(raw) ? raw.filter((a): a is string => typeof a === 'string') : []
    }
    const addedAliasesByWorkspace = new Map<string, Set<string>>()
    for (const id of applied) {
      const snap = snapshots.get(id)
      if (!snap?.after || snap.after.deleted) continue
      // A tombstoned `before` contributes NO aliases: the index is
      // `WHERE deleted = 0`, so its aliases were invisible while deleted —
      // a restore is exactly when stale `[[alias]]` NULL rows need repair.
      const beforeAliases = new Set(
        snap.before && !snap.before.deleted ? aliasStrings(snap.before.properties) : [],
      )
      for (const alias of aliasStrings(snap.after.properties)) {
        if (beforeAliases.has(alias) || alias === '') continue
        const bucket = addedAliasesByWorkspace.get(snap.after.workspaceId) ?? new Set<string>()
        bucket.add(alias)
        addedAliasesByWorkspace.set(snap.after.workspaceId, bucket)
      }
    }
    for (const [workspaceId, aliases] of addedAliasesByWorkspace) {
      deps.onAliasTargetsAdded(workspaceId, [...aliases])
    }
  }

  return { timings, snapshots, applied, deferred, skippedStale, quarantined, deleted, resolved, reflagged }
}

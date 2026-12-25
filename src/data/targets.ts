/**
 * Target-block primitives for parseReferences + Roam import: alias and
 * daily-note seat blocks — a Layer-1 create-or-restore primitive plus
 * per-domain wrappers.
 *
 * Restore is domain policy, which is why `tx.createOrGet` throws
 * `DeletedConflictError` instead of restoring.
 *
 * `createOrRestoreTargetBlock` is helper-layer, deliberately not on the
 * public `Tx` surface.
 */

import {
  DeletedConflictError,
  type BlockData,
  type BlockDataPatch,
  type ProcessorReadDb,
  type Tx,
  type TxWriteOpts,
  type TypeRegistrySnapshot,
} from '@/data/api'
import { derivedBlockId } from '@/data/derivedIds'
import { aliasSeatNamespacesInTx, type AliasSeatNamespaces } from '@/data/aliasSeatNamespace'
import type { Repo } from '@/data/repo'
import type { TxImpl } from '@/data/internals/txEngine'
import { parseExactReferenceBlockContent } from '@/data/referenceBlock'
import { keyAtEnd } from './orderKey'
import { aliasesProp, addBlockTypeToProperties, getAliases, typesProp } from './properties'
import { propertyDefinitionBlockId } from './definitionSeeds'
import { PAGE_TYPE } from './blockTypes'
import { deleteSubtreeInTx } from './subtreeDelete'

/** Layer 1 args. */
export interface CreateOrRestoreArgs {
  id: string
  workspaceId: string
  /** Where a fresh row goes, and a restored one whose stored parent is gone
   *  ({@link restoreAtLiveParent}). */
  parentId: string | null
  orderKey: string
  /** Applied on both insert and restore. */
  freshContent: string
  /** Mint the row as a speculative engine default so it yields to an
   *  older-but-authoritative server row under the reconcile gate. The
   *  marker is `updated_at = 0` — the pristine sentinel the gate's
   *  stamp-0 exemption keys on; `created_by` / `updated_by` stay the
   *  REAL user, since provenance stopped being the discriminator (see
   *  `TxInsertOpts` and `SYSTEM_AUTHOR_PREFIX`, retained only as a
   *  display shim for pre-migration rows). Applies to the INSERT path
   *  only — a tombstone restore is an update and takes a real
   *  row-version (create-only, per TxInsertOpts). Seat materializers
   *  (alias / daily-note seats, shortcuts) set this; content-bearing
   *  creators (Roam import, which uses its own tx.create, not this
   *  primitive) do not. */
  systemMint?: boolean
  /** Strip the tombstone's `aliases` in the same restore UPDATE. Set it
   *  iff your `onInsertedOrRestored` re-writes the alias list (alias/daily
   *  seats); leave it unset so a user-set alias survives (shortcuts,
   *  media). See {@link restorePropertiesStrippingAliases}. */
  stripAliasesOnRestore?: boolean
  /** Optional callback invoked after the row is inserted OR restored
   *  (NOT on the live-row-hit path). Used by per-domain wrappers to
   *  write properties (e.g. the alias list via tx.setProperty) that
   *  need codec encoding. The callback runs synchronously inside the
   *  outer tx; awaitable. On the insert path, these same-tx writes
   *  inherit the system author when `systemMint` is set. */
  onInsertedOrRestored?: (tx: Tx, id: string) => Promise<void> | void
}

/** Restore the tombstone `id` where it was filed, or at `home` when that parent
 *  is deleted or missing: a live row cannot sit under a tombstone, so a restore
 *  in place throws `ParentDeletedError` and rolls back the caller's whole tx.
 *  `home.parentId` must be live. A caller that files the row at one fixed place
 *  either way moves it there BEFORE `tx.restore` instead. */
export const restoreAtLiveParent = async (
  tx: Tx,
  id: string,
  home: {parentId: string | null; orderKey: string},
  patch?: BlockDataPatch,
  opts?: TxWriteOpts,
): Promise<void> => {
  const parentId = (await tx.get(id))?.parentId ?? null
  if (parentId !== null) {
    const parent = await tx.get(parentId)
    if (parent === null || parent.deleted) await tx.move(id, home, opts)
  }
  await tx.restore(id, patch, opts)
}

/** Restore-time `properties` patch with the tombstone's `aliases` dropped.
 *  Restoring the stored bag verbatim is the obvious simplification and is
 *  wrong: a tombstone can carry a claim some live block took while it was
 *  dead, and re-inserting it trips the alias-uniqueness trigger, rolling
 *  back the CALLER's whole tx. The caller owns the alias write — pass this
 *  as `tx.restore`'s patch, then re-claim the domain's set in the same tx. */
export const restorePropertiesStrippingAliases = async (
  tx: Tx,
  id: string,
): Promise<Record<string, unknown>> => {
  const tombstone = await tx.get(id)
  const restoredProperties = {...(tombstone?.properties ?? {})}
  delete restoredProperties[aliasesProp.name]
  return restoredProperties
}

/** Return aliases with no other live claimant, including sync co-claims that
 * a single oldest-row lookup would hide. Call inside the writing transaction:
 * rewriting an alias bag reinserts every claim, and one competing claim would
 * abort the caller's whole transaction. Yielding it keeps the page reachable. */
export const partitionClaimableAliases = async (
  tx: Tx,
  id: string,
  aliases: readonly string[],
  workspaceId: string,
): Promise<string[]> => {
  const claimable: string[] = []
  for (const alias of aliases) {
    const owners = await tx.aliasClaimants(alias, workspaceId)
    if (owners.every(owner => owner.id === id)) claimable.push(alias)
  }
  return claimable
}

/** Shared primitive — see file header. Returns `{id, inserted}`;
 *  `inserted: true` means this tx wrote the row (fresh or restored). */
export const createOrRestoreTargetBlock = async (
  tx: Tx,
  args: CreateOrRestoreArgs,
): Promise<{ id: string; inserted: boolean }> => {
  try {
    const result = await tx.createOrGet({
      id: args.id,
      workspaceId: args.workspaceId,
      parentId: args.parentId,
      orderKey: args.orderKey,
      content: args.freshContent,
    }, {systemMint: args.systemMint})
    if (result.inserted && args.onInsertedOrRestored) {
      await args.onInsertedOrRestored(tx, args.id)
    }
    return result
  } catch (err) {
    if (err instanceof DeletedConflictError) {
      await restoreAtLiveParent(tx, args.id, args, {
        content: args.freshContent,
        ...(args.stripAliasesOnRestore
          ? {properties: await restorePropertiesStrippingAliases(tx, args.id)}
          : {}),
      })
      if (args.onInsertedOrRestored) {
        await args.onInsertedOrRestored(tx, args.id)
      }
      return {id: args.id, inserted: true}
    }
    // DeterministicIdCrossWorkspaceError, etc. — domain bug, surface
    // loudly. Plugin authors calling this primitive on a deterministic
    // id whose namespace doesn't include workspace_id should expect
    // this throw and not catch it.
    throw err
  }
}

// ──── Deterministic seat ids (UUIDv5) ────

/** Probe cap. The expected indexed depth is 0–2 in realistic
 *  workloads (one rename per alias is rare; multiple is rarer). A cap
 *  surfaces anomalous state — a saturated alias namespace, an infinite
 *  probe loop from a buggy read source — as a loud error rather than a
 *  hang. */
export const ALIAS_SEAT_PROBE_SLOTS = 64

/** The probe input is `${workspaceId}:${alias}:${index}`: two workspaces
 *  typing the same alias get distinct seats, and within a workspace the
 *  index lets parallel probes resolve to additional slots when slot 0 was
 *  claimed by a previous alias that has since been renamed. */
const seatSlotId = (namespace: string, alias: string, workspaceId: string, index: number): string =>
  derivedBlockId({namespace, key: `${workspaceId}:${alias}:${index}`})

/** Deterministic id for the `index`-th alias-seat slot. Slot 0 is the
 *  happy-path id; higher slots are claimed by probes that skipped a
 *  live row claiming a different alias (post-rename) or a tombstoned
 *  prior occupant. Two clients in the same world-state hit the same
 *  index for a given `(alias, workspaceId)`.
 *
 *  `seats` is NOT defaulted: the public namespace is the wrong answer for
 *  an encrypted workspace, and a default is how a caller gets it without
 *  asking (`@/data/aliasSeatNamespace`). */
export const computeAliasSeatId = (
  seats: AliasSeatNamespaces,
  alias: string,
  workspaceId: string,
  index: number = 0,
): string => seatSlotId(seats.mint, alias, workspaceId, index)

/** Single source of truth for the freshly-materialised alias-seat
 *  shape. `ensureAliasTarget` writes a row whose `(content, properties)`
 *  must equal this seed; the restorable-tombstone predicate compares
 *  tombstoned rows back against it. Routing both sites through one
 *  function means drift becomes a one-place syntactic edit instead of
 *  a coordinated update; the `ensureAliasTarget writes the seed shape`
 *  test in `targets.test.ts` is the drift detector. */
export interface AliasSeatSeed {
  content: string
  /** Codec-encoded property map exactly as it lands in `properties_json`.
   *  Mirrors the `tx.setProperty` + `addTypeInTx` calls in
   *  `ensureAliasTarget`'s callback. */
  properties: Readonly<Record<string, unknown>>
}

export const aliasSeatSeed = (alias: string): AliasSeatSeed => ({
  content: alias,
  // `addBlockTypeToProperties` is the sanctioned no-Repo path for raw
  // BlockData construction — it's the same primitive Roam-import uses
  // and keeps us out of the `no-direct-types-prop-writes` lint that
  // guards the live Repo type-invariant surface. The matching live-tx
  // write in `ensureAliasTarget` runs `repo.addTypeInTx`, which
  // produces the same encoded `types` value.
  properties: addBlockTypeToProperties(
    { [aliasesProp.name]: aliasesProp.codec.encode([alias]) },
    PAGE_TYPE,
  ),
})

/** Alias-seat row shape the probe needs. Exposes the raw stored
 *  `content` + encoded `properties` so the restorability predicate can
 *  compare to `aliasSeatSeed` directly; `hasLiveChildren` is the one
 *  signal that needs a separate read (the partial index covers it). */
export interface AliasSeatRow {
  deleted: boolean
  content: string
  /** Codec-encoded property map, exactly as stored on the row. */
  properties: Readonly<Record<string, unknown>>
  /** True iff some live block has parent_id = this row's id. Soft-
   *  delete does not cascade today, so a tombstoned seat with live
   *  children is by definition not transient. */
  hasLiveChildren: boolean
}

/** Read function passed to `resolveAliasSeatId`. Returns the row at
 *  `id` (live or tombstoned) or `null` if no row exists. Concrete
 *  readers below: `aliasSeatReaderFromTx` (inside ensureAliasTarget,
 *  honours read-your-own-writes) and `aliasSeatReaderFromDb`
 *  (read-phase of post-commit processors, hits committed state). */
export type AliasSeatReader = (id: string) => Promise<AliasSeatRow | null>

/** Tx-scoped reader: `tx.get` returns the row including tombstones, with
 *  codec-encoded properties (passed through as-is). `tx.childrenOf`
 *  filters `deleted = 0`, which is what we want — only live children
 *  count as a "user touched" signal at probe time. */
export const aliasSeatReaderFromTx = (tx: Tx): AliasSeatReader =>
  async (id) => {
    const block = await tx.get(id)
    if (block === null) return null
    // childrenOf needs a workspaceId pin or a non-null parent; the row
    // we just loaded gives us workspaceId, so the lookup is well-scoped
    // even for workspace-root seats (parentId === null is the typical
    // alias-seat shape).
    const children = await tx.childrenOf(id, block.workspaceId)
    return {
      deleted: block.deleted,
      content: block.content,
      properties: block.properties,
      hasLiveChildren: children.length > 0,
    }
  }

/** Committed-state SQL reader: used by the read phase of post-commit
 *  processors that don't hold a tx. Reads `deleted` + `properties_json`
 *  + `content` + a live-child existence probe. Robust to property-JSON
 *  parse errors (returns `properties: {}` so the predicate fails; the
 *  probe steps past the slot). */
export const aliasSeatReaderFromDb = (db: ProcessorReadDb): AliasSeatReader =>
  async (id) => {
    const row = await db.getOptional<{deleted: 0 | 1; properties_json: string; content: string}>(
      `SELECT deleted, properties_json, content FROM blocks WHERE id = ?`,
      [id],
    )
    if (row === null) return null
    let properties: Record<string, unknown> = {}
    try {
      properties = JSON.parse(row.properties_json) as Record<string, unknown>
    } catch {
      // Malformed properties_json — leave properties empty; predicate fails.
    }
    // Partial index idx_blocks_parent_order covers (parent_id, deleted=0).
    const childRow = await db.getOptional<{one: 1}>(
      `SELECT 1 AS one FROM blocks WHERE parent_id = ? AND deleted = 0 LIMIT 1`,
      [id],
    )
    return {
      deleted: row.deleted === 1,
      content: row.content,
      properties,
      hasLiveChildren: childRow !== null,
    }
  }

/** Value-equality on encoded property values. The codec output is
 *  JSON-stringifiable (the storage layer encodes properties_json via
 *  JSON.stringify), so structural comparison via JSON text is exact for
 *  the current alias-seat seed (string-list values). If the seed ever
 *  grows to include object-shaped property values, swap to a real
 *  deep-equal — JSON.stringify key order isn't guaranteed across all
 *  inputs (it is for arrays and our current property values, but the
 *  contract weakens if we add unordered objects). */
const encodedPropertyEqual = (a: unknown, b: unknown): boolean =>
  JSON.stringify(a) === JSON.stringify(b)

const propertiesMatchSeed = (
  rowProps: Readonly<Record<string, unknown>>,
  seedProps: Readonly<Record<string, unknown>>,
): boolean => {
  const seedKeys = Object.keys(seedProps)
  if (Object.keys(rowProps).length !== seedKeys.length) return false
  for (const k of seedKeys) {
    if (!encodedPropertyEqual(rowProps[k], seedProps[k])) return false
  }
  return true
}

/** Shape half of the seat predicates, shared with the reference-drop
 *  orphan reaper (issue #402): the row's `(content, properties)` still
 *  equals `aliasSeatSeed(content)` — a machine-minted seat nothing ever
 *  drifted (a rename, a user-added property, or an extra alias all break
 *  the match). Liveness/children checks are the caller's: the tombstone
 *  predicate below wants no live children at all, while the reaper
 *  additionally tolerates the seat's own GENERATED property children — but only
 *  in a child-backed workspace, where an edit to one shows up in the cell this
 *  predicate reads. */
export const matchesAliasSeatSeed = (
  row: Pick<AliasSeatRow, 'content' | 'properties'>,
): boolean => {
  if (row.content === '') return false
  const seed = aliasSeatSeed(row.content)
  return propertiesMatchSeed(row.properties, seed.properties)
}

/** The definition ids whose field rows are a seat's own GENERATED
 *  property machinery in a child-backed workspace. `ensureAliasTarget`
 *  writes exactly two properties at mint — `alias` and `types` — and
 *  post-flip `tx.setProperty` routes each through `writePropertyValueChild`,
 *  so in a flipped workspace EVERY seat has live children from birth.
 *
 *  That makes a bare "has live children?" test invert after the flip: it
 *  stops meaning "a user touched this" and starts meaning "this is a
 *  seat". Every caller gating on children has to subtract these ids first,
 *  and only when the workspace is FLIPPED: there an edit to a generated value
 *  row reprojects into the cell, so the seed match can still see drift. The
 *  backfill no longer mints these rows before the flip, but they remain
 *  reachable there — `is_field_form` is stamped from CONTENT, so a
 *  `::((definition))` block a user writes has the shape, and `blockMerge`'s
 *  catch-up mints it un-gated — so un-flipped nothing can vouch for the subtree
 *  and the caller must not subtract (km-mzsv). Subtract on the `::` bit AND the
 *  id — a bare column match is a content stamp an ordinary `((fieldId))` child
 *  carries too. */
export const generatedSeatFieldIds = (workspaceId: string): ReadonlySet<string> => new Set([
  propertyDefinitionBlockId(workspaceId, aliasesProp.seedKey),
  propertyDefinitionBlockId(workspaceId, typesProp.seedKey),
])

/** Predicate: this tombstoned slot was created by `ensureAliasTarget`
 *  for `alias` and was never touched before cleanup tombstoned it — i.e.
 *  the row's `(content, properties)` still equals `aliasSeatSeed(alias)`
 *  and there are no live children. Anything else (drifted content,
 *  user-added props, leftover children) stays skipped so a user's
 *  explicit deletion of a real page is never undone by a [[…]] retype. */
const isRestorableTransientTombstone = (row: AliasSeatRow, alias: string): boolean =>
  row.deleted
  && !row.hasLiveChildren
  // `aliasSeatSeed(alias).content === alias`, so content-equals-alias plus
  // the shared shape predicate is the whole original comparison.
  && row.content === alias
  && matchesAliasSeatSeed(row)

/** Is `id` one of the deterministic seat-slot ids for `(alias,
 *  workspaceId)`, under any namespace in `seats.recognized`? Pure compute
 *  over the same slot window the probe walks. The reference-drop orphan
 *  reaper (issue #402) uses this as
 *  its machine-mint discriminator: a user-created page can share the
 *  seat SEED SHAPE exactly (quick-find's create-page writes content +
 *  alias + PAGE_TYPE), but it gets a random uuid — only
 *  `ensureAliasTarget` mints rows at these ids, so shape + slot-id
 *  together mean "ours to reap". */
export const isAliasSeatSlotId = (
  seats: AliasSeatNamespaces,
  id: string,
  alias: string,
  workspaceId: string,
): boolean => {
  for (const namespace of seats.recognized) {
    for (let index = 0; index < ALIAS_SEAT_PROBE_SLOTS; index++) {
      if (seatSlotId(namespace, alias, workspaceId, index) === id) return true
    }
  }
  return false
}

/** Walk indexed-deterministic seat slots for `(alias, workspaceId)`,
 *  under `seats.mint` only, until one of:
 *   - empty slot → return that id (caller will insert),
 *   - live row claiming `alias` → return that id (reuse / convergence),
 *   - pristine transient tombstone for `alias` → return that id (caller
 *     restores via `createOrRestoreTargetBlock`'s `DeletedConflictError`
 *     branch). This keeps slot 0 reusable for hot names instead of
 *     burning a fresh slot every cleanup cycle.
 *  Skips live rows claiming a different alias (post-rename) and
 *  tombstones that fail the restorable predicate (drifted content,
 *  user-added props, live children — i.e. anything that wasn't a
 *  pristine cleanup target).
 *
 *  A pristine tombstone under another recognized namespace stays dead and
 *  the probe mints afresh: restoring it would write at an id that names the
 *  alias, and by the predicate it holds nothing to keep. Restoring that
 *  tombstone later by other means meets the fresh seat holding its alias.
 *
 *  Two clients with the same observed world-state probe the same way
 *  and land on the same slot — that's the deterministic-id convergence
 *  guarantee. The restorable predicate is a pure function of the row,
 *  so both clients evaluate it identically. Clients with divergent
 *  state may pick different slots, but PowerSync convergence + the
 *  alias-lookup query handle this case: `block_aliases` is exact-match
 *  by alias text, so a second parseReferences pass on either client
 *  resolves through the lookup rather than the probe. */
export const resolveAliasSeatId = async (
  seats: AliasSeatNamespaces,
  read: AliasSeatReader,
  alias: string,
  workspaceId: string,
): Promise<string> => {
  for (let index = 0; index < ALIAS_SEAT_PROBE_SLOTS; index++) {
    const id = computeAliasSeatId(seats, alias, workspaceId, index)
    const row = await read(id)
    if (row === null) return id
    if (row.deleted) {
      if (isRestorableTransientTombstone(row, alias)) return id
      continue
    }
    if (getAliases(row).includes(alias)) return id
    // Live row claims a different alias — typical post-rename. Probe next.
  }
  throw new Error(
    `resolveAliasSeatId: ${ALIAS_SEAT_PROBE_SLOTS} slots exhausted for alias "${alias}" in workspace "${workspaceId}"`,
  )
}

// ──── Layer 2 — per-domain wrappers ────

/** Ensure a stub-block seat exists for `alias` in `workspaceId`. The
 *  seat is the indexed-deterministic id returned by
 *  `resolveAliasSeatId` — NOT a canonical id for "the block named
 *  alias". Callers should always lookup-first (a real block claiming
 *  the alias has its own id and that's what references should resolve
 *  to); this helper is only invoked when the lookup misses, to
 *  materialise the stub the reference will point at. Inserts at
 *  workspace-root with `content` defaulted to the alias text (so the
 *  freshly-materialised page renders with the alias as its title
 *  instead of empty); sets `aliases` property to `[alias]` on
 *  insert/restore. Steady-state `content !== aliases[0]` is still
 *  allowed — any rename produces it — this is just the creation-time
 *  default. Returns `{id, inserted}`. */
export const ensureAliasTarget = async (
  tx: Tx,
  repo: Repo,
  alias: string,
  workspaceId: string,
  typeSnapshot: TypeRegistrySnapshot = repo.snapshotTypeRegistries(),
  options: {systemMint?: boolean} = {},
): Promise<{ id: string; inserted: boolean }> => {
  // Lookup-first INSIDE the tx, not just at the caller's read phase:
  // the read-phase lookup can go stale between plan build and apply —
  // if a live block claimed the alias in that gap, minting the seat
  // below would set the same alias on a second row, trip the
  // block_aliases_workspace_alias_unique trigger, and roll back the
  // caller's whole write tx (for parseReferences that means the source
  // keeps its mark with no derived ref, and nothing re-fires — found by
  // referencesRecompute.fuzz.test.ts). Binding to the claimant instead
  // converges with what a fresh read-phase lookup would have produced.
  // The seat-slot probe can't catch this case: it only inspects
  // deterministic seat ids, and a claimant created via tx.create has an
  // unrelated id.
  const claimant = await tx.aliasLookup(alias, workspaceId)
  if (claimant !== null) return {id: claimant.id, inserted: false}
  const seats = await aliasSeatNamespacesInTx(tx, repo, workspaceId)
  const id = await resolveAliasSeatId(seats, aliasSeatReaderFromTx(tx), alias, workspaceId)
  const seed = aliasSeatSeed(alias)
  return createOrRestoreTargetBlock(tx, {
    id,
    workspaceId,
    parentId: null,
    orderKey: keyAtEnd(),
    freshContent: seed.content,
    stripAliasesOnRestore: true,
    // Reference stubs yield to an authoritative server page; explicit page creators opt out.
    systemMint: options.systemMint ?? true,
    // The setProperty + addTypeInTx pair below must produce exactly
    // `seed.properties` on disk; the `ensureAliasTarget writes the seed
    // shape` test in targets.test.ts asserts this and is the contract
    // between writer and the restorability predicate.
    onInsertedOrRestored: async (tx, id) => {
      await tx.setProperty(id, aliasesProp, [alias])
      await repo.addTypeInTx(tx, id, PAGE_TYPE, {[aliasesProp.name]: [alias]}, typeSnapshot)
    },
  })
}

// ──── Removing a seat nobody touched ────

/** Is `child` a field row this workspace's own seat machinery generated?
 *
 *  BOTH terms are load-bearing. Without the `::` bit an ordinary
 *  `((aliasesFieldId))` child — a user linking to the definition — reads as
 *  machinery and is swept with the seat. Without the id check a `::` field row
 *  for ANY OTHER definition does, and the seat is tombstoned while that row
 *  stays live underneath it. */
const isGeneratedSeatFieldRow = (
  child: Pick<BlockData, 'referenceTargetId' | 'isFieldForm'>,
  generatedFieldIds: ReadonlySet<string>,
): boolean =>
  child.isFieldForm === true
  && child.referenceTargetId != null
  && generatedFieldIds.has(child.referenceTargetId)

/** Soft-delete the page at `id` if it is a seat this app minted that nobody
 *  has touched since, and say whether it did. The one test for "may this page
 *  go without anyone asking": a wrongly kept seat keeps its name until someone
 *  drops or retypes it, a wrongly deleted one is somebody's page.
 *
 *  The seat's own generated properties (alias / types) materialize as hidden
 *  field rows (docs/properties-as-blocks-migration.html §9) and go with it, or
 *  they would dangle live under the tombstone.
 *
 *  Every check reads through `tx`, so a caller's own earlier verdict may be
 *  stale: a queued user tx can rename the seat, link to it or nest a block
 *  under it before the write lock is held. */
export const reapUntouchedAliasSeat = async (
  tx: Tx,
  seats: AliasSeatNamespaces,
  id: string,
  workspaceId: string,
): Promise<boolean> => {
  if (await tx.hasLiveReferrer(id, workspaceId)) return false
  return deleteSeatAsMinted(tx, seats, id, workspaceId)
}

/** {@link reapUntouchedAliasSeat} without its question about links, which the
 *  caller has answered. */
const deleteSeatAsMinted = async (
  tx: Tx,
  seats: AliasSeatNamespaces,
  id: string,
  workspaceId: string,
): Promise<boolean> => {
  const current = await tx.get(id)
  if (current === null || current.deleted) return false
  // Byte-identical to the machine seed, at a deterministic slot id for its OWN
  // content: a rename moves the content off the slot-id namespace.
  if (!matchesAliasSeatSeed(current)) return false
  if (!isAliasSeatSlotId(seats, id, current.content, workspaceId)) return false

  // A live child that isn't the seat's generated machinery is user content,
  // and tombstoning its parent would strand it.
  //
  // FLIP-GATED, and that is the data-loss guard. Post-flip an edit to a
  // generated value row reprojects into the seat's cell, so the seed match
  // above sees the drift. Pre-flip the projection is dormant and nothing can
  // vouch for the subtree, so ANY child blocks — the rows still occur there: a
  // user can write `::((aliases-definition))` under a seat, and `blockMerge`'s
  // pre-backfill catch-up mints them un-flipped by design. Do not enumerate the
  // ways a user could have touched them instead: an incomplete list deletes an
  // edit silently.
  const generatedFieldIds = generatedSeatFieldIds(workspaceId)
  const children = await tx.childrenOf(id, undefined)
  if (children.length > 0 && !await tx.isPropertyChildBackedWorkspace(workspaceId)) return false
  for (const child of children) {
    if (!isGeneratedSeatFieldRow(child, generatedFieldIds)) return false
    // A generated subtree is exactly field row → at most ONE leaf value child
    // (§9 keeps value children visible, so a user can nest under one). A second
    // value child, or a child under the value, is user content.
    const values = await tx.childrenOf(child.id, undefined)
    if (values.length > 1) return false
    if (values.length === 1 && (await tx.childrenOf(values[0].id, undefined)).length > 0) return false
  }

  await tx.delete(id)
  for (const child of children) await deleteSubtreeInTx(tx, child.id)
  return true
}

/** Does `row` point at the block `id` only by writing its name, `[[alias]]`, in
 *  its text? Such a link means whichever page has the name. One by id means that
 *  block, and so does a property's value: it is stored as an id. */
const linksOnlyByName = (row: BlockData, id: string, alias: string): boolean =>
  row.references.every(ref => ref.id !== id || (ref.sourceField === undefined && ref.alias === alias))
  && (row.referenceTargetId !== id || parseExactReferenceBlockContent(row.content)?.kind === 'alias')

/** Free every one of `names` that only an untouched seat holds, for the block
 *  that claims it back: with a page deleted, re-parsing a `[[name]]` left behind
 *  mints an empty one, which then stands in the way of the page coming back. The
 *  links that brought the empty page about move to the claimant.
 *
 *  Returns the rows that held those links, as they were, or null when no name
 *  was freed. One can be a property's value whose owner has the seat in its cell
 *  but not yet in its references, so the caller re-projects their owners. */
export const releaseUntouchedAliasSeats = async (
  tx: TxImpl,
  repo: Repo,
  names: ReadonlyArray<{alias: string; workspaceId: string; attemptedBlockId: string}>,
): Promise<BlockData[] | null> => {
  let moved: BlockData[] | null = null
  for (const {alias, workspaceId, attemptedBlockId} of names) {
    const holder = await tx.aliasLookup(alias, workspaceId)
    if (holder === null) continue
    const links = await tx.rowsLinkedTo(holder.id, workspaceId)
    if (!links.every(row => linksOnlyByName(row, holder.id, alias))) continue
    const seats = await aliasSeatNamespacesInTx(tx, repo, workspaceId)
    if (!await deleteSeatAsMinted(tx, seats, holder.id, workspaceId)) continue
    moved = [...moved ?? [], ...links]
    for (const row of links) {
      const references = row.references.map(ref => ref.id === holder.id ? {...ref, id: attemptedBlockId} : ref)
      await tx.update(row.id, {references}, {skipMetadata: true})
      if (row.referenceTargetId === holder.id) {
        await tx.stampReferenceTarget(row.id, attemptedBlockId, row.isFieldForm ?? false)
      }
    }
  }
  return moved
}

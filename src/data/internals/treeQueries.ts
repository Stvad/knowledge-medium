/*
 * Recursive CTEs for tree operations against the v2 blocks schema (§11
 * of the data-layer redesign). Two guards on every recursion:
 *
 *   1. `depth < 100` — defensive cap. Catches pathological non-cycle
 *      deep trees and is the safety net if the visited-id guard fails.
 *
 *   2. `INSTR(path, '!' || hex(id) || '/') = 0` — visited-id check via
 *      path-INSTR. Skips any row whose id already appears in the
 *      recursion path-so-far. **Without this guard, UNION ALL would
 *      re-emit cycle members on every loop iteration**, exploding the
 *      result. With it, each block appears at most once.
 *
 * Path encoding: `!hex(id)/` segments separated by `<order_key>`.
 *   - `hex()` makes the path lexically safe regardless of id format
 *     (block ids may contain `/`; e.g. deterministic `daily/<ws>/<date>`).
 *   - `!` (0x21) is the in-segment separator: lexicographically less
 *     than every char in any order_key alphabet (digits, lowercase
 *     letters, `_`) AND every uppercase hex char (`0-9A-F`). This is
 *     what makes `ORDER BY path` produce correct sibling ordering when
 *     one order_key is a prefix of another (e.g. keys `a` and `aa` —
 *     comparing position-by-position, `a == a`, then `!` < `a` →
 *     `a!hex1/` sorts before `aa!hex2/`).
 *   - Trailing `/` per segment makes the visited-id INSTR match
 *     unambiguous (`!hex/` is found only as a complete segment, never
 *     as a prefix of a longer hex).
 *
 * Path is internal to the CTE; consumers ignore it.
 */

import { buildInClause } from './sqlBinds'

/** Returns the rooted subtree, ordered by path (i.e. depth-first, with
 *  siblings sorted by `(order_key, id)` via the path encoding). Filters
 *  `deleted = 0`.
 *
 *  The `INDEXED BY` on the recursive join is load-bearing: SQLite has no
 *  cardinality estimate for a recursive CTE, so whether it uses
 *  `idx_blocks_parent_order` or builds a transient AUTOMATIC index over
 *  every live row — O(table) per execution, ~190ms on a 117k-row DB even
 *  for a 3-row subtree — is a per-database coin flip decided by whatever
 *  `sqlite_stat1` happens to hold (a fresh ANALYZE does not reliably fix
 *  it). The hint pins the good plan; it errors at prepare time if the
 *  index is ever renamed or dropped, which is the loud failure we want.
 *  The query's own `deleted = 0` filter satisfies the partial-index
 *  predicate. See docs/subtree-cte-planner-perf.html. */
export const SUBTREE_SQL = `
  WITH RECURSIVE subtree AS (
    SELECT *,
           '!' || hex(id) || '/' AS path,
           0 AS depth
      FROM blocks
     WHERE id = ? AND deleted = 0
    UNION ALL
    SELECT child.*,
           subtree.path || child.order_key || '!' || hex(child.id) || '/',
           subtree.depth + 1
      FROM subtree
      JOIN blocks AS child INDEXED BY idx_blocks_parent_order
        ON child.parent_id = subtree.id
     WHERE child.deleted = 0
       AND subtree.depth < 100
       AND INSTR(subtree.path, '!' || hex(child.id) || '/') = 0
  )
  SELECT * FROM subtree ORDER BY path
`

/** Returns the leaf-to-root chain for every seed id, INCLUDING the seed
 *  itself at `depth = 0`, in one statement, tagging each row with the
 *  seed it belongs to. Filters `deleted = 0`.
 *
 *  THE ancestor walk — there is no single-id variant, because every
 *  caller reaches it through `ancestorWalk`, which coalesces
 *  concurrent single-id walks into one of these and is what re-excludes
 *  the seed for the callers that want only the ancestors.
 *
 *  The seed is carried rather than filtered here because its `parent_id`
 *  is the only thing that distinguishes a chain that reached the ROOT
 *  from one the walk could not finish — a parent that is soft-deleted or
 *  has not been materialized yet stops the walk and is absent from the
 *  result, so without the seed row an empty chain is unreadable.
 *
 *  Caller supplies `idCount` `?` placeholders bound to the seed ids;
 *  ordering of the input array is not preserved in the result, so
 *  consumers must group by `chain_start_id` themselves. Each chain is
 *  returned leaf-to-root (ascending `depth`). */
export const manyAncestorsSql = (idCount: number): string => {
  if (idCount <= 0) throw new Error('manyAncestorsSql: idCount must be >= 1')
  const placeholders = buildInClause(idCount)
  return `
    WITH RECURSIVE chain AS (
      SELECT blocks.*,
             blocks.id AS chain_start_id,
             '!' || hex(blocks.id) || '/' AS path,
             0 AS depth
        FROM blocks
       WHERE blocks.id IN (${placeholders}) AND blocks.deleted = 0
      UNION ALL
      SELECT parent.*,
             chain.chain_start_id,
             chain.path || '!' || hex(parent.id) || '/',
             chain.depth + 1
        FROM chain
        JOIN blocks AS parent ON parent.id = chain.parent_id
       WHERE parent.deleted = 0
         AND chain.depth < 100
         AND INSTR(chain.path, '!' || hex(parent.id) || '/') = 0
    )
    SELECT * FROM chain
    ORDER BY chain.chain_start_id, chain.depth ASC
  `
}

/** Existence check: is :potentialAncestor an ancestor of :id?
 *  Used by `tx.move`'s cycle-validation: would the new parent be a
 *  descendant of `id`? Parameter order in the SQL: `?, ?` for
 *  `(id, potentialAncestor)`.
 *
 *  Deliberately does NOT filter `deleted = 0`: cycle-freedom is a
 *  structural invariant of `parent_id` that is independent of
 *  soft-delete. A soft-deleted node on the ancestor chain still forms a
 *  real edge — stopping the walk at it would let `move()` create a
 *  durable structural cycle that becomes a live cycle once the deleted
 *  node is restored (see issue #183). */
export const IS_DESCENDANT_OF_SQL = `
  WITH RECURSIVE chain AS (
    SELECT id, parent_id,
           '!' || hex(id) || '/' AS path,
           0 AS depth
      FROM blocks
     WHERE id = ?
    UNION ALL
    SELECT b.id, b.parent_id,
           chain.path || '!' || hex(b.id) || '/',
           chain.depth + 1
      FROM blocks AS b
      JOIN chain ON chain.parent_id = b.id
     WHERE chain.depth < 100
       AND INSTR(chain.path, '!' || hex(b.id) || '/') = 0
  )
  SELECT 1 AS hit FROM chain WHERE id = ? LIMIT 1
`

/** Bounded scan over a set of affected ids — for each id, walks up
 *  parent_id and, if its chain closes onto itself, reports every id
 *  visited along that closing chain (i.e. every member of the cycle
 *  the input id is part of). Used by the row_events tail to surface
 *  sync-introduced cycles (§4.7 detection-only telemetry).
 *
 *  Parameter shape: pass `idCount` `?` placeholders bound to the ids
 *  to scan. Caller is responsible for matching the count.
 *
 *  Why report every cycle member, not just the input id that closed:
 *  drains can split per-row when sync-applied writes arrive in
 *  separate `db.onChange` ticks. For a 2-cycle A↔B introduced by two
 *  sync writes (A.parent←B, then B.parent←A), the drain that sees
 *  the first write scans `idList=[A]` against pre-second-write state
 *  and finds nothing; only the second drain (idList=[B], post-both-
 *  writes) sees the cycle. Reporting just `start_id` would emit
 *  `[B]` and lose A. Reporting the full cycle (`[A, B]`) gives
 *  consumers a complete view from any single drain that catches the
 *  closure, regardless of which member's mutation triggered the
 *  drain. The column alias stays `start_id` so the surface caller
 *  reads (`hits.map(h => h.start_id)`) is unchanged.
 *
 *  Why scoped to affected ids (not all blocks): cycle scans are O(n)
 *  per starting row and we don't need to find every cycle in the DB
 *  — only the ones the just-applied sync writes might have closed.
 *
 *  Why no `deleted = 0` filter: a cycle is a structural property of
 *  `parent_id` regardless of soft-delete. A soft-deleted node on the
 *  closing chain still forms a real edge, and filtering it out would
 *  leave the same blind spot that let the cycle through `move()` in the
 *  first place (issue #183). The detector must see the full structure. */
export const cycleScanSql = (idCount: number): string => {
  if (idCount <= 0) throw new Error('cycleScanSql: idCount must be >= 1')
  const placeholders = Array(idCount).fill('?').join(',')
  return `
    WITH RECURSIVE chain(start_id, id, parent_id, depth) AS (
      SELECT id, id, parent_id, 0
        FROM blocks
       WHERE id IN (${placeholders})
      UNION ALL
      SELECT chain.start_id, b.id, b.parent_id, chain.depth + 1
        FROM chain
        JOIN blocks AS b ON b.id = chain.parent_id
       WHERE chain.depth < 100
    ),
    cyclic AS (
      SELECT DISTINCT start_id FROM chain WHERE depth > 0 AND id = start_id
    )
    SELECT DISTINCT chain.id AS start_id
      FROM chain
      JOIN cyclic ON cyclic.start_id = chain.start_id
  `
}

/** Which rows a child listing reads. Every listing takes its parents as one JSON
 *  id array, bound first, and orders by `(parent_id, order_key, id)`: each
 *  parent's children in outline order, straight from `idx_blocks_parent_order`
 *  with no sort. The reader (`blockReads.ts`) splits the rows by `parent_id`. */
const LIVE_CHILDREN_OF_PARENTS_SQL = `parent_id IN (SELECT value FROM json_each(?)) AND deleted = 0`

/** Direct live children of the bound parents. Machinery form: property field rows INCLUDED — copy,
 *  export, delete-cascade, and the property-children processors must see
 *  them (docs/properties-as-blocks-migration.html §9). */
export const CHILDREN_SQL = `
  SELECT * FROM blocks
   WHERE ${LIVE_CHILDREN_OF_PARENTS_SQL}
   ORDER BY parent_id, order_key, id
`

/** Same as CHILDREN_SQL but returns only `id` and its parent — for the
 *  child-id-only handle (`repo.childIds`) which doesn't need to hydrate the full row
 *  and only declares structural deps (`parent-edge`). Machinery form:
 *  field rows included. */
export const CHILDREN_IDS_SQL = `
  SELECT id, parent_id FROM blocks
   WHERE ${LIVE_CHILDREN_OF_PARENTS_SQL}
   ORDER BY parent_id, order_key, id
`

/** Every property FIELD ROW under `parentCount` parents, live and tombstoned
 *  alike, bound as `[workspaceId, ...parentIds]`. Callers chunk the parents
 *  at `MAX_IDS_PER_IN_CLAUSE`.
 *
 *  The `INDEXED BY` and the workspace term that reaches it are load-bearing:
 *  every other field-row index is `WHERE deleted = 0`, so letting the planner
 *  choose scans the whole database's field rows. */
export const propertyFieldRowsForParentsSql = (columns: string, parentCount: number): string => `
  SELECT ${columns} FROM blocks INDEXED BY idx_blocks_any_field_form
   WHERE workspace_id = ? AND parent_id IN (${buildInClause(parentCount)})
     AND is_field_form = 1 AND reference_target_id IS NOT NULL
   ORDER BY order_key, id
`

/** The registry's half of {@link recognizedFieldRowSql}, bound in this order
 *  after the statement's own parameters: the JSON id list of `property-schema`
 *  blocks the registry cannot parse, the JSON id list of its seed definitions,
 *  and the workspace that registry belongs to. */
export type RecognitionParams = readonly [
  unparseableDefinitionIdsJson: string,
  seedDefinitionIdsJson: string,
  registryWorkspaceId: string,
]

/** Recognition with no registry: `block_types` alone decides. */
export const NO_REGISTRY_RECOGNITION_PARAMS: RecognitionParams = ['[]', '[]', '']

/**
 * VISIBLE-children predicate: excludes a recognized field row
 * (`is_field_form = 1`) from ordinary child listings at any depth — the
 * opt-in view (`propertyChildren: 'none'`), not the default. The outline's
 * hide-all property display; its show-non-hidden display is
 * {@link NON_HIDDEN_CHILDREN_SQL}.
 *
 * Condition 3 (the target names a definition) is the REGISTRY's decision —
 * `isResolvableFieldDefinition` on the tx side. This SQL reads it from the
 * `block_types` index, corrected by the bound {@link RecognitionParams}
 * where the index disagrees with the registry: a tagged block the registry
 * cannot parse is no definition, and a code seed the registry knows is one
 * before its row materializes (issue #389 item 7). The two agree once the
 * registry has caught up with the rows. NOT gated on `properties_migration` —
 * the cell→children backfill mints field rows in un-flipped workspaces too.
 *
 * Both legs are workspace-guarded because a foreign workspace's definition
 * id must degrade to a VISIBLE "unknown field" row per §9.
 *
 * NULL-SAFETY is load-bearing (caught by this file's own tests): the bit
 * is NULL on every unmarked row, and this fragment is consumed under
 * `NOT (...)` — a bare `is_field_form = 1` yields NULL there, and `NOT
 * NULL` is NULL, which WHERE treats as false, silently HIDING every
 * ordinary child. COALESCE pins the three-valued logic down.
 */
export const recognizedFieldRowSql = (rowRef: string): string => `
     COALESCE(${rowRef}.is_field_form, 0) = 1
     AND ${rowRef}.parent_id IS NOT NULL
     AND (
       EXISTS (
         SELECT 1 FROM block_types bt
          WHERE bt.block_id = ${rowRef}.reference_target_id
            AND bt.type = 'property-schema'
            AND bt.workspace_id = ${rowRef}.workspace_id
            AND bt.block_id NOT IN (SELECT value FROM json_each(?))
       )
       OR EXISTS (
         SELECT 1 FROM json_each(?) seed
          WHERE seed.value = ${rowRef}.reference_target_id
            AND ${rowRef}.workspace_id = ?
       )
     )
`

const VISIBLE_CHILD_PREDICATE_SQL = `
   AND NOT (
${recognizedFieldRowSql('blocks')}
   )
`

/** Outline form of {@link CHILDREN_SQL}: excludes recognized field rows.
 *  Bind `[parentIdsJson, ...RecognitionParams]`. Omitting them binds NULL, which
 *  `json_each` reads as zero rows, so a caller that forgets silently gets the
 *  `block_types`-only answer rather than an error. */
export const VISIBLE_CHILDREN_SQL = `
  SELECT * FROM blocks
   WHERE ${LIVE_CHILDREN_OF_PARENTS_SQL}
${VISIBLE_CHILD_PREDICATE_SQL}
   ORDER BY parent_id, order_key, id
`

/** Outline form of {@link CHILDREN_IDS_SQL}. Bind
 *  `[parentIdsJson, ...RecognitionParams]` — see {@link VISIBLE_CHILDREN_SQL}. */
export const VISIBLE_CHILDREN_IDS_SQL = `
  SELECT id, parent_id FROM blocks
   WHERE ${LIVE_CHILDREN_OF_PARENTS_SQL}
${VISIBLE_CHILD_PREDICATE_SQL}
   ORDER BY parent_id, order_key, id
`

/**
 * VISIBLE-subtree form of {@link SUBTREE_SQL}: subtree consumers (panels,
 * navigation, shortcuts, copy in mode `none` on a cell-backed scope) get the
 * same view as the outline rather than a second, more permissive one. Same INTERIM scope as
 * {@link recognizedFieldRowSql}.
 *
 * The recursive descent refuses to step INTO a recognized field-row child,
 * so its entire subtree (value child, comments, everything) is excluded in
 * one step. The ROOT itself is never pruned: it is the seed the caller
 * explicitly asked for, so opening a field row shows its subtree.
 *
 * Bind `[rootId, ...RecognitionParams]` (see {@link VISIBLE_CHILDREN_SQL});
 * the trailing three sit inside the recursive term and are bound once for the
 * statement. Same selected columns + depth
 * semantics as SUBTREE_SQL; the `INDEXED BY` planner-pin note there
 * applies here too.
 */
export const VISIBLE_SUBTREE_SQL = `
  WITH RECURSIVE
  subtree AS (
    SELECT *,
           '!' || hex(id) || '/' AS path,
           0 AS depth
      FROM blocks
     WHERE id = ? AND deleted = 0
    UNION ALL
    SELECT child.*,
           subtree.path || child.order_key || '!' || hex(child.id) || '/',
           subtree.depth + 1
      FROM subtree
      JOIN blocks AS child INDEXED BY idx_blocks_parent_order
        ON child.parent_id = subtree.id
     WHERE child.deleted = 0
       AND subtree.depth < 100
       AND INSTR(subtree.path, '!' || hex(child.id) || '/') = 0
       AND NOT (
${recognizedFieldRowSql('child')}
       )
  )
  SELECT * FROM subtree ORDER BY path
`

/** The registry's half of {@link outlineSkippedFieldRowSql}, bound after the
 *  statement's own parameters: the JSON id list of definitions the outline's default view skips
 *  (`outlineSkippedFieldIds`) and the workspace that registry belongs to. */
export type OutlineSkipParams = readonly [
  skippedDefinitionIdsJson: string,
  registryWorkspaceId: string,
]

export const NO_REGISTRY_OUTLINE_SKIP_PARAMS: OutlineSkipParams = ['[]', '']

/**
 * A field row the outline's default property display skips: one
 * (`is_field_form = 1`, non-root) whose target is in the bound skip list
 * (`outlineSkippedFieldIds` — hidden, or hidden in the outline). Narrower than {@link recognizedFieldRowSql}: every
 * id in the bound list is a definition the registry resolved, so condition 3
 * holds by construction and needs no `block_types` leg. Workspace-guarded for
 * the same reason as there. NULL-safe under `NOT (...)` the same way: an
 * `EXISTS` is never NULL, where `IN` over a NULL target (a marked row whose
 * span resolves nothing) is NULL and would hide the row.
 */
const outlineSkippedFieldRowSql = (rowRef: string): string => `
     COALESCE(${rowRef}.is_field_form, 0) = 1
     AND ${rowRef}.parent_id IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM json_each(?) skipped
        WHERE skipped.value = ${rowRef}.reference_target_id
          AND ${rowRef}.workspace_id = ?
     )
`

const NON_HIDDEN_CHILD_PREDICATE_SQL = `
   AND NOT (
${outlineSkippedFieldRowSql('blocks')}
   )
`

/** Tier-aware outline form of {@link CHILDREN_SQL}: every child except the
 *  field rows the outline's default view skips. Bind `[parentIdsJson, ...OutlineSkipParams]`. */
export const NON_HIDDEN_CHILDREN_SQL = `
  SELECT * FROM blocks
   WHERE ${LIVE_CHILDREN_OF_PARENTS_SQL}
${NON_HIDDEN_CHILD_PREDICATE_SQL}
   ORDER BY parent_id, order_key, id
`

/** Tier-aware outline form of {@link CHILDREN_IDS_SQL}. Bind
 *  `[parentIdsJson, ...OutlineSkipParams]`. */
export const NON_HIDDEN_CHILDREN_IDS_SQL = `
  SELECT id, parent_id FROM blocks
   WHERE ${LIVE_CHILDREN_OF_PARENTS_SQL}
${NON_HIDDEN_CHILD_PREDICATE_SQL}
   ORDER BY parent_id, order_key, id
`

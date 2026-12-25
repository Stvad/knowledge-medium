import { z } from 'zod'
import { backlinksFilterSchema, defineQuery, type QueryCtx, type Schema } from '@/data/api'
import {
  buildQualifiedBlockColumnsSql,
  type BlockRow,
} from '@/data/blockSchema'
import { labelForBlockData } from '@/utils/linkTargetAutocomplete.js'
import {
  hasBacklinksFilter,
  normalizeBacklinksFilter,
  type BacklinksFilter,
} from '@/plugins/backlinks/query.js'
import { backlinkSourceIds } from '@/plugins/backlinks/sourceBatch.js'
import { filteredBacklinkSourceIds } from '@/plugins/backlinks/sources.js'
import {
  TYPED_BLOCKS_LABEL_CHANNEL,
  TYPED_BLOCKS_REFS_OF_CHANNEL,
  TYPED_BLOCKS_STRUCTURE_CHANNEL,
  TYPED_BLOCKS_TYPES_OF_CHANNEL,
  typedBlocksLabelKey,
  typedBlocksRefsOfKey,
  typedBlocksStructureKey,
  typedBlocksTypesOfKey,
} from '@/data/invalidation'
import {
  buildGroupedBacklinks,
  type GroupedBacklinkCandidate,
  type GroupedBacklinkGroup,
} from './grouping.ts'
import {
  EMPTY_GROUPED_BACKLINKS_CONFIG,
  GROUP_WITH_PROP_NAME,
  normalizeGroupedBacklinksConfig,
  type GroupedBacklinksConfig,
} from './config.ts'

export const GROUPED_BACKLINKS_FOR_BLOCK_QUERY = 'groupedBacklinks.forBlock'

/** A source and its ancestry, root-first.
 *
 *  Two readers, neither of them the grouping: `parentIds` is the chain
 *  each entry PAINTS for as long as that source is the block it shows —
 *  captured here, so a paused panel keeps the ancestry its grouping was
 *  built from — and `sourceId` is what the sticky-claim pass reads as the
 *  current source set. Grouping itself reads the context chain from its
 *  own candidates SQL and never looks here. */
export interface GroupedBacklinkSourceParents {
  sourceId: string
  parentIds: string[]
}

export interface GroupedBacklinksResult {
  groups: GroupedBacklinkGroup[]
  total: number
  unfilteredSourceIds: string[]
  sourceParents: GroupedBacklinkSourceParents[]
}

interface ContextRow {
  source_id: string
  context_id: string
  context_kind: 'ref' | 'root'
}
type CandidateRow = ContextRow & BlockRow
/** A context block that is deleted, missing or in another workspace. */
type AbsentContextRow = ContextRow & {id: null}

interface FieldCandidateRow {
  source_id: string
  source_field: string
}

type AttributeCandidateRow = BlockRow & {
  context_id: string
}

interface TypeCandidateRow {
  context_id: string
  /** The context block, or a block it references. */
  typed_id: string
  /** Null for a block with no type. */
  type_name: string | null
}

const groupedBacklinksSchema: Schema<GroupedBacklinksResult> = {
  parse: (input) => input as GroupedBacklinksResult,
}

export const groupedBacklinksConfigSchema = z.object({
  highPriorityTags: z.array(z.string()).optional(),
  lowPriorityTags: z.array(z.string()).optional(),
  excludedTags: z.array(z.string()).optional(),
  excludedPatterns: z.array(z.string()).optional(),
}).optional()

const asBlockRows = (rows: ReadonlyArray<BlockRow>): ReadonlyArray<Record<string, unknown>> =>
  rows as unknown as ReadonlyArray<Record<string, unknown>>

const dependOnSourceContextNode = (
  ctx: QueryCtx,
  workspaceId: string,
  id: string,
): void => {
  ctx.depend({
    kind: 'plugin',
    channel: TYPED_BLOCKS_STRUCTURE_CHANNEL,
    key: typedBlocksStructureKey(workspaceId, id),
  })
  dependOnRefsOf(ctx, workspaceId, id)
}

const dependOnRefsOf = (ctx: QueryCtx, workspaceId: string, id: string): void => {
  ctx.depend({
    kind: 'plugin',
    channel: TYPED_BLOCKS_REFS_OF_CHANNEL,
    key: typedBlocksRefsOfKey(workspaceId, id),
  })
}

const dependOnTypesOf = (ctx: QueryCtx, workspaceId: string, id: string): void => {
  ctx.depend({
    kind: 'plugin',
    channel: TYPED_BLOCKS_TYPES_OF_CHANNEL,
    key: typedBlocksTypesOfKey(workspaceId, id),
  })
}

const dependOnGroupLabel = (
  ctx: QueryCtx,
  workspaceId: string,
  id: string,
): void => {
  ctx.depend({
    kind: 'plugin',
    channel: TYPED_BLOCKS_LABEL_CHANNEL,
    key: typedBlocksLabelKey(workspaceId, id),
  })
}

const resolveSourceParents = async (
  ctx: QueryCtx,
  workspaceId: string,
  sourceIds: readonly string[],
): Promise<GroupedBacklinkSourceParents[]> => {
  if (sourceIds.length === 0) return []

  // The walks start in one tick, so they share a statement. Each chain is
  // leaf-to-root, excluding the source. deps:'none' because the context-node
  // deps declared below are the point of the walk; grouping itself reads the
  // context chain from its own candidates SQL.
  const walks = await Promise.all(sourceIds.map(id => ctx.run('core.ancestors', {id}, {deps: 'none'})))
  return sourceIds.map((sourceId, index) => {
    const {ancestors, stoppedAtParentId} = walks[index]
    dependOnSourceContextNode(ctx, workspaceId, sourceId)
    for (const ancestor of ancestors) dependOnSourceContextNode(ctx, ancestor.workspaceId, ancestor.id)
    // A parent the walk could not include is context again once it comes back. By
    // row: the parent may arrive in another workspace, under that one's keys.
    if (stoppedAtParentId !== null) ctx.depend({kind: 'row', id: stoppedAtParentId})
    return {sourceId, parentIds: ancestors.map(ancestor => ancestor.id).reverse()}
  })
}

/** Source ids ride in a single JSON-array bind parameter and unpack
 *  via `json_each`. One bind regardless of source count — avoids
 *  the SQLite parameter ceiling that would have been hit by a
 *  per-id `VALUES (?)` list on heavily-linked targets. */
const SOURCE_IDS_CTE = `source_ids(id) AS (SELECT value FROM json_each(?))`

/** Joins `refs`, the edges out of each row before it, on `refs.source_id = …`.
 *
 *  Both pins are load-bearing. A CTE carries no cardinality estimate, so the
 *  `CROSS JOIN` keeps it outer: left free, the planner drives from every edge
 *  of the workspace. The `INDEXED BY` makes each row's lookup seek its own
 *  edges: without statistics (a device's first sync until its first ANALYZE)
 *  the planner takes the workspace or target index and walks all of those
 *  edges once per row. */
const JOIN_EDGES_BY_SOURCE = `CROSS JOIN block_references refs INDEXED BY sqlite_autoindex_block_references_1`

/** Hydrate the member (source/backlink) rows by id. Grouping consumes the
 *  members' *references* (via `block_references`) and their parent edges, but
 *  never the members' own rows — `filteredBacklinkSourceIds` returns ids only.
 *  Group-header actions (e.g. daily-notes "spread") gate visibility on each
 *  member's content through the action's `isVisible` (`block.peek()`), so this
 *  primes those rows into the cache. One JSON-array bind (same trick as
 *  `SOURCE_IDS_CTE`) avoids the SQLite parameter ceiling on heavily-linked
 *  targets. */
export const SELECT_GROUPED_BACKLINK_MEMBER_ROWS_SQL = `
  WITH ${SOURCE_IDS_CTE}
  SELECT ${buildQualifiedBlockColumnsSql('b')}
  FROM source_ids s
  JOIN blocks b ON b.id = s.id
  WHERE b.deleted = 0
`

/** Every context block of each source. One that is deleted, missing or in
 *  another workspace comes back with null block columns: the caller depends on
 *  it, since it is a group once it returns or arrives.
 *
 *  Group context = (refs from source + each ancestor) UNION (root
 *  ancestor's own id). Roam-style: "what context is each backlink
 *  in?" — the page it lives on plus any tags/refs anywhere up the
 *  chain. Source ids come pre-filtered from the backlinks wrapper
 *  (which delegates to typed-blocks predicates), so this SQL is now
 *  filter-free and just walks ancestors for the given source set. */
export const SELECT_GROUPED_BACKLINK_CANDIDATES_SQL = `
  WITH RECURSIVE
    ${SOURCE_IDS_CTE},
    ancestor_chain(source_id, anc_id, anc_parent_id, depth, path, ws) AS (
      SELECT s.id, b.id, b.parent_id, 0, '!' || hex(b.id) || '/', b.workspace_id
      FROM source_ids s
      JOIN blocks b ON b.id = s.id
      WHERE b.deleted = 0
      UNION ALL
      SELECT
        ancestor_chain.source_id,
        parent.id,
        parent.parent_id,
        ancestor_chain.depth + 1,
        ancestor_chain.path || '!' || hex(parent.id) || '/',
        ancestor_chain.ws
      FROM ancestor_chain
      JOIN blocks parent ON parent.id = ancestor_chain.anc_parent_id
      WHERE parent.deleted = 0
        -- A sync-applied parent edge can leave the source's workspace; the
        -- context walk stops there, so nothing past it becomes a group.
        AND parent.workspace_id = ancestor_chain.ws
        AND ancestor_chain.depth < 100
        AND INSTR(ancestor_chain.path, '!' || hex(parent.id) || '/') = 0
    ),
    group_context_refs AS (
      SELECT DISTINCT
        ancestor_chain.source_id,
        refs.target_id AS context_id,
        'ref' AS context_kind
      FROM ancestor_chain
      ${JOIN_EDGES_BY_SOURCE} ON refs.source_id = ancestor_chain.anc_id
      WHERE refs.workspace_id = ?
        AND (refs.source_field = '' OR refs.target_id NOT IN (SELECT value FROM json_each(?)))
      UNION
      SELECT
        ancestor_chain.source_id,
        ancestor_chain.anc_id AS context_id,
        'root' AS context_kind
      FROM ancestor_chain
      WHERE ancestor_chain.anc_parent_id IS NULL
    )
  SELECT DISTINCT
    cr.source_id AS source_id,
    cr.context_id AS context_id,
    cr.context_kind AS context_kind,
    ${buildQualifiedBlockColumnsSql('group_block')}
  FROM group_context_refs cr
  -- LEFT JOIN also pins the order: as an inner join, SQLite drives from every
  -- live block in the workspace and builds an automatic index on the context
  -- rows instead of looking up each group block by id. A condition on the block
  -- in a WHERE would make it one.
  LEFT JOIN blocks group_block ON group_block.id = cr.context_id
    AND group_block.deleted = 0
    -- A sync-applied edge (a parent or a reference) can reach another
    -- workspace's block; it is not a group of this one. The requested
    -- workspace is bound, not read off the source: sync rewrites a row's
    -- workspace_id in place, so the source may have moved since it was listed.
    AND group_block.workspace_id = ?
  ORDER BY cr.source_id, coalesce(group_block.user_updated_at, group_block.updated_at) DESC, group_block.id
`

export const SELECT_GROUPED_BACKLINK_FIELD_CANDIDATES_SQL = `
  WITH ${SOURCE_IDS_CTE}
  SELECT DISTINCT
    refs.source_id AS source_id,
    refs.source_field AS source_field
  FROM source_ids s
  ${JOIN_EDGES_BY_SOURCE} ON refs.source_id = s.id
  WHERE refs.workspace_id = ?
    -- The unary plus keeps the target list out of the index term, where it
    -- would multiply the seeks: one per source and target.
    AND +refs.target_id IN (SELECT value FROM json_each(?))
    AND refs.source_field != ''
  ORDER BY refs.source_id, refs.source_field
`

/** Roam-date `addAttributeGroups` equivalent. For each context block C
 *  that the main candidates query surfaced (i.e. a block any backlink
 *  references directly or through an ancestor), pull C's `groupWith`
 *  property values via `block_references.source_field`. The caller
 *  fans these out: every source whose context chain contained C also
 *  gets C's groupWith targets as additional group candidates. The
 *  context block ids ride in via the same JSON-array bind trick as
 *  `SOURCE_IDS_CTE` so we don't hit the SQLite parameter ceiling. */
export const SELECT_GROUPED_BACKLINK_ATTRIBUTE_CANDIDATES_SQL = `
  WITH context_ids(id) AS (SELECT value FROM json_each(?))
  SELECT DISTINCT
    refs.source_id AS context_id,
    ${buildQualifiedBlockColumnsSql('group_block')}
  FROM context_ids c
  ${JOIN_EDGES_BY_SOURCE} ON refs.source_id = c.id
  JOIN blocks group_block ON group_block.id = refs.target_id
  WHERE refs.workspace_id = ?
    AND refs.source_field = ?
    AND refs.target_id NOT IN (SELECT value FROM json_each(?))
    AND group_block.deleted = 0
    -- The main statement's workspace rule, here as defence in depth: no
    -- test reaches a groupWith target that its source's direct context
    -- does not already outrank.
    AND group_block.workspace_id = refs.workspace_id
  ORDER BY refs.source_id, coalesce(group_block.user_updated_at, group_block.updated_at) DESC, group_block.id
`

/** Type enrichment. For each distinct context block C the main query
 *  surfaced, the types of (A) C itself and (B) blocks that C references one
 *  hop out. The result is keyed by the original context_id so the JS side can
 *  fan out: every source whose context chain reached C also picks up the
 *  produced type names as group candidates. A block with no type comes back
 *  too, with a null: the caller depends on every block read here, since any of
 *  them can gain a first type. The context block ids ride in via the same
 *  JSON-array bind trick as `SOURCE_IDS_CTE` so we don't hit the SQLite
 *  parameter ceiling. */
export const SELECT_GROUPED_BACKLINK_TYPE_CANDIDATES_SQL = `
  WITH context_ids(id) AS (SELECT value FROM json_each(?)),
  typed(context_id, id) AS (
    SELECT c.id, c.id FROM context_ids c
    UNION
    SELECT refs.source_id, refs.target_id
      FROM context_ids c
      ${JOIN_EDGES_BY_SOURCE} ON refs.source_id = c.id
     WHERE refs.workspace_id = ?
  )
  SELECT typed.context_id AS context_id, typed.id AS typed_id, bt.type AS type_name
    FROM typed
    LEFT JOIN block_types bt
      ON bt.block_id = typed.id
     AND bt.workspace_id = ?
  ORDER BY context_id, type_name
`

/** Groups backlink sources by the context each sits in, whichever of
 *  `targetIds` they link, and declares what that grouping depends on. Which
 *  blocks are sources, and in what order, is the caller's to decide. */
export const groupBacklinkSources = async (
  ctx: QueryCtx,
  {workspaceId, targetIds, sourceIds, groupingConfig}: {
    workspaceId: string
    targetIds: readonly string[]
    sourceIds: readonly string[]
    groupingConfig?: Partial<GroupedBacklinksConfig>
  },
): Promise<Pick<GroupedBacklinksResult, 'groups' | 'sourceParents'>> => {
  if (sourceIds.length === 0) return {groups: [], sourceParents: []}

  const sourceParents = await resolveSourceParents(ctx, workspaceId, sourceIds)
  // One JSON-array bind for the source-ids CTE (vs one per id).
  // Avoids the SQLite parameter ceiling on heavily-linked targets.
  const sourceIdsJson = JSON.stringify(sourceIds)
  const targetIdsJson = JSON.stringify(targetIds)

  // Prime member rows (see SELECT_GROUPED_BACKLINK_MEMBER_ROWS_SQL).
  // `declareRowDeps: false` keeps the ids-only projection's invalidation
  // shape: a plain content edit to a member won't re-fire this collection
  // handle (a date-ref add/remove still will — the sources already declare
  // refs-of deps via `dependOnSourceContextNode`).
  //
  // These three only after `resolveSourceParents`: it declares the dependencies
  // of every block they read through, and a write that lands before that and
  // after one of these reads would go unnoticed.
  const [memberRows, contextRows, fieldCandidateRows] = await Promise.all([
    ctx.db.getAll<BlockRow>(SELECT_GROUPED_BACKLINK_MEMBER_ROWS_SQL, [sourceIdsJson]),
    ctx.db.getAll<CandidateRow | AbsentContextRow>(
      SELECT_GROUPED_BACKLINK_CANDIDATES_SQL,
      [sourceIdsJson, workspaceId, targetIdsJson, workspaceId],
    ),
    ctx.db.getAll<FieldCandidateRow>(
      SELECT_GROUPED_BACKLINK_FIELD_CANDIDATES_SQL,
      [sourceIdsJson, workspaceId, targetIdsJson],
    ),
  ])
  ctx.hydrateBlocks(asBlockRows(memberRows), {declareRowDeps: false})

  const candidateRows: CandidateRow[] = []
  for (const row of contextRows) {
    // `typesOf` fires when the block returns or arrives, typed or not.
    if (row.id === null) dependOnTypesOf(ctx, workspaceId, row.context_id)
    else candidateRows.push(row)
  }

  // groupWith expansion (roam-date `addAttributeGroups` parallel). The
  // distinct set of context blocks the main query found becomes the
  // input set: for each, look up `block_references` rows with
  // `source_field='groupWith'` and treat the targets as additional
  // group candidates for every source whose context chain reached
  // that context block.
  const sourcesByContextId = new Map<string, Set<string>>()
  for (const row of candidateRows) {
    let sources = sourcesByContextId.get(row.id)
    if (!sources) {
      sources = new Set()
      sourcesByContextId.set(row.id, sources)
    }
    sources.add(row.source_id)
  }
  const contextIds = Array.from(sourcesByContextId.keys())
  // Both enrichments below read each context block's outgoing references.
  for (const contextId of contextIds) dependOnRefsOf(ctx, workspaceId, contextId)
  const contextIdsJson = contextIds.length === 0 ? '[]' : JSON.stringify(contextIds)
  // Type enrichment runs against the same context_ids set: types of
  // each context block (Path A) UNION types of blocks each context
  // block references one hop out (Path B). Both paths feed 'type'-kind
  // candidates that participate in the normal default-priority pool.
  const [attributeCandidateRows, typeCandidateRows] = contextIds.length === 0
    ? [[], []]
    : await Promise.all([
      ctx.db.getAll<AttributeCandidateRow>(
        SELECT_GROUPED_BACKLINK_ATTRIBUTE_CANDIDATES_SQL,
        [contextIdsJson, workspaceId, GROUP_WITH_PROP_NAME, targetIdsJson],
      ),
      ctx.db.getAll<TypeCandidateRow>(
        SELECT_GROUPED_BACKLINK_TYPE_CANDIDATES_SQL,
        [contextIdsJson, workspaceId, workspaceId],
      ),
    ])
  for (const typedId of new Set(typeCandidateRows.map(row => row.typed_id))) {
    dependOnTypesOf(ctx, workspaceId, typedId)
  }

  // User-defined types store the block-type block's id in `types[]`
  // (not its label string), so a raw `type_name` is a UUID we have
  // to dereference for display. Use the in-memory merged `repo.types`
  // registry — it carries both kernel/plugin code types and the
  // block-built user types (materialized at runtime by `UserTypesService`
  // through the type-definition registry). O(1) Map lookup, no DB roundtrip.
  //
  // A SQL-driven label lookup against `blocks` measured 4 seconds
  // for 4 ids in practice on a real-world DB (the planner couldn't
  // keep the join cheap regardless of whether json_each was on the
  // left or the right). The in-memory path sidesteps that entirely.
  //
  // Eventual consistency: renaming a type block republishes the
  // registry but does not invalidate this query handle, so the panel
  // keeps the previous label until any other dep wakes the resolver.
  // Accepted in exchange for the perf win.
  const typesRegistry = ctx.repo.types
  const typeLabelById = new Map<string, string>()
  for (const contribution of typesRegistry.values()) {
    typeLabelById.set(contribution.id, contribution.label ?? contribution.id)
  }

  const groupRowsById = new Map<string, BlockRow>()
  for (const row of candidateRows) {
    groupRowsById.set(row.id, row)
  }
  for (const row of attributeCandidateRows) {
    if (!groupRowsById.has(row.id)) groupRowsById.set(row.id, row)
  }
  const groupData = ctx.hydrateBlocks(asBlockRows(Array.from(groupRowsById.values())), {declareRowDeps: false})
  for (const group of groupData) dependOnGroupLabel(ctx, group.workspaceId, group.id)
  const labelByGroupId = new Map(groupData.map(data => [data.id, labelForBlockData(data, data.id)]))

  const candidates: GroupedBacklinkCandidate[] = candidateRows.map(row => ({
    sourceId: row.source_id,
    groupId: row.id,
    groupLabel: labelByGroupId.get(row.id) ?? (row.content.trim() || row.id),
    kind: row.context_kind === 'root' ? 'root' : 'ref',
  }))
  for (const row of fieldCandidateRows) {
    candidates.push({
      sourceId: row.source_id,
      groupId: `field:${row.source_field}`,
      groupLabel: row.source_field,
      kind: 'field',
    })
  }
  for (const row of attributeCandidateRows) {
    const sources = sourcesByContextId.get(row.context_id)
    if (!sources) continue
    const groupLabel = labelByGroupId.get(row.id) ?? (row.content.trim() || row.id)
    for (const sourceId of sources) {
      candidates.push({
        sourceId,
        groupId: row.id,
        groupLabel,
        kind: 'attribute',
      })
    }
  }

  // Type candidates: groupId namespaces type names (`type:<name>`) so
  // they never collide with block-id-based groups. Same source can be
  // reached via Path A and Path B for the same type name — dedup per
  // (sourceId, typeName) so we don't double-count members and skew
  // pickLargestGroup. groupId equality alone isn't enough because
  // CandidateGroup uses a Set on sourceIds, but a candidate already
  // ingested would still re-trigger label/priority bookkeeping.
  const emittedTypeCandidates = new Set<string>()
  for (const row of typeCandidateRows) {
    if (row.type_name === null) continue
    const sources = sourcesByContextId.get(row.context_id)
    if (!sources) continue
    const groupId = `type:${row.type_name}`
    const groupLabel = typeLabelById.get(row.type_name) ?? row.type_name
    for (const sourceId of sources) {
      const key = `${sourceId}\x00${groupId}`
      if (emittedTypeCandidates.has(key)) continue
      emittedTypeCandidates.add(key)
      candidates.push({
        sourceId,
        groupId,
        groupLabel,
        kind: 'type',
      })
    }
  }

  return {
    groups: buildGroupedBacklinks({
      targetIds,
      sourceOrder: sourceIds,
      candidates,
      groupingConfig: normalizeGroupedBacklinksConfig(groupingConfig ?? EMPTY_GROUPED_BACKLINKS_CONFIG),
    }),
    sourceParents,
  }
}

export const groupedBacklinksForBlockQuery = defineQuery<
  {
    workspaceId: string
    id: string
    filter?: BacklinksFilter
    groupingConfig?: Partial<GroupedBacklinksConfig>
  },
  GroupedBacklinksResult
>({
  name: GROUPED_BACKLINKS_FOR_BLOCK_QUERY,
  argsSchema: z.object({
    workspaceId: z.string(),
    id: z.string(),
    filter: backlinksFilterSchema.optional(),
    groupingConfig: groupedBacklinksConfigSchema,
  }),
  resultSchema: groupedBacklinksSchema,
  resolve: async ({workspaceId, id, filter, groupingConfig}, ctx) => {
    if (!workspaceId || !id) {
      return {groups: [], total: 0, unfilteredSourceIds: [], sourceParents: []}
    }

    const normalizedFilter = normalizeBacklinksFilter(filter)

    // Target structural dep — mirrors the backlinks wrapper. Re-resolve
    // if the target is deleted/restored without making target content
    // part of the collection query contract.
    ctx.depend({
      kind: 'plugin',
      channel: TYPED_BLOCKS_STRUCTURE_CHANNEL,
      key: typedBlocksStructureKey(workspaceId, id),
    })

    // Inline-resolve the typed-block-id calls so their deps (typed-blocks
    // reference/property/type channels, plus structural deps for filters)
    // register against THIS handle, not the sub-query's handle. A
    // `repo.query[BACKLINKS_FOR_BLOCK_QUERY](...).load()` would
    // execute correctly but leave the grouped handle without the
    // invalidation triggers that wake the backlinks handle.
    const unfilteredSourceIds = await backlinkSourceIds(ctx, workspaceId, id)
    const sourceIds = hasBacklinksFilter(normalizedFilter)
      ? await filteredBacklinkSourceIds(ctx, workspaceId, id, normalizedFilter)
      : unfilteredSourceIds
    return {
      ...await groupBacklinkSources(ctx, {workspaceId, targetIds: [id], sourceIds, groupingConfig}),
      total: sourceIds.length,
      unfilteredSourceIds,
    }
  },
})

declare module '@/data/api' {
  interface QueryRegistry {
    [GROUPED_BACKLINKS_FOR_BLOCK_QUERY]: typeof groupedBacklinksForBlockQuery
  }
}

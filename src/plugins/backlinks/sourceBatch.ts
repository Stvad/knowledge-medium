/**
 * The backlink sources of a target, answered for every target asked about in
 * the same microtask by ONE statement per kind of edge: the mentions (every
 * edge but those another surface owns, `edgeExclusions.ts`) or the edges of one
 * property (`{field}`, how a thread's target finds its threads). Self
 * references and canonical value copies represented by an owner property are
 * excluded. This is the one place that decides
 * what a backlink source is; the filtered route (`sources.ts`) narrows it.
 *
 * The badge count and the unfiltered `backlinks.forBlock` list both come from
 * here: two projections of one statement, which keeps "3" on the badge equal
 * to the 3 rows the list shows on expand.
 *
 * The transport — coalescing, chunking, failure scope — is `readBatch.ts`.
 */

import type { QueryCtx, QueryReadDb } from '@/data/api'
import { PROPERTY_SCHEMA_TYPE } from '@/data/blockTypes'
import { optionalRefValuePresetCore, refValuePresetCore } from '@/data/kernelValuePresetCores'
import { presetConfigProp, presetIdProp, propertyNameProp } from '@/data/properties'
import { DAILY_NOTE_TYPE, dayValuePresetCore } from '@/plugins/daily-notes/schema'
import {
  TYPED_BLOCKS_REFERENCE_CHANNEL,
  TYPED_BLOCKS_REFERENCE_FIELD_CHANNEL,
  typedBlocksReferenceFieldKey,
  typedBlocksReferenceKey,
} from '@/data/invalidation'
import { ReadBatcher, readBatcherPerDb } from '@/data/internals/readBatch'
import { MAX_IDS_PER_IN_CLAUSE } from '@/data/internals/sqlBinds'
import { edgePredicate, type BacklinkEdges, type EdgePredicate } from './edgeExclusions.ts'
import {
  BACKLINK_PRESENTATION_CHANNEL,
  backlinkPresentationAnyFieldKey,
  backlinkPresentationFieldKey,
  backlinkPresentationTargetKey,
} from './presentationInvalidation'

type Projection = 'ids' | 'count'
type Answer<P extends Projection> = P extends 'ids' ? readonly string[] : number

/** The `target_edges` predicate is a COPY of the typed-query compiler's
 *  `referencedBy` branch plus `backlinks.forBlock`'s self filter, ordered as
 *  `created-desc` orders; `candidates` adds the edge predicate. Built from the
 *  compiler's own per-target SQL instead (one `UNION ALL` arm per target), a
 *  wave measured several times slower than this `IN` list. `query.test.ts`
 *  pins the filtered list, which starts from the compiler, to the same ids in
 *  the same order.
 *
 *  Two clauses are defence in depth, kept to mirror the compiler: `b.deleted =
 *  0` (the references trigger already keeps `block_references` to live
 *  sources) and the `b.id` tiebreak (a seeded `created_at` tie came out in id
 *  order without it). */
const backlinkSourcesSql = (
  targetCount: number,
  projection: Projection,
  edges: EdgePredicate,
  maxValueParents: number,
): string => {
  const preset = `json_extract(definition.properties_json, '$."${presetIdProp.name}"')`
  const targetTypes = `$."${presetConfigProp.name}".targetTypes`
  const dayField = `(${preset} = '${dayValuePresetCore.id}' OR (
    ${preset} IN ('${refValuePresetCore.id}', '${optionalRefValuePresetCore.id}')
    AND json_array_length(definition.properties_json, '${targetTypes}') = 1
    AND json_extract(definition.properties_json, '${targetTypes}[0]') = '${DAILY_NOTE_TYPE}'
  ))`
  const bareId = `e.content = '((' || e.target_id || '))'`
  const bareAlias = `(e.reference_target_id = e.target_id AND e.content = '[[' || e.alias || ']]')`
  // An edge `hidden` can hide: a bare value of its target. Whether it is hidden
  // depends on its parent's row, which `resolveSources` depends on.
  const valueShaped = `e.source_field = '' AND (${bareId} OR ${bareAlias})`
  // `target_edges` stays inlined so the owner lookup can seek the
  // `block_references` primary key by (source, target); materialized, it scans
  // every edge of the target per candidate. That seek also needs
  // `block_references` statistics: without them, while `blocks` has some, the
  // planner takes the target index there too, until the analyze pass runs.
  // `candidates` is the one pass over a target's edges that both arms read.
  //
  // `hidden`: a canonical value reference repeats its owner's same-field edge,
  // and goes with it when that edge is excluded, so the owner lookup must read
  // the edges before the edge predicate.
  // Other content and edges keep their own source, including notes below value
  // blocks. An unresolved definition cannot establish that identity, so its
  // values stay visible. Day fields also store whole wikilinks as their
  // canonical reference spelling. Accepted: self edges are left out before the
  // owner lookup, so a property pointing at its own block shows its value,
  // excluded or not.
  const ctes = `target_edges AS NOT MATERIALIZED (
    SELECT br.target_id, br.source_field, br.alias, b.id, b.parent_id, b.content, b.workspace_id, b.reference_target_id
      FROM block_references br
      JOIN blocks b ON b.id = br.source_id
     WHERE br.workspace_id = ?
       AND br.target_id IN (${Array.from({length: targetCount}, () => '?').join(', ')})
       AND b.deleted = 0
       AND b.id != br.target_id
  ), candidates AS MATERIALIZED (
    SELECT e.target_id, e.id, e.parent_id, ${valueShaped} AS value_shaped,
      CASE WHEN ${valueShaped} THEN EXISTS (
       SELECT 1 FROM blocks field
       JOIN blocks definition ON definition.id = field.reference_target_id
       JOIN block_types definition_type ON definition_type.block_id = definition.id
         AND definition_type.type = '${PROPERTY_SCHEMA_TYPE}'
       JOIN target_edges owner_edge ON owner_edge.id = field.parent_id
         AND owner_edge.target_id = e.target_id
         AND owner_edge.source_field = json_extract(definition.properties_json, '$."${propertyNameProp.name}"')
        WHERE (${bareId} OR ${dayField})
          AND field.id = e.parent_id AND field.is_field_form = 1 AND field.deleted = 0
          AND field.workspace_id = e.workspace_id
          AND field.workspace_id = definition.workspace_id
          AND definition.deleted = 0
      ) ELSE 0 END AS hidden
      FROM target_edges e
     WHERE (${edges.sql})
  ), pairs(target_id, id) AS (
    SELECT DISTINCT target_id, id FROM candidates WHERE NOT hidden
  )`
  // One past the cap, so the reader can tell "at the cap" from "over it". Bounds
  // the rows returned, not the grouping before it; the reader decides 'many'
  // from the count either way.
  const valueParents = `SELECT target_id, NULL, NULL, NULL, parent_id FROM (
      SELECT target_id, parent_id, ROW_NUMBER() OVER (PARTITION BY target_id) AS n
        FROM candidates WHERE value_shaped AND parent_id IS NOT NULL
       GROUP BY target_id, parent_id
    ) WHERE n <= ${maxValueParents + 1}`
  return projection === 'count'
    ? `WITH ${ctes}
       SELECT p.target_id AS target_id, NULL AS id, COUNT(*) AS count, NULL AS created_at, NULL AS value_parent
         FROM pairs p GROUP BY p.target_id
       UNION ALL ${valueParents}`
    : `WITH ${ctes}
       SELECT p.target_id AS target_id, p.id AS id, NULL AS count, b.created_at AS created_at, NULL AS value_parent
         FROM pairs p JOIN blocks b ON b.id = p.id
       UNION ALL ${valueParents}
       ORDER BY target_id, created_at DESC, id`
}

/** One target's sources, and the parents of its edges the batch could hide as
 *  a field's value (`valueShaped`), hidden or not: a change to one of those
 *  rows' field-ness, or to a definition, is what can change the answer without
 *  a reference edge changing. `'many'` past the batcher's cap, where a dependency per parent
 *  would cost more than re-reading on any field row's change. */
export interface BacklinkSources<A> {
  answer: A
  valueParents: readonly string[] | 'many'
}

const MAX_VALUE_PARENTS = 100

/** Requests one statement can answer: same workspace, projection and edges. */
interface Key {
  workspaceId: string
  projection: Projection
  edges: EdgePredicate
  edgesKey: string
}

const edgesKeyOf = (edges: EdgePredicate): string => JSON.stringify([edges.sql, edges.params])

const sameStatement = (a: Key, b: Key): boolean =>
  a.workspaceId === b.workspaceId && a.projection === b.projection &&
  a.edgesKey === b.edgesKey

export class BacklinkSourceBatcher {
  private readonly batch: ReadBatcher<Key, BacklinkSources<Answer<Projection>>>

  /** `maxTargets`: one bind per target, under the shared ceiling. */
  constructor(
    db: QueryReadDb,
    maxTargets: number = MAX_IDS_PER_IN_CLAUSE,
    maxValueParents: number = MAX_VALUE_PARENTS,
  ) {
    this.batch = new ReadBatcher(db, {
      sameGroup: sameStatement,
      maxIdsPerStatement: maxTargets,
      read: async ({workspaceId, projection, edges}, targets) => {
        const rows = await db.getAll<{target_id: string; id?: string; count?: number; value_parent?: string | null}>(
          backlinkSourcesSql(targets.length, projection, edges, maxValueParents),
          [workspaceId, ...targets, ...edges.params],
        )
        const answers = new Map<string, string[] | number>()
        const parents = new Map<string, string[]>()
        const append = (lists: Map<string, unknown>, key: string, value: string) => {
          const list = lists.get(key) as string[] | undefined
          if (list) list.push(value)
          else lists.set(key, [value])
        }
        for (const row of rows) {
          if (row.value_parent != null) append(parents, row.target_id, row.value_parent)
          else if (projection === 'count') answers.set(row.target_id, row.count!)
          else append(answers, row.target_id, row.id!)
        }
        const none = projection === 'count' ? 0 : Object.freeze([]) as readonly string[]
        return (id): BacklinkSources<Answer<Projection>> => {
          const valueParents = parents.get(id) ?? []
          return {
            answer: answers.get(id) ?? none,
            valueParents: valueParents.length > maxValueParents ? 'many' : valueParents,
          }
        }
      },
    })
  }

  request<P extends Projection>(
    workspaceId: string,
    targetId: string,
    projection: P,
    edges: EdgePredicate,
  ): Promise<BacklinkSources<Answer<P>>> {
    return this.batch.request(targetId, {
      workspaceId, projection, edges, edgesKey: edgesKeyOf(edges),
    }) as Promise<BacklinkSources<Answer<P>>>
  }
}

const batcherFor = readBatcherPerDb(db => new BacklinkSourceBatcher(db))

/** Resolve one target through the batch and declare what its answer depends
 *  on: the target's reference channel, as `core.typedBlockIds` does for
 *  `referencedBy: {id}` (or, for one property's edges, that field's key), and
 *  the presentation keys that could hide one of its values (`BacklinkSources`). */
const resolveSources = async <P extends Projection>(
  ctx: QueryCtx,
  workspaceId: string,
  targetId: string,
  projection: P,
  edges: BacklinkEdges,
): Promise<Answer<P>> => {
  // One property's edges change only with that field's key; the broad
  // reference channel would re-resolve on every mention of the target too.
  ctx.depend(edges === 'mentions'
    ? {kind: 'plugin', channel: TYPED_BLOCKS_REFERENCE_CHANNEL, key: typedBlocksReferenceKey(workspaceId, targetId)}
    : {kind: 'plugin', channel: TYPED_BLOCKS_REFERENCE_FIELD_CHANNEL, key: typedBlocksReferenceFieldKey(workspaceId, targetId, edges.field)})
  ctx.depend({kind: 'plugin', channel: BACKLINK_PRESENTATION_CHANNEL,
    key: backlinkPresentationTargetKey(workspaceId, targetId)})
  const {answer, valueParents} = await batcherFor(ctx.db).request(
    workspaceId, targetId, projection, edgePredicate(ctx.repo, edges),
  )
  const keys = valueParents === 'many'
    ? [backlinkPresentationAnyFieldKey(workspaceId)]
    : valueParents.map(parentId => backlinkPresentationFieldKey(workspaceId, parentId))
  // A definition can hide a value only under one of these parents.
  if (keys.length > 0) keys.push(workspaceId)
  for (const key of keys) ctx.depend({kind: 'plugin', channel: BACKLINK_PRESENTATION_CHANNEL, key})
  return answer
}

/** Sources of `targetId` over `edges` (default: mentions), newest first, self
 *  references excluded. */
export const backlinkSourceIds = async (
  ctx: QueryCtx,
  workspaceId: string,
  targetId: string,
  edges: BacklinkEdges = 'mentions',
): Promise<string[]> => [...await resolveSources(ctx, workspaceId, targetId, 'ids', edges)]

/** How many `backlinkSourceIds` would return, without marshalling them. */
export const backlinkSourceCount = (
  ctx: QueryCtx,
  workspaceId: string,
  targetId: string,
  edges: BacklinkEdges = 'mentions',
): Promise<number> => resolveSources(ctx, workspaceId, targetId, 'count', edges)

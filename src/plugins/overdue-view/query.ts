import { chunk } from 'lodash-es'
import { z } from 'zod'
import { backlinksFilterSchema, defineQuery, type Query, type Schema } from '@/data/api'
import type {} from '@/data/internals/kernelQueries'
import { normalizeBacklinksFilter, type BacklinksFilter } from '@/plugins/backlinks/query.js'
import { DATED_ITEM_KINDS, type DatedItemKind } from '@/plugins/daily-notes/datedItems.js'
import { datedItemKinds } from '@/plugins/daily-notes/datedItemsQuery.js'
import type { GroupedBacklinksConfig } from '@/plugins/grouped-backlinks/config.js'
import {
  groupBacklinkSources,
  groupedBacklinksConfigSchema,
  type GroupedBacklinksResult,
} from '@/plugins/grouped-backlinks/query.js'

export const OVERDUE_ITEMS_QUERY = 'overdueView.items'

export interface OverdueItemsArgs {
  workspaceId: string
  /** The daily notes looked at. */
  dayIds: string[]
  kinds: DatedItemKind[]
  /** `eventTypesFacet`'s and `ownBacklogTypesFacet`'s types: arguments for the
   *  reason `DatedItemsArgs` gives. */
  eventTypes: string[]
  ownBacklogTypes: string[]
  /** The daily notes' own backlinks filter. */
  filter?: BacklinksFilter
  groupingConfig?: Partial<GroupedBacklinksConfig>
}

export interface OverdueItemsResult extends GroupedBacklinksResult {
  /** Items of each kind, shown or not. */
  counts: Record<DatedItemKind, number>
}

/** One `anyOf` arm a day, and SQLite caps an expression's depth at 1000. */
const MAX_DAYS_PER_STATEMENT = 500

const resultSchema: Schema<OverdueItemsResult> = {parse: input => input as OverdueItemsResult}

/** The backlinks of many daily notes at once, narrowed to `kinds` and grouped
 *  as one list. */
export const overdueItemsQuery: Query<OverdueItemsArgs, OverdueItemsResult> =
  defineQuery<OverdueItemsArgs, OverdueItemsResult>({
    name: OVERDUE_ITEMS_QUERY,
    argsSchema: z.object({
      workspaceId: z.string(),
      dayIds: z.array(z.string()),
      kinds: z.array(z.enum(DATED_ITEM_KINDS)),
      eventTypes: z.array(z.string()),
      ownBacklogTypes: z.array(z.string()),
      filter: backlinksFilterSchema.optional(),
      groupingConfig: groupedBacklinksConfigSchema,
    }),
    resultSchema,
    resolve: async ({workspaceId, dayIds, kinds, eventTypes, ownBacklogTypes, filter, groupingConfig}, ctx) => {
      const counts: Record<DatedItemKind, number> = {card: 0, date: 0, reminder: 0, mention: 0}
      if (!workspaceId || dayIds.length === 0) {
        return {groups: [], total: 0, unfilteredSourceIds: [], sourceParents: [], counts}
      }
      const {include, exclude} = normalizeBacklinksFilter(filter)
      const [kindById, ...matching] = await Promise.all([
        datedItemKinds(ctx, {workspaceId, targetIds: dayIds, eventTypes}),
        ...chunk(dayIds, MAX_DAYS_PER_STATEMENT).map(ids => ctx.run('core.typedBlockIds', {
          workspaceId,
          anyOf: ids.map(id => ({referencedBy: {id}})),
          match: include,
          exclude: [...exclude, ...ownBacklogTypes.map(type => ({types: [type]}))],
        })),
      ])
      const kept = new Set(matching.flat())
      const items = [...kindById].filter(([id]) => kept.has(id))
      for (const [, kind] of items) counts[kind] += 1
      const itemIds = items.map(([id]) => id)
      const sourceIds = items.flatMap(([id, kind]) => kinds.includes(kind) ? [id] : [])
      return {
        ...await groupBacklinkSources(ctx, {workspaceId, targetIds: dayIds, sourceIds, groupingConfig}),
        total: sourceIds.length,
        unfilteredSourceIds: itemIds,
        counts,
      }
    },
  })

declare module '@/data/api' {
  interface QueryRegistry {
    [OVERDUE_ITEMS_QUERY]: typeof overdueItemsQuery
  }
}

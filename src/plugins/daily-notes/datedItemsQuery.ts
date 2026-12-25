import { z } from 'zod'
import { defineQuery, type BlockData, type Handle, type QueryCtx, type Schema } from '@/data/api'
import type {} from '@/data/internals/kernelQueries'
import type { BlockRow } from '@/data/blockSchema'
import { hasBlockType } from '@/data/properties'
import { pluginPrefsBlockUnder, preferencesRootId, readPluginPref } from '@/data/stateBlocks'
import { safeDecodeRowProperty } from '@/data/rowProperty'
import { attributionCreatorsProp, contributorKindForDisplay } from '@/plugins/contributors/schema.js'
import type { FacetRuntime } from '@/facets/facet.js'
import type { GroupHeaderActionScope } from '@/plugins/grouped-backlinks/facet.js'
import { backlinkSourceIds } from '@/plugins/backlinks/sourceBatch.js'
import { pickBlockDateAdapter } from './blockDateAdapter.ts'
import { todayIso } from './dailyNotes.ts'
import {
  classifyDatedItem,
  eventTypesFacet,
  isSchedulable,
  kindDependsOnNotes,
  tagSet,
  type DatedItemKind,
  type DatedItemTags,
} from './datedItems.ts'
import { dailyNotesPrefsType, dateLineTagsProp, recordTagsProp } from './prefs.ts'
import { DAILY_NOTE_TYPE } from './schema.ts'

export const SCHEDULABLE_BACKLINKS_QUERY = 'dailyNotes.schedulableBacklinks'

const readTags = async (ctx: QueryCtx, workspaceId: string): Promise<DatedItemTags> => {
  const root = preferencesRootId(ctx.repo, workspaceId)
  ctx.depend({kind: 'row', id: pluginPrefsBlockUnder(ctx.repo, root, dailyNotesPrefsType).id})
  const [record, dateLine] = await Promise.all([
    readPluginPref(ctx.repo, root, dailyNotesPrefsType, recordTagsProp),
    readPluginPref(ctx.repo, root, dailyNotesPrefsType, dateLineTagsProp),
  ])
  return {record: tagSet(record), dateLine: tagSet(dateLine)}
}

/** Depends on every id asked for, found or not: a kind is read off the row, and
 *  sync can deliver a block before its parent. */
const readRows = async (ctx: QueryCtx, ids: readonly string[]): Promise<ReadonlyMap<string, BlockData>> => {
  for (const id of ids) ctx.depend({kind: 'row', id})
  const rows = await ctx.db.getAll<BlockRow>(
    'SELECT b.* FROM json_each(?) ids CROSS JOIN blocks b ON b.id = ids.value', [JSON.stringify(ids)])
  return new Map(ctx.hydrateBlocks(rows as unknown as Record<string, unknown>[], {declareRowDeps: false}).map(row => [row.id, row]))
}

/** Pinned to the source's own links: without statistics the planner reads every
 *  link of the workspace once per source. */
export const SELECT_LINKS_SQL = `
  SELECT DISTINCT r.source_id AS id, r.source_field AS field
    FROM json_each(?) s
    CROSS JOIN block_references r INDEXED BY sqlite_autoindex_block_references_1 ON r.source_id = s.value
   WHERE r.workspace_id = ?
     AND (? OR r.target_id IN (SELECT value FROM json_each(?)))
`

/** How each source links the target days: the properties it does so through,
 *  and `''` for its text. Seen from a page that is not a day, any target
 *  counts: a card is due whenever it is due. */
const readLinks = async (
  ctx: QueryCtx, workspaceId: string, targetIds: readonly string[], sourceIds: readonly string[],
): Promise<ReadonlyMap<string, readonly string[]>> => {
  // Off the rows, not `block_types`: a target's type can change with no link changing.
  const targets = await readRows(ctx, targetIds)
  const seenFromDay = [...targets.values()].some(row => !row.deleted && hasBlockType(row, DAILY_NOTE_TYPE))
  const rows = await ctx.db.getAll<{id: string; field: string}>(SELECT_LINKS_SQL,
    [JSON.stringify(sourceIds), workspaceId, seenFromDay ? 0 : 1, JSON.stringify(targetIds)])
  const links = new Map<string, string[]>()
  for (const {id, field} of rows) links.set(id, [...links.get(id) ?? [], field])
  return links
}

const hasNotes = async (ctx: QueryCtx, id: string): Promise<boolean> =>
  (await ctx.run('core.children', {id, propertyChildren: 'none'})).some(child => child.content.trim() !== '')

export interface DatedItemsArgs {
  workspaceId: string
  targetIds: string[]
  /** `eventTypesFacet`'s types. An argument, so that an extension that loads
   *  after a list is on screen asks a new question instead of leaving the old
   *  answer up. */
  eventTypes: string[]
}

/** What each backlink of `targetIds` is, newest first. Runs inside a query, whose
 *  handle takes the dependencies. */
export const datedItemKinds = async (
  ctx: QueryCtx, {workspaceId, targetIds, eventTypes}: DatedItemsArgs,
): Promise<ReadonlyMap<string, DatedItemKind>> => {
  // Asked for in one tick, the per-target reads run as a single statement.
  const perTarget = await Promise.all(targetIds.map(id => backlinkSourceIds(ctx, workspaceId, id)))
  const sourceIds = [...new Set(perTarget.flat())]
  if (sourceIds.length === 0) return new Map()

  const [tags, rows, links] = await Promise.all([
    readTags(ctx, workspaceId),
    readRows(ctx, sourceIds),
    readLinks(ctx, workspaceId, targetIds, sourceIds),
  ])
  const creatorsOf = (row: BlockData) => safeDecodeRowProperty(row, attributionCreatorsProp)
  const [parents, creators] = await Promise.all([
    readRows(ctx, [...new Set([...rows.values()].flatMap(row => row.parentId ?? []))]),
    readRows(ctx, [...new Set([...rows.values()].flatMap(creatorsOf))]),
  ])
  const isAgent = (id: string) => {
    const profile = creators.get(id)
    return profile !== undefined && contributorKindForDisplay(profile) === 'agent'
  }
  const runtime = ctx.repo.facetRuntime

  const kinds = new Map<string, DatedItemKind>()
  const newestFirst = [...rows].sort(([a, x], [b, y]) => y.createdAt - x.createdAt || (a < b ? -1 : 1))
  for (const [id, row] of newestFirst) {
    const parent = row.parentId ? parents.get(row.parentId) : undefined
    const linkedThrough = links.get(id) ?? []
    // The adapter a bulk gesture would write through, so a kind never promises
    // a move that would land somewhere else.
    const dueProperty = runtime && pickBlockDateAdapter(runtime, ctx.repo.block(id))?.dueProperty
    const text = {content: row.content, parentContent: parent?.content ?? null}
    kinds.set(id, classifyDatedItem({
      ...text,
      isDue: dueProperty !== undefined && dueProperty !== null && linkedThrough.includes(dueProperty),
      isTextDate: !dueProperty && linkedThrough.includes(''),
      isPropertyLinked: linkedThrough.some(field => field !== ''),
      isEvent: eventTypes.some(type => hasBlockType(row, type)),
      isPropertyValue: parent?.isFieldForm === true,
      createdDay: row.createdAt > 0 ? todayIso(new Date(row.createdAt)) : null,
      byAgent: creatorsOf(row).some(isAgent),
      hasNotes: kindDependsOnNotes(text, tags) && await hasNotes(ctx, id),
    }, tags))
  }
  return kinds
}

const argsSchema = z.object({
  workspaceId: z.string(),
  targetIds: z.array(z.string()),
  eventTypes: z.array(z.string()),
})
const idsSchema: Schema<string[]> = {parse: input => input as string[]}

/** The backlinks of `targetIds` whose date a bulk gesture may move: cards and
 *  date lines, never records, events or a date inside a sentence. */
export const schedulableBacklinksQuery = defineQuery<DatedItemsArgs, string[]>({
  name: SCHEDULABLE_BACKLINKS_QUERY,
  argsSchema,
  resultSchema: idsSchema,
  resolve: async (args, ctx) =>
    [...await datedItemKinds(ctx, args)]
      .flatMap(([id, kind]) => isSchedulable(kind) ? [id] : []),
})

export const schedulableBacklinks = (
  {repo, workspaceId, targetIds}: GroupHeaderActionScope, runtime: FacetRuntime,
): Handle<string[]> => repo.query[SCHEDULABLE_BACKLINKS_QUERY]({
  workspaceId, targetIds: [...targetIds], eventTypes: [...runtime.read(eventTypesFacet)],
})

declare module '@/data/api' {
  interface QueryRegistry {
    [SCHEDULABLE_BACKLINKS_QUERY]: typeof schedulableBacklinksQuery
  }
}

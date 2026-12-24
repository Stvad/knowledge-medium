import { z } from 'zod'
import { defineQuery, type BlockData, type Handle, type QueryCtx, type Schema } from '@/data/api'
import type {} from '@/data/internals/kernelQueries'
import type { BlockRow } from '@/data/blockSchema'
import { hasBlockType } from '@/data/properties'
import type { Repo } from '@/data/repo'
import { pluginPrefsBlockUnder, preferencesRootId, readPluginPref } from '@/data/stateBlocks'
import { backlinkSourceIds } from '@/plugins/backlinks/sourceBatch.js'
import { blockDateAdapterFacet } from './blockDateAdapter.ts'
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

/** Declares a row dependency on each: a kind is read off the row. */
const readRows = async (ctx: QueryCtx, ids: readonly string[]): Promise<ReadonlyMap<string, BlockData>> => {
  const rows = await ctx.db.getAll<BlockRow>(
    'SELECT b.* FROM json_each(?) ids CROSS JOIN blocks b ON b.id = ids.value', [JSON.stringify(ids)])
  return new Map(ctx.hydrateBlocks(rows as unknown as Record<string, unknown>[]).map(row => [row.id, row]))
}

/** The sources a `dueProperty` ties to one of the target days. Seen from a
 *  page that is not a day, any day counts: the card is due whenever it is due. */
const readDueSources = async (
  ctx: QueryCtx, workspaceId: string, targetIds: readonly string[], sourceIds: readonly string[],
): Promise<ReadonlySet<string>> => {
  const dueProperties = ctx.repo.facetRuntime?.read(blockDateAdapterFacet)
    .flatMap(adapter => adapter.dueProperty ?? []) ?? []
  if (dueProperties.length === 0) return new Set()
  const rows = await ctx.db.getAll<{id: string}>(`
    WITH targets(id) AS (SELECT value FROM json_each(?))
    SELECT DISTINCT r.source_id AS id
      FROM json_each(?) s
      CROSS JOIN block_references r ON r.source_id = s.value
     WHERE r.workspace_id = ?
       AND r.source_field IN (SELECT value FROM json_each(?))
       AND (r.target_id IN (SELECT id FROM targets) OR NOT EXISTS (
         SELECT 1 FROM block_types day WHERE day.type = ? AND day.block_id IN (SELECT id FROM targets)))
  `, [JSON.stringify(targetIds), JSON.stringify(sourceIds), workspaceId, JSON.stringify(dueProperties), DAILY_NOTE_TYPE])
  return new Set(rows.map(row => row.id))
}

const hasNotes = async (ctx: QueryCtx, id: string): Promise<boolean> =>
  (await ctx.run('core.children', {id, propertyChildren: 'none'})).some(child => child.content.trim() !== '')

/** The kind of every backlink of `targetIds`, newest first per target. */
const datedItemKinds = async (
  ctx: QueryCtx, workspaceId: string, targetIds: readonly string[],
): Promise<ReadonlyMap<string, DatedItemKind>> => {
  // Asked for in one tick, the per-target reads run as a single statement.
  const perTarget = await Promise.all(targetIds.map(id => backlinkSourceIds(ctx, workspaceId, id)))
  const sourceIds = [...new Set(perTarget.flat())]
  if (sourceIds.length === 0) return new Map()

  const [tags, rows, due] = await Promise.all([
    readTags(ctx, workspaceId),
    readRows(ctx, sourceIds),
    readDueSources(ctx, workspaceId, targetIds, sourceIds),
  ])
  const parents = await readRows(ctx, [...new Set([...rows.values()].flatMap(row => row.parentId ?? []))])
  const eventTypes = ctx.repo.facetRuntime?.read(eventTypesFacet) ?? []

  const kinds = new Map<string, DatedItemKind>()
  for (const [id, row] of rows) {
    const parent = row.parentId ? parents.get(row.parentId) : undefined
    const text = {content: row.content, parentContent: parent?.content ?? null}
    kinds.set(id, classifyDatedItem({
      ...text,
      isDue: due.has(id),
      isEvent: eventTypes.some(type => hasBlockType(row, type)),
      isPropertyValue: parent?.isFieldForm === true,
      createdDay: row.createdAt > 0 ? todayIso(new Date(row.createdAt)) : null,
      hasNotes: kindDependsOnNotes(text, tags) && await hasNotes(ctx, id),
    }, tags))
  }
  return kinds
}

const argsSchema = z.object({workspaceId: z.string(), targetIds: z.array(z.string())})
const idsSchema: Schema<string[]> = {parse: input => input as string[]}

/** The backlinks of `targetIds` whose date a bulk gesture may move: cards and
 *  date lines, never records, events or a date inside a sentence. */
export const schedulableBacklinksQuery = defineQuery<{workspaceId: string; targetIds: string[]}, string[]>({
  name: SCHEDULABLE_BACKLINKS_QUERY,
  argsSchema,
  resultSchema: idsSchema,
  resolve: async ({workspaceId, targetIds}, ctx) =>
    [...await datedItemKinds(ctx, workspaceId, targetIds)]
      .flatMap(([id, kind]) => isSchedulable(kind) ? [id] : []),
})

export const schedulableBacklinks = (
  repo: Repo, workspaceId: string, targetIds: readonly string[],
): Handle<string[]> => repo.query[SCHEDULABLE_BACKLINKS_QUERY]({workspaceId, targetIds: [...targetIds]})

declare module '@/data/api' {
  interface QueryRegistry {
    [SCHEDULABLE_BACKLINKS_QUERY]: typeof schedulableBacklinksQuery
  }
}

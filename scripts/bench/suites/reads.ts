/**
 * The queries behind opening a page and searching, each from cold handles over
 * a warm block cache, on two graphs, the second five times the size of the first (`@x1`, `@x5`). A
 * case whose `answer` is the same on both should cost the same on both.
 *
 * `@unanalyzed` is the first graph without planner statistics: what a device
 * runs on between its first sync, or an index new to it, and its next ANALYZE.
 */

import type {Repo} from '@/data/repo.js'
import type {TestDb} from '@/data/test/createTestDb.js'
import {propertyDefinitionBlockId} from '@/data/definitionSeeds.js'
import {DEFAULT_PROPERTY_DISPLAY_MODE} from '@/data/propertyDisplayMode.js'
import {searchAliasLabels, searchBlocksAcrossSources, searchLinkTargets} from '@/utils/linkTargetAutocomplete.js'
import {COMMENT_LINKS_FOR_BLOCK_QUERY} from '@/plugins/annotations/queries.js'
import {THREADS_FOR_BLOCK_QUERY} from '@/plugins/annotations/summaries.js'
import {BACKLINKS_COUNT_FOR_BLOCK_QUERY} from '@/plugins/backlinks/inline-counts/countQuery.js'
import {BACKLINKS_FOR_BLOCK_QUERY} from '@/plugins/backlinks/query.js'
import {getOrCreateDailyNote} from '@/plugins/daily-notes/dailyNotes.js'
import {FIND_REPLACE_SEARCH_CONTENT_QUERY} from '@/plugins/find-replace/dataExtension.js'
import {CONTRIBUTOR_PROFILES_BY_IDS_QUERY} from '@/plugins/contributors/queries.js'
import {staticDataExtensions} from '@/extensions/staticDataExtensions.js'
import {resolveFacetRuntimeSync} from '@/facets/facet.js'
import {blockDateAdapterFacet} from '@/plugins/daily-notes/blockDateAdapter.js'
import {eventTypesFacet} from '@/plugins/daily-notes/datedItems.js'
import {INITIAL_GROUPED_BACKLINKS_CONFIG} from '@/plugins/grouped-backlinks/config.js'
import {countLiveBlocks} from '@/plugins/interaction-metrics/record.js'
import {ownBacklogTypesFacet} from '@/plugins/overdue-view/facet.js'
import {OVERDUE_ITEMS_QUERY} from '@/plugins/overdue-view/query.js'
import {buildDueCardsQuery} from '@/plugins/srs-review/dueQuery.js'
import {srsBlockDateAdapter} from '@/plugins/srs-rescheduling/srsBlockDateAdapter.js'
import {GROUPED_BACKLINKS_FOR_BLOCK_QUERY} from '@/plugins/grouped-backlinks/query.js'
import {rowQuery} from '@/plugins/tables/model.js'
import {statusProp, TODO_TYPE} from '@/plugins/todo/schema.js'
import type {Bench, Suite} from '../core/suite.js'
import {withRepo, type GraphManifest} from '../fixture/graph.js'
import {WorkProbe} from './reads/workProbe.js'

const SCALE = 5
const MAX_BLOCKS = 100_000
/** What the surfaces ask for: `RECENTS_ROW_PAGE`, Quick Find's `SEARCH_LIMIT`
 *  and the `((` picker's limit are not exported. */
const RECENTS_PAGE = 200
const QUICK_FIND_LIMIT = 25
const BLOCK_PICKER_LIMIT = 12
/** How far back a new overdue view looks. */
const OVERDUE_DAYS = 60

interface Target {
  repo: Repo
  graph: GraphManifest
  todos: string[]
  /** Every row of text the typical page shows, itself first. */
  rows: string[]
}

interface ReadCase {
  id: string
  what: string
  /** 15 when left out; fewer for a slower case. */
  reps?: 5 | 1
  /** Also measured without planner statistics. */
  unanalyzed?: boolean
  /** Resolves to how much was found: blocks, rows, groups. */
  run: (target: Target) => Promise<number>
  /** The answer, where the graph's shape fixes it. Otherwise it must be more
   *  than zero, so a case cannot measure a query that finds nothing. */
  expect?: number
}

const size = async (rows: Promise<{length: number}>): Promise<number> => (await rows).length

/** The handles one rendered outline row mounts, for a page's visible tree,
 *  level by level as rows mount under their parents. */
const mountTree = async ({repo, graph: {workspaceId}}: Target, root: string): Promise<number> => {
  let level = [root]
  let rows = 0
  while (level.length > 0) {
    rows += level.length
    const children = await Promise.all(level.map(async id => {
      const [ids] = await Promise.all([
        repo.query.childIds({id, hydrate: true, propertyChildren: DEFAULT_PROPERTY_DISPLAY_MODE}).load(),
        repo.query[BACKLINKS_COUNT_FOR_BLOCK_QUERY]({workspaceId, id}).load(),
        repo.query[THREADS_FOR_BLOCK_QUERY]({workspaceId, id}).load(),
        repo.query[COMMENT_LINKS_FOR_BLOCK_QUERY]({workspaceId, id}).load(),
      ])
      return ids
    }))
    level = children.flat()
  }
  return rows
}

const backlinks = ({repo, graph}: Target, id: string) =>
  size(repo.query[BACKLINKS_FOR_BLOCK_QUERY]({workspaceId: graph.workspaceId, id}).load())

/** Sources filed under a group of their own, once for each such group: zero
 *  when grouping does nothing. */
const grouped = async ({repo, graph}: Target, id: string) => {
  const {groups} = await repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY](
    {workspaceId: graph.workspaceId, id, groupingConfig: INITIAL_GROUPED_BACKLINKS_CONFIG}).load()
  return sum(groups.filter(group => !group.fallback).map(group => group.sourceIds.length))
}

const sum = (numbers: number[]): number => numbers.reduce((total, n) => total + n, 0)

/** What one surface of `rows` asks when they are rendered together, and how
 *  much it finds. */
const badges = async ({repo, graph: {workspaceId}}: Target, rows: string[]) =>
  sum(await Promise.all(rows.map(id => repo.query[BACKLINKS_COUNT_FOR_BLOCK_QUERY]({workspaceId, id}).load())))
const threads = async ({repo, graph: {workspaceId}}: Target, rows: string[]) =>
  (await Promise.all(rows.map(id => repo.query[THREADS_FOR_BLOCK_QUERY]({workspaceId, id}).load()))).flat().length
const commentLinks = async ({repo, graph: {workspaceId}}: Target, rows: string[]) =>
  (await Promise.all(rows.map(id => repo.query[COMMENT_LINKS_FOR_BLOCK_QUERY]({workspaceId, id}).load()))).flat().length

const today = ({days}: GraphManifest): Date => new Date(`${days[days.length - 1][0]}T12:00:00`)

const dueCount = ({repo, graph}: Target, tagBlockId?: string): Promise<number> =>
  repo.query.typedBlockCount(buildDueCardsQuery({workspaceId: graph.workspaceId, tagBlockId, now: today(graph)})).load()

const overdue = async ({repo, graph}: Target) => (await repo.query[OVERDUE_ITEMS_QUERY]({
  workspaceId: graph.workspaceId,
  dayIds: graph.days.slice(-1 - OVERDUE_DAYS, -1).map(([, id]) => id),
  kinds: ['card', 'date', 'reminder'],
  eventTypes: [...repo.facetRuntime!.read(eventTypesFacet)],
  ownBacklogTypes: [...repo.facetRuntime!.read(ownBacklogTypesFacet)],
  groupingConfig: INITIAL_GROUPED_BACKLINKS_CONFIG,
}).load()).total

const quickFind = async ({repo, graph}: Target, query: string) => {
  const found = await searchLinkTargets(repo, {workspaceId: graph.workspaceId, query, limit: QUICK_FIND_LIMIT})
  return found.aliases.length + found.blocks.length
}

const wikilink = ({repo, graph}: Target, query: string) =>
  size(searchAliasLabels(repo, {workspaceId: graph.workspaceId, query}))

const openTodos = ({repo, graph}: Target) => size(repo.query.typedBlockIds(
  rowQuery(graph.page, graph.workspaceId, {types: [TODO_TYPE], match: [{where: {[statusProp.name]: 'open'}}]})).load())

const CASES: ReadCase[] = [
  {id: 'page/rows', what: 'The handles every row of an ordinary page mounts', run: t => mountTree(t, t.graph.page)},
  {id: 'page/children', what: 'Children of an ordinary page, as the outline lists them',
    run: ({repo, graph}) => size(repo.query.childIds({id: graph.page, hydrate: true, propertyChildren: DEFAULT_PROPERTY_DISPLAY_MODE}).load())},
  {id: 'page/children-long', what: 'Children of the long page',
    run: ({repo, graph}) => size(repo.query.childIds({id: graph.longPage, hydrate: true, propertyChildren: DEFAULT_PROPERTY_DISPLAY_MODE}).load())},
  {id: 'page/subtree', what: 'Subtree of an ordinary page without property rows',
    run: ({repo, graph}) => size(repo.query.subtree({id: graph.page, propertyChildren: 'none'}).load())},
  {id: 'page/subtree-long', what: 'Subtree of the long page without property rows', reps: 5,
    run: ({repo, graph}) => size(repo.query.subtree({id: graph.longPage, propertyChildren: 'none'}).load())},
  {id: 'page/breadcrumbs', what: 'Ancestor chains of 50 blocks at once',
    run: async ({repo, todos}) => (await Promise.all(todos.slice(0, 50).map(id => repo.query.ancestors({id}).load())))
      .filter(walk => walk.ancestors.length > 0).length,
    expect: 50},
  {id: 'page/daily-note', what: 'Open an existing daily note and its grouped backlinks', unanalyzed: true,
    run: async target => {
      const {repo, graph} = target
      const note = await getOrCreateDailyNote(repo, graph.workspaceId, graph.days[graph.days.length - 1][0])
      return grouped(target, note.id)
    }},
  {id: 'page/contributors', what: 'The profile a row of an agent names',
    run: ({repo, graph}) => size(repo.query[CONTRIBUTOR_PROFILES_BY_IDS_QUERY]({workspaceId: graph.workspaceId, ids: [graph.agent]}).load()),
    expect: 1},

  {id: 'wave/badges', what: 'Backlink counts of every row of the typical page', unanalyzed: true, run: t => badges(t, t.rows)},
  {id: 'wave/threads', what: 'Comment threads on every row of the typical page', unanalyzed: true, run: t => threads(t, t.rows), expect: 3},
  {id: 'wave/comment-links', what: 'Comments that link any row of the typical page', unanalyzed: true,
    run: t => commentLinks(t, t.rows), expect: 1},
  {id: 'hub-row/badge', what: 'Backlink count of the most referenced page', run: t => badges(t, [t.graph.hubLarge])},
  {id: 'hub-row/threads', what: 'Comment threads on the most referenced page, which has none',
    run: t => threads(t, [t.graph.hubLarge]), expect: 0},
  {id: 'hub-row/comment-links', what: 'Comments that link the most referenced page, of which there are none',
    run: t => commentLinks(t, [t.graph.hubLarge]), expect: 0},

  {id: 'lists/recents', what: 'First page of Recents, with ancestor chains', reps: 5,
    run: ({repo, graph}) => size(repo.query.recentActivity({workspaceId: graph.workspaceId, limit: RECENTS_PAGE}).load()),
    expect: RECENTS_PAGE},
  {id: 'lists/open-todos', what: 'Rows of a table over the open todos', unanalyzed: true, run: openTodos},
  {id: 'lists/table-cells', what: 'The status cell of 50 table rows', unanalyzed: true,
    run: async ({repo, graph, todos}) => {
      const fieldId = propertyDefinitionBlockId(graph.workspaceId, statusProp.seedKey)
      const cells = await Promise.all(todos.slice(0, 50).map(ownerId => repo.query.propertyRows({ownerId, fieldId}).load()))
      return cells.filter(cell => cell.fields.some(field => field.values.length > 0)).length
    },
    expect: 50},

  {id: 'lists/deck-count', what: 'Cards due in a deck, by the tag of the card or of a block above it', unanalyzed: true,
    run: t => dueCount(t, t.graph.areas[0])},
  {id: 'lists/due-count', what: 'Cards due in all decks', run: t => dueCount(t)},
  {id: 'lists/overdue', what: 'The overdue view over 60 days', reps: 5, run: overdue},
  {id: 'lists/live-blocks', what: 'The count of all blocks that a performance sample records', reps: 5,
    run: ({repo, graph}) => countLiveBlocks(repo, graph.workspaceId)},

  {id: 'backlinks/small', what: 'Backlinks of an ordinary page', run: t => backlinks(t, t.graph.page)},
  {id: 'backlinks/hub', what: 'Backlinks of the most referenced page', reps: 5, run: t => backlinks(t, t.graph.hubLarge)},
  {id: 'backlinks/grouped-small', what: 'Grouped backlinks of a page a few dozen blocks link', unanalyzed: true,
    run: t => grouped(t, t.graph.typicalPage)},
  {id: 'backlinks/grouped-hub', what: 'Grouped backlinks of the most referenced page', reps: 1,
    run: t => grouped(t, t.graph.hubLarge)},

  {id: 'search/two-letters', what: 'Quick Find for "to", below the content search minimum', run: t => quickFind(t, 'to')},
  {id: 'search/common', what: 'Quick Find for a word one block in eight holds', reps: 5, run: t => quickFind(t, 'draft')},
  {id: 'search/rare', what: 'Quick Find for the title of one page', run: t => quickFind(t, 'Long page')},
  {id: 'search/none', what: 'Quick Find for text no block holds',
    run: t => quickFind(t, 'zqxjkv'), expect: 0},
  {id: 'search/find-replace', what: 'Find and replace for the title of one page', reps: 5,
    run: async ({repo, graph}) => (await repo.query[FIND_REPLACE_SEARCH_CONTENT_QUERY](
      {workspaceId: graph.workspaceId, query: 'Long page'}).load()).matches.length},

  {id: 'complete/wikilink-common', what: 'Page completion after "[[top", which most page names match: an unusual worst case',
    run: t => wikilink(t, 'top')},
  {id: 'complete/wikilink-some', what: 'Page completion after "[[area", which under a tenth of page names match',
    run: t => wikilink(t, 'area')},
  {id: 'complete/wikilink-rare', what: 'Page completion after "[[hub"', run: t => wikilink(t, 'hub')},
  {id: 'complete/block', what: 'Block completion after "((draft"', reps: 5,
    run: ({repo, graph}) => size(searchBlocksAcrossSources(repo,
      {workspaceId: graph.workspaceId, query: 'draft', limit: BLOCK_PICKER_LIMIT})),
    expect: BLOCK_PICKER_LIMIT},
  {id: 'complete/block-empty', what: 'Block completion right after "(("',
    run: ({repo, graph}) => size(repo.query.recentUserBlocks({workspaceId: graph.workspaceId, limit: BLOCK_PICKER_LIMIT}).load()),
    expect: BLOCK_PICKER_LIMIT},
]

/** The app's own, and what its interface adds that a query reads: how the
 *  overdue view knows a card. */
const EXTENSIONS = [...staticDataExtensions, blockDateAdapterFacet.of(srsBlockDateAdapter, {source: 'bench'})]

const reads: Suite = async bench => {
  const {blocks, wanted} = bench
  const arms: Arm[] = [
    {suffix: '@x1', blocks, analyzed: true},
    ...(blocks * SCALE <= MAX_BLOCKS ? [{suffix: `@x${SCALE}`, blocks: blocks * SCALE, analyzed: true}] : []),
    {suffix: '@unanalyzed', blocks, analyzed: false},
  ]
  if (arms.length < 3) console.error(`No @x${SCALE} cases: their graph would pass ${MAX_BLOCKS} blocks`)
  for (const arm of arms) {
    const cases = CASES.filter(c => (arm.analyzed || c.unanalyzed) && wanted(`${c.id}${arm.suffix}`))
    if (cases.length > 0) await runCases(bench, cases, arm)
  }
}

interface Arm {
  suffix: string
  blocks: number
  analyzed: boolean
}

/** The schema change is what makes the open connections drop the statistics
 *  they hold. */
const dropStatistics = async (db: TestDb['db']): Promise<void> => {
  await db.execute('DELETE FROM sqlite_stat1')
  await db.execute('DROP TABLE IF EXISTS sqlite_stat4')
  await db.execute('CREATE TABLE km_bench_bump(x)')
  await db.execute('DROP TABLE km_bench_bump')
}

const runCases = ({run: measured}: Bench, cases: readonly ReadCase[], {suffix, blocks, analyzed}: Arm): Promise<void> =>
  withRepo({blocks}, async ({db, dir, manifest, repo, sql}) => {
    if (!analyzed) await dropStatistics(db)
    repo.setFacetRuntime(resolveFacetRuntimeSync(EXTENSIONS))
    await repo.whenPropertyDefinitionsReady(manifest.workspaceId)
    const work = new WorkProbe(dir, sql)
    try {
      const target: Target = {repo, graph: manifest, todos: await openTodoIds(db), rows: await rowsUnder(repo, manifest.typicalPage)}
      for (const {id, what, reps = 15, run, expect} of cases) {
        let answer = 0
        await measured({
          id: `${id}${suffix}`,
          what,
          reps,
          warmup: Math.floor(reps / 5),
          probes: [work, {start: () => { answer = 0 }, stop: () => ({answer})}],
          prepare: () => repo.handleStore.clear(),
          run: async () => { answer = await run(target) },
          // An expected answer of nothing is also what a query that never ran gives.
          landed: () => sql.statements().some(({lane}) => lane === 'read')
            && (expect === undefined ? answer > 0 : answer === expect),
        })
      }
    } finally {
      work.close()
    }
  })

const rowsUnder = async (repo: Repo, root: string): Promise<string[]> => {
  const rows = [root]
  for (const id of rows) rows.push(...await repo.query.childIds({id, propertyChildren: DEFAULT_PROPERTY_DISPLAY_MODE}).load())
  return rows
}

const openTodoIds = async (db: TestDb['db']): Promise<string[]> =>
  (await db.getAll<{id: string}>(`SELECT block_id AS id FROM block_types WHERE type = ? ORDER BY block_id LIMIT 300`, [TODO_TYPE]))
    .map(row => row.id)

export default reads

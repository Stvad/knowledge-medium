/**
 * The queries behind opening a page and searching, each from cold handles on
 * two graphs, the second five times the size of the first (`@x1`, `@x5`). A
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
import {GROUPED_BACKLINKS_FOR_BLOCK_QUERY} from '@/plugins/grouped-backlinks/query.js'
import {rowQuery} from '@/plugins/tables/model.js'
import {statusProp, TODO_TYPE} from '@/plugins/todo/schema.js'
import {measure} from '../core/measure.js'
import type {CaseResult} from '../core/report.js'
import {SqlProbe} from '../core/sqlProbe.js'
import type {Suite, SuiteOptions} from '../core/suite.js'
import {openGraph, openRepo, releaseRepo, settleRepo, type GraphManifest} from '../fixture/graph.js'
import {WorkProbe} from './reads/workProbe.js'

const SCALE = 5
const MAX_BLOCKS = 100_000
/** What the surfaces ask for: `RECENTS_ROW_PAGE`, Quick Find's `SEARCH_LIMIT`
 *  and the `((` picker's limit are not exported. */
const RECENTS_PAGE = 200
const QUICK_FIND_LIMIT = 25
const BLOCK_PICKER_LIMIT = 12

interface Target {
  repo: Repo
  graph: GraphManifest
  todos: string[]
}

interface ReadCase {
  id: string
  what: string
  /** Fewer repetitions for a case that costs tens of milliseconds. */
  heavy?: boolean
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

const grouped = async ({repo, graph}: Target, id: string) =>
  (await repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({workspaceId: graph.workspaceId, id}).load()).total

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
  {id: 'page/subtree-long', what: 'Subtree of the long page without property rows', heavy: true,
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

  {id: 'lists/recents', what: 'First page of Recents, with ancestor chains', heavy: true,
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

  {id: 'backlinks/small', what: 'Backlinks of an ordinary page', run: t => backlinks(t, t.graph.page)},
  {id: 'backlinks/hub', what: 'Backlinks of the most referenced page', heavy: true, run: t => backlinks(t, t.graph.hubLarge)},
  {id: 'backlinks/grouped-small', what: 'Grouped backlinks of an ordinary page', unanalyzed: true, run: t => grouped(t, t.graph.page)},
  {id: 'backlinks/grouped-hub', what: 'Grouped backlinks of the most referenced page', heavy: true,
    run: t => grouped(t, t.graph.hubLarge)},

  {id: 'search/two-letters', what: 'Quick Find for "to", below the content search minimum', run: t => quickFind(t, 'to')},
  {id: 'search/common', what: 'Quick Find for a word one block in eight holds', heavy: true, run: t => quickFind(t, 'draft')},
  {id: 'search/rare', what: 'Quick Find for the title of one page', run: t => quickFind(t, 'Long page')},
  {id: 'search/none', what: 'Quick Find for text no block holds',
    run: t => quickFind(t, 'zqxjkv'), expect: 0},
  {id: 'search/find-replace', what: 'Find and replace for the title of one page', heavy: true,
    run: async ({repo, graph}) => (await repo.query[FIND_REPLACE_SEARCH_CONTENT_QUERY](
      {workspaceId: graph.workspaceId, query: 'Long page'}).load()).matches.length},

  {id: 'complete/wikilink-common', what: 'Page completion after "[[top", which most page names match', run: t => wikilink(t, 'top')},
  {id: 'complete/wikilink-rare', what: 'Page completion after "[[hub"', run: t => wikilink(t, 'hub')},
  {id: 'complete/block', what: 'Block completion after "((draft"', heavy: true,
    run: ({repo, graph}) => size(searchBlocksAcrossSources(repo,
      {workspaceId: graph.workspaceId, query: 'draft', limit: BLOCK_PICKER_LIMIT})),
    expect: BLOCK_PICKER_LIMIT},
  {id: 'complete/block-empty', what: 'Block completion right after "(("',
    run: ({repo, graph}) => size(repo.query.recentUserBlocks({workspaceId: graph.workspaceId, limit: BLOCK_PICKER_LIMIT}).load()),
    expect: BLOCK_PICKER_LIMIT},
]

const reads: Suite = async ({blocks, reps, explain, only}) => {
  const arms = [
    {suffix: '@x1', blocks, analyzed: true},
    {suffix: `@x${SCALE}`, blocks: Math.min(blocks * SCALE, MAX_BLOCKS), analyzed: true},
    {suffix: '@unanalyzed', blocks, analyzed: false},
  ]
  const results: CaseResult[] = []
  for (const arm of arms) {
    const cases = CASES.filter(c => (arm.analyzed || c.unanalyzed) && only(`reads/${c.id}${arm.suffix}`))
    if (cases.length > 0) results.push(...await runCases(cases, arm, reps, explain))
  }
  return results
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

const runCases = async (
  cases: readonly ReadCase[], {suffix, blocks, analyzed}: Arm, reps: number, explain: SuiteOptions['explain'],
): Promise<CaseResult[]> => {
  const graph = await openGraph(blocks)
  if (!analyzed) await dropStatistics(graph.db)
  const [sql, work] = [new SqlProbe(), new WorkProbe(graph.dir)]
  const repo = openRepo(sql.wrap(work.wrap(graph.db)), graph.manifest.workspaceId)
  try {
    await repo.whenPropertyDefinitionsReady(graph.manifest.workspaceId)
    await settleRepo(repo)
    const target: Target = {repo, graph: graph.manifest, todos: await openTodoIds(graph.db)}
    const results: CaseResult[] = []
    for (const {id, what, heavy, run, expect} of cases) {
      let answer = 0
      const result = await measure({
        id: `reads/${id}${suffix}`,
        what,
        reps: heavy ? Math.min(reps, 5) : reps,
        warmup: heavy ? 1 : 3,
        probes: [sql, work, {start: () => { answer = 0 }, stop: () => ({answer})}],
        prepare: () => repo.handleStore.clear(),
        run: async () => { answer = await run(target) },
      })
      if (expect === undefined ? answer === 0 : answer !== expect) {
        throw new Error(`${result.id} found ${answer}, expected ${expect ?? 'some'}`)
      }
      results.push(result)
      explain(result.id, {statements: () => work.explain(sql.statements())})
    }
    return results
  } finally {
    work.close()
    await releaseRepo(repo)
    await graph.cleanup()
  }
}

const openTodoIds = async (db: TestDb['db']): Promise<string[]> =>
  (await db.getAll<{id: string}>(`SELECT block_id AS id FROM block_types WHERE type = ? ORDER BY block_id LIMIT 300`, [TODO_TYPE]))
    .map(row => row.id)

export default reads

/** What a write costs once pages are on screen: the query handles it walks,
 *  the ones it re-runs, which dependency woke each, and how many of those
 *  reruns read the same answer again.
 *
 *  The real app is mounted without a browser, so the handles are the ones an
 *  open page holds. Counts named `unchanged[query < dependency]` are reruns
 *  that found what they already had. The components are built without the React
 *  Compiler, so rows re-render that would not in the app: `commits` and the
 *  wall clock are not the app's. */

import {randomUUID} from 'node:crypto'
import type {Dependency} from '@/data/api'
import type {Block} from '@/data/block.js'
import {HandleStore, LoaderHandle, type ChangeNotification} from '@/data/internals/handleStore.js'
import {focusBlock, getBlockTypes, scrollTopProp} from '@/data/properties.js'
import type {Repo} from '@/data/repo.js'
import type {TestDb} from '@/data/test/createTestDb.js'
import {insertDrawnBlock} from '@/data/structuralInsert.js'
import {backlinksViewProp, GROUPED_BACKLINKS_VIEW_ID} from '@/plugins/backlinks-view/prop.js'
import {cycleTodoState} from '@/plugins/todo/actions.js'
import {statusProp, TODO_TYPE} from '@/plugins/todo/schema.js'
import {panelRenderScopeId} from '@/utils/renderScope.js'
import {measure, type Probe} from '../core/measure.js'
import {repoProbe} from '../core/repoProbe.js'
import {summarize, type CaseResult} from '../core/report.js'
import {SqlProbe} from '../core/sqlProbe.js'
import type {Suite, SuiteOptions} from '../core/suite.js'
import {readRows, stageRows, type StoredRow} from '../fixture/cloneRows.js'
import {openGraph, openRepo, releaseRepo, settleRepo, type GraphManifest} from '../fixture/graph.js'
import {installDom} from './fanout/dom.js'
import type {MountedApp} from './fanout/mountApp.js'
import {RerunProbe} from './fanout/rerunProbe.js'

const ROWS_PER_PANEL = 40
/** The counts repeat exactly, or nearly. */
const MAX_REPS = 4
/** Past the delay after which a handle nobody holds is dropped: until then it
 *  is still walked. */
const HANDLES_COLLECTED_MS = 5_500
const SYNCED_ROWS = 20

interface Layout {
  /** One panel each. */
  pages: (graph: GraphManifest) => string[]
  /** All of them when absent. */
  writes?: string[]
  /** Switches the page's backlinks to the grouped view, as its header does. */
  grouped?: boolean
}

const LAYOUTS: Record<string, Layout> = {
  'one-panel': {pages: graph => [graph.page]},
  // The middle one is a daily note, which groups its backlinks.
  'three-panels': {pages: graph => [graph.page, graph.days[graph.days.length - 1][1], graph.longPage]},
  // The same source edit against hundreds of backlinks instead of a handful.
  'hub-page': {pages: graph => [graph.hubLarge], writes: ['edit-elsewhere', 'edit-backlink-source']},
  'hub-grouped': {pages: graph => [graph.hubLarge], writes: ['edit-elsewhere', 'edit-backlink-source', 'make-todo'], grouped: true},
}

interface OpenApp {
  repo: Repo
  app: MountedApp
  probes: Probe[]
  sql: SqlProbe
  /** Rows of the leftmost panel's page. */
  row: Block
  todo: Block
  /** A block that links to the leftmost page, itself on a page not open. */
  source: Block
  /** A block no open page shows or links to. */
  stranger: Block
  /** Stages rows as another device would send them: `edited` rows of a page
   *  not open, or a `created` copy of that whole page. Then applies them. */
  receive: (kind: 'edited' | 'created', rep: number) => Promise<void>
  settle: () => Promise<void>
  close: () => Promise<void>
}

const ensure = (landed: boolean, what: string): void => {
  if (!landed) throw new Error(`${what} did not land`)
}

interface DistantRow {
  row: StoredRow
  /** Neither a property's field row nor one of its values. */
  isText: boolean
}

/** A page's whole subtree, its property rows included. */
const distantRows = async (db: TestDb['db'], pageId: string): Promise<DistantRow[]> => {
  const subtree = new Map((await db.getAll<{id: string; is_text: number}>(`
    WITH RECURSIVE tree(id, is_text) AS (
      SELECT id, 1 FROM blocks WHERE id = ?
      UNION ALL
      SELECT b.id, tree.is_text AND b.is_field_form IS NOT 1 FROM tree JOIN blocks b ON b.parent_id = tree.id WHERE b.deleted = 0
    ) SELECT id, is_text FROM tree`, [pageId])).map(({id, is_text}) => [id, is_text === 1]))
  return (await readRows(db)).filter(row => subtree.has(String(row.id)))
    .map(row => ({row, isText: subtree.get(String(row.id))! && row.id !== pageId}))
}

/** `rows` under fresh ids, with the page they belong to renamed. */
const reminted = (rows: readonly StoredRow[], title: string): StoredRow[] => {
  const ids = new Map(rows.map(row => [String(row.id), randomUUID()]))
  const now = Date.now()
  return rows.map(row => ({
    ...Object.fromEntries(Object.entries(row).map(([key, value]) => [key, typeof value === 'string'
      ? value.replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, id => ids.get(id) ?? id).replaceAll('Topic-7-0', title)
      : value])),
    created_at: now, updated_at: now,
  }))
}

const openApp = async (blocks: number, layout: string): Promise<OpenApp> => {
  const {mountApp} = await import('./fanout/mountApp.js')
  const graph = await openGraph(blocks)
  const {workspaceId} = graph.manifest
  const {pages: pagesOf, grouped} = LAYOUTS[layout]
  const pages = pagesOf(graph.manifest)
  const [reruns, sql] = [new RerunProbe(), new SqlProbe()]
  const repo = openRepo(sql.wrap(reruns.wrap(graph.db)), workspaceId, {observer: true})
  reruns.attach(repo)
  await repo.whenPropertyDefinitionsReady(workspaceId)
  const app = await mountApp(repo, workspaceId, pages)
  const settle = async () => {
    for (let quiet = 0, seen = -1; quiet < 2;) {
      await settleRepo(repo)
      quiet = !reruns.busy() && app.commits() === seen ? quiet + 1 : 0
      seen = app.commits()
    }
  }
  await settle()
  if (grouped) {
    await repo.block(pages[0]).set(backlinksViewProp, GROUPED_BACKLINKS_VIEW_ID)
    await settle()
  }
  await new Promise(resolve => setTimeout(resolve, HANDLES_COLLECTED_MS))
  await settle()

  const find = async (sqlText: string, ...params: unknown[]): Promise<Block> => {
    const {id} = await graph.db.get<{id: string}>(sqlText, params)
    await repo.load(id)
    return repo.block(id)
  }
  const child = (parent: string, content: string) =>
    find('SELECT id FROM blocks WHERE parent_id = ? AND deleted = 0 AND content LIKE ? ORDER BY order_key LIMIT 1', parent, content)
  const page = (name: string) => find('SELECT id FROM blocks WHERE content = ? AND parent_id IS NULL', name)
  const distant = await distantRows(graph.db, (await page('Topic-7-0')).id)
  const blocksToWrite = {
    row: await child(graph.manifest.page, 'Topic-0-0 note 0%'),
    todo: await child(graph.manifest.pageChild, 'Topic-0-0 note 4%'),
    source: await find('SELECT source_id AS id FROM block_references WHERE target_id = ? ORDER BY source_id LIMIT 1', pages[0]),
    stranger: await child((await page('Topic-3-0')).id, 'Topic-3-0 note 0%'),
  }
  let commits = 0
  return {
    repo, app, sql, settle, ...blocksToWrite,
    probes: [sql, repoProbe(repo), reruns, {
      start: () => { commits = app.commits() },
      stop: () => {
        const {handleCount, totalDeps, maxDeps} = repo.metrics().handleStoreInventory
        return {commits: app.commits() - commits, 'open.handles': handleCount, 'open.deps': totalDeps, 'open.maxDeps': maxDeps}
      },
    }],
    receive: async (kind, rep) => {
      const rows: StoredRow[] = kind === 'edited'
        ? distant.filter(({isText}) => isText).slice(0, SYNCED_ROWS).map(({row}) => ({
          ...row, content: `${String(row.content)} (synced ${rep})`, updated_at: Date.now(),
        }))
        : reminted(distant.map(({row}) => row), `Arrived ${rep}`)
      await stageRows(graph.db, rows)
      await repo.flushSyncObserver()
      const applied = await graph.db.getAll<{content: string}>('SELECT content FROM blocks WHERE id = ?', [rows[0].id])
      ensure(applied[0]?.content === rows[0].content, 'The synced rows')
    },
    close: async () => {
      app.unmount()
      await releaseRepo(repo)
      await graph.cleanup()
    },
  }
}

interface Write {
  what: string
  prepare?: (open: OpenApp, rep: number) => unknown
  run: (open: OpenApp, rep: number) => Promise<unknown>
}

const rowOf = (block: Block) => {
  const row = block.peek()
  if (!row) throw new Error(`Block ${block.id} is not loaded`)
  return row
}

const edit = async (block: Block, suffix: string): Promise<void> => {
  const text = `${rowOf(block).content.replace(/ ·.*$/, '')} · ${suffix}`
  await block.setContent(text)
  ensure(rowOf(block).content === text, 'The edit')
}

const WRITES: Record<string, Write> = {
  'edit-visible': {
    what: 'Change the text of a row on screen',
    run: ({row}, rep) => edit(row, `edit ${rep}`),
  },
  'edit-elsewhere': {
    what: 'Change the text of a block no open page shows or links to',
    run: ({stranger}, rep) => edit(stranger, `edit ${rep}`),
  },
  'edit-backlink-source': {
    what: 'Change the text, not the link, of a block that links to the open page',
    run: ({source}, rep) => edit(source, `edit ${rep}`),
  },
  'add-link': {
    what: 'Add a link to a page to a row on screen',
    prepare: ({row}, rep) => edit(row, `plain ${rep}`),
    run: ({row}, rep) => edit(row, `see [[Hub small]] ${rep}`),
  },
  'new-row': {
    what: 'Press Enter at the end of a row: a sibling, focused for editing',
    run: async ({repo, row, app}) => {
      const [panel] = app.panels
      const scopeRootId = rowOf(row).parentId!
      const renderScopeId = panelRenderScopeId(panel.id, scopeRootId)
      const made = await insertDrawnBlock(row, {renderScopeId, scopeRootId}, {kind: 'enter'})
      if (!made) throw new Error('No row was inserted')
      await focusBlock(panel, made.id, {edit: true, renderScopeId: made.renderScopeId})
      ensure(repo.block(made.id).peek() !== null, 'The new row')
    },
  },
  'check-todo': {
    what: 'Mark an open todo on screen as done',
    prepare: async ({todo}) => { await todo.set(statusProp, 'open') },
    run: async ({todo}) => {
      await cycleTodoState(todo)
      ensure(todo.peekProperty(statusProp) === 'done', 'The todo')
    },
  },
  'make-todo': {
    what: 'Turn a plain block no open page shows into a todo',
    prepare: async ({stranger}) => {
      while (getBlockTypes(rowOf(stranger)).includes(TODO_TYPE)) await cycleTodoState(stranger)
    },
    run: async ({stranger}) => {
      await cycleTodoState(stranger)
      ensure(getBlockTypes(rowOf(stranger)).includes(TODO_TYPE), 'The todo')
    },
  },
  'link-new-page': {
    what: 'Add a link to a page that does not exist yet, which creates it',
    prepare: ({row}, rep) => edit(row, `plain ${rep}`),
    run: ({row}, rep) => edit(row, `see [[Fresh ${rep}]]`),
  },
  'move-focus': {
    what: 'Move focus between two rows of a page',
    run: async ({app, row, todo}, rep) => { await focusBlock(app.panels[0], (rep % 2 ? row : todo).id) },
  },
  scroll: {
    what: 'Store where a panel is scrolled to',
    run: async ({app}, rep) => {
      await app.panels[0].set(scrollTopProp, 100 + rep)
      ensure(app.panels[0].peekProperty(scrollTopProp) === 100 + rep, 'The scroll position')
    },
  },
  'sync-edits': {
    what: `Apply ${SYNCED_ROWS} synced edits to rows no open page shows`,
    run: ({receive}, rep) => receive('edited', rep),
  },
  'sync-new-page': {
    what: 'Apply a page another device created, todos and all, that no open page links to',
    run: ({receive}, rep) => receive('created', rep),
  },
}

const CASES = Object.keys(LAYOUTS).map(layout => ({
  layout, writes: (LAYOUTS[layout].writes ?? Object.keys(WRITES)).map(write => ({write, id: `fanout/${layout}/${write}`})),
}))

const measureLayout = async (
  layout: string, writes: {write: string; id: string}[], {blocks, reps, explain}: SuiteOptions,
): Promise<CaseResult[]> => {
  const open = await openApp(blocks, layout)
  try {
    const cases: CaseResult[] = []
    for (const {write, id} of writes) {
      const {what, prepare, run} = WRITES[write]
      cases.push(await measure<number>({
        id, what, reps: Math.min(reps, MAX_REPS), warmup: 1, probes: open.probes, settle: open.settle,
        prepare: async rep => {
          await prepare?.(open, rep)
          return rep
        },
        run: rep => run(open, rep),
      }))
      explain(id, open.sql)
    }
    return cases
  } finally {
    await open.close()
  }
}

/** Handles as wide as an open row's, and a few as wide as a list's. */
const WALKS = [
  {handles: 250, deps: 4}, {handles: 1000, deps: 4}, {handles: 4000, deps: 4}, {handles: 1000, deps: 40},
]
const WALKS_PER_SAMPLE = 100

const storeOf = async ({handles, deps}: typeof WALKS[number]): Promise<HandleStore> => {
  const store = new HandleStore()
  await Promise.all(Array.from({length: handles}, async (_, n) => {
    const handle = store.getOrCreate(`h${n}`, () => new LoaderHandle<number>({
      store, key: `h${n}`,
      loader: async ctx => {
        for (let d = 0; d < deps; d++) ctx.depend({kind: 'row', id: `h${n}-${d}`} satisfies Dependency)
        return n
      },
    }))
    handle.subscribe(() => {})
    await handle.load()
  }))
  return store
}

/** The walk alone, for a change no handle depends on. */
const measureWalks = async (id: string, {reps}: SuiteOptions): Promise<CaseResult> => {
  const stores = await Promise.all(WALKS.map(storeOf))
  const change: ChangeNotification = {rowIds: new Set(['nobody']), parentIds: new Set(['nobody']), workspaceIds: new Set(['ws'])}
  const samples = WALKS.map((): number[] => [])
  for (let rep = 0; rep < reps + 3; rep++) {
    for (const [arm, store] of stores.entries()) {
      const started = performance.now()
      for (let n = 0; n < WALKS_PER_SAMPLE; n++) store.invalidate(change)
      if (rep >= 3) samples[arm].push((performance.now() - started) / WALKS_PER_SAMPLE)
    }
  }
  const matched = stores.reduce((sum, store) => sum + store.metrics.handlesMatched, 0)
  if (matched) throw new Error('A walk that should match nothing matched')
  for (const store of stores) store.clear()
  return {
    id, what: 'Walk every registered handle for one change none depends on, by handle and dependency count',
    reps, ms: summarize(samples.flat()), counts: {},
    gauges: Object.fromEntries(WALKS.map(({handles, deps}, arm) =>
      [`${handles}x${deps}`, summarize(samples[arm]).median])),
  }
}

const fanout: Suite = async options => {
  const wanted = CASES.map(({layout, writes}) => ({layout, writes: writes.filter(({id}) => options.only(id))}))
    .filter(({writes}) => writes.length > 0)
  const results: CaseResult[] = []
  if (options.only('fanout/walk')) results.push(await measureWalks('fanout/walk', options))
  if (wanted.length === 0) return results
  const removeDom = await installDom({rowsPerPanel: ROWS_PER_PANEL})
  try {
    for (const {layout, writes} of wanted) results.push(...await measureLayout(layout, writes, options))
    return results
  } finally {
    await removeDom()
  }
}

export default fanout

/** What a write costs once pages are on screen: the query handles it walks,
 *  the ones it re-runs, which dependency woke each, and how many of those
 *  reruns read the same answer again.
 *
 *  The real app is mounted without a browser, so the handles are the ones an
 *  open page holds. Counts named `unchanged[query < dependency]` are reruns
 *  that found what they already had. `markdownParses`, `rendererPicks` and
 *  `actionLists` count the costly calls a render makes. */

import {unified} from 'unified'
import type {Block} from '@/data/block.js'
import {focusBlock, getBlockTypes, peekFocusedBlockLocation, scrollTopProp} from '@/data/properties.js'
import type {TestDb} from '@/data/test/createTestDb.js'
import {insertDrawnBlock} from '@/data/structuralInsert.js'
import {FacetRuntime, type Facet} from '@/facets/facet.js'
import {backlinksViewProp, GROUPED_BACKLINKS_VIEW_ID} from '@/plugins/backlinks-view/prop.js'
import {cycleTodoState} from '@/plugins/todo/actions.js'
import {statusProp, TODO_TYPE} from '@/plugins/todo/schema.js'
import {panelRenderScopeId} from '@/utils/renderScope.js'
import {CallProbe} from '../core/measure.js'
import type {Bench, Suite} from '../core/suite.js'
import {cloneRows, readRows, stageRows, type StoredRow} from '../fixture/cloneRows.js'
import {withRepo, type GraphManifest, type OpenRepo} from '../fixture/graph.js'
import {installDom} from './fanout/dom.js'
import type {MountedApp} from './fanout/mountApp.js'
import {RerunProbe} from './fanout/rerunProbe.js'

const ROWS_PER_PANEL = 40
const SYNCED_ROWS = 20
/** Above every copy the graph itself holds. */
const FIRST_ARRIVED_COPY = 0x8000

interface Layout {
  /** One panel each. */
  pages: (graph: GraphManifest) => string[]
  /** All of them when absent. */
  writes?: string[]
  /** Switches the page's backlinks to the grouped view, as its header does. */
  grouped?: boolean
}

const LAYOUTS: Record<string, Layout> = {
  // What the other panels add to the same edit.
  'one-panel': {pages: graph => [graph.page], writes: ['edit-visible']},
  // The middle one is a daily note, which groups its backlinks.
  'three-panels': {pages: graph => [graph.page, graph.days[graph.days.length - 1][1], graph.longPage]},
  // The same source edit against hundreds of backlinks instead of a handful.
  'hub-page': {pages: graph => [graph.hubLarge], writes: ['edit-elsewhere', 'edit-backlink-source']},
  'hub-grouped': {pages: graph => [graph.hubLarge], writes: ['edit-elsewhere', 'edit-backlink-source', 'make-todo'], grouped: true},
}

interface OpenApp {
  repo: OpenRepo['repo']
  app: MountedApp
  /** Rows of the leftmost panel's page. */
  row: Block
  todo: Block
  /** A block that links to the leftmost page, itself on a page not open. */
  source: Block
  /** A block no open page shows or links to. */
  stranger: Block
  /** Rows as another device would send them, not yet applied: `edited` rows of
   *  a page not open, or a `created` copy of that whole page. */
  arrive: (kind: 'edited' | 'created', rep: number) => Promise<void>
  /** Whether the rows that arrived last are in the graph. */
  applied: () => Promise<boolean>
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

/** Counts calls the app makes for each render, until `stop`. */
const countRenderWork = async (): Promise<{calls: CallProbe; stop: () => void}> => {
  const {actionTransformsFacet, blockRenderersFacet} = await import('@/extensions/core.js')
  const calls = new CallProbe()
  // The work is in the facet's readers, one read each.
  const readers = new Map<string, string>([[blockRenderersFacet.id, 'rendererPicks'], [actionTransformsFacet.id, 'actionLists']])
  const {read} = FacetRuntime.prototype
  FacetRuntime.prototype.read = function <Input, Output>(this: FacetRuntime, facet: Facet<Input, Output>, workspaceId?: string | null): Output {
    const reader = readers.get(facet.id)
    if (reader) calls.add(reader)
    return read.call(this, facet as Facet<unknown, unknown>, workspaceId) as Output
  }
  const processor = Object.getPrototypeOf(unified) as {parse: (...args: unknown[]) => unknown}
  const {parse} = processor
  processor.parse = function (...args) {
    calls.add('markdownParses')
    return parse.apply(this, args)
  }
  return {calls, stop: () => { [FacetRuntime.prototype.read, processor.parse] = [read, parse] }}
}

const openApp = async ({db, repo, manifest}: OpenRepo, layout: Layout, reruns: RerunProbe) => {
  const {mountApp} = await import('./fanout/mountApp.js')
  const pages = layout.pages(manifest)
  const app = await mountApp(repo, manifest.workspaceId, pages, async () => {
    if (!layout.grouped) return
    await repo.load(pages[0])
    await repo.block(pages[0]).set(backlinksViewProp, GROUPED_BACKLINKS_VIEW_ID)
  })
  const settle = () => app.settle(() => reruns.busy())
  await settle()
  // Blank when an app module was loaded before the DOM was installed, by an
  // earlier suite for one.
  const drawn = new Set([...document.querySelectorAll('[data-block-id]')].map(row => row.getAttribute('data-block-id')))
  if (!pages.every(id => drawn.has(id))) throw new Error('A page is not on screen: run fanout by itself')

  const find = async (sqlText: string, ...params: unknown[]): Promise<Block> => {
    const {id} = await db.get<{id: string}>(sqlText, params)
    await repo.load(id)
    return repo.block(id)
  }
  const child = (parent: string, content: string) =>
    find('SELECT id FROM blocks WHERE parent_id = ? AND deleted = 0 AND content LIKE ? ORDER BY order_key LIMIT 1', parent, content)
  const page = (name: string) => find('SELECT id FROM blocks WHERE content = ? AND parent_id IS NULL', name)
  const distant = await distantRows(db, (await page('Topic-7-0')).id)
  let arrived: StoredRow[] = []
  const open: OpenApp = {
    repo, app,
    row: await child(manifest.page, 'Topic-0-0 note 0%'),
    todo: await child(manifest.pageChild, 'Topic-0-0 note 4%'),
    source: await find('SELECT source_id AS id FROM block_references WHERE target_id = ? ORDER BY source_id LIMIT 1', pages[0]),
    stranger: await child((await page('Topic-3-0')).id, 'Topic-3-0 note 0%'),
    arrive: async (kind, rep) => {
      const now = Date.now()
      arrived = kind === 'edited'
        ? distant.filter(({isText}) => isText).slice(0, SYNCED_ROWS).map(({row}) => ({
          ...row, content: `${String(row.content)} (synced ${rep})`, updated_at: now,
        }))
        : cloneRows(distant.map(({row}) => row), 1, text => text.replaceAll('Topic-7-0', `Arrived ${rep}`), FIRST_ARRIVED_COPY + rep)
          .rows.map(row => ({...row, created_at: now, updated_at: now}))
      await stageRows(db, arrived)
    },
    applied: async () => {
      const now = new Map((await db.getAll<{id: string; content: string}>(
        'SELECT id, content FROM blocks WHERE id IN (SELECT value FROM json_each(?))', [JSON.stringify(arrived.map(({id}) => id))],
      )).map(row => [row.id, row.content]))
      return arrived.every(({id, content}) => now.get(String(id)) === content)
    },
  }
  return {open, settle}
}

interface Write {
  what: string
  prepare?: (open: OpenApp, rep: number) => unknown
  run: (open: OpenApp, rep: number) => Promise<unknown>
  /** Left out where `run` checks for itself. */
  landed?: (open: OpenApp) => Promise<boolean>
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
    run: async ({app: {panels: [panel]}, row, todo}, rep) => {
      const {id} = rep % 2 ? row : todo
      await focusBlock(panel, id)
      ensure(peekFocusedBlockLocation(panel)?.blockId === id, 'The focus')
    },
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
    prepare: ({arrive}, rep) => arrive('edited', rep),
    run: ({repo}) => repo.flushSyncObserver(),
    landed: ({applied}) => applied(),
  },
  'sync-new-page': {
    what: 'Apply a page another device created, todos and all, that no open page links to',
    prepare: ({arrive}, rep) => arrive('created', rep),
    run: ({repo}) => repo.flushSyncObserver(),
    landed: ({applied}) => applied(),
  },
}

const measureLayout = async ({blocks, run}: Bench, name: string, writes: readonly string[], calls: CallProbe): Promise<void> =>
  withRepo({blocks, observer: true}, async opened => {
    const {repo, sql, probes} = opened
    const reruns = new RerunProbe(repo, sql)
    const {open, settle} = await openApp(opened, LAYOUTS[name], reruns)
    const {app} = open
    let commits = 0
    try {
      for (const write of writes) {
        const {what, prepare, run: act, landed} = WRITES[write]
        await run<number>({
          id: `${name}/${write}`, what, reps: 4, warmup: 1, settle,
          probes: [...probes, reruns, calls, {
            start: () => { commits = app.commits() },
            stop: () => {
              const {handleCount, totalDeps, maxDeps} = repo.metrics().handleStoreInventory
              return {commits: app.commits() - commits, 'open.handles': handleCount, 'open.deps': totalDeps, 'open.maxDeps': maxDeps}
            },
          }],
          prepare: async rep => {
            await prepare?.(open, rep)
            return rep
          },
          run: rep => act(open, rep),
          landed: landed && (() => landed(open)),
        })
      }
    } finally {
      app.unmount()
    }
  })

const fanout: Suite = async bench => {
  const layouts = Object.entries(LAYOUTS)
    .map(([name, {writes = Object.keys(WRITES)}]) => ({name, writes: writes.filter(write => bench.wanted(`${name}/${write}`))}))
    .filter(({writes}) => writes.length > 0)
  if (layouts.length === 0) return
  const removeDom = await installDom({rowsPerPanel: ROWS_PER_PANEL})
  try {
    const {calls, stop} = await countRenderWork()
    try {
      for (const {name, writes} of layouts) await measureLayout(bench, name, writes, calls)
    } finally {
      stop()
    }
  } finally {
    await removeDom()
  }
}

export default fanout

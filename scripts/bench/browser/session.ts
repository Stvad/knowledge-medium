/**
 * The app as a user runs it: the production build in headless Chromium, signed
 * in locally, on the bench graph.
 *
 * Each session gets a private copy of a primed profile, one whose database is
 * the bench graph and whose first boot has already run its catch-up passes, so
 * what a session measures is an ordinary later visit.
 */

import {constants, cpSync} from 'node:fs'
import {join} from 'node:path'
import Database from 'better-sqlite3'
import {chromium, type BrowserContext, type CDPSession, type Locator, type Page} from 'playwright'
import {dbFilenameForUser} from '@/data/localDbStorage.js'
import {CATCHUP_DEEP_IDLE, LAZY_DEEP_IDLE} from '@/utils/scheduleIdle.js'
import {undoLast} from '../core/atExit.js'
import {cachedDir, scratchDir, SYSTEM_TEMP} from '../core/cache.js'
import {holdHandles} from '../core/handles.js'
import {BENCH_USER, cachedGraph, graphKey, readManifest, type GraphManifest} from '../fixture/graph.js'
import {appBuild, GRAPH_PATH, serveApp} from './appBuild.js'
import {installPageCounters} from './pageCounters.js'

/** OPFS and localStorage belong to an origin, port included, so a profile only
 *  works at the origin it was made for. The browser maps this one to whatever
 *  port the server got. */
const HOST = 'km-bench.localhost'
const ORIGIN = `http://${HOST}`

const KEPT_PROFILES = 3

const BOOT_MS = 60_000
/** Past the moment the app starts its deferred catch-up passes. */
const CATCH_UP_MS = CATCHUP_DEEP_IDLE.minDelayMs + 2000
/** Longer than the editor's save debounce (300 ms). */
const QUIET_GAP_MS = 400

/** Closes everything pushed, last first, even when one of them fails. */
class Cleanup {
  private steps: (() => unknown)[] = []
  push(step: () => unknown): void { this.steps.push(step) }
  async run(): Promise<void> {
    for (let step = this.steps.pop(); step; step = this.steps.pop()) {
      try { await step() } catch (error) { console.error('bench teardown:', error) }
    }
  }
}

const launch = async (profile: string, port: number, workspaceId: string): Promise<BrowserContext> => {
  const context = await chromium.launchPersistentContext(profile, {
    headless: true,
    // The full browser: the headless shell isolates no frames and has no prerender.
    channel: 'chromium',
    viewport: {width: 1280, height: 900},
    args: [`--host-resolver-rules=MAP ${HOST} 127.0.0.1:${port}`],
    // Chromium puts a socket there, whose path must be short.
    env: {...process.env, TMPDIR: SYSTEM_TEMP},
  })
  undoLast()
  await context.addInitScript(items => {
    if (location.protocol !== 'http:') return
    for (const [key, value] of Object.entries(items)) localStorage.setItem(key, value)
  }, {
    'ftm.localOnly': 'true',
    'ftm.user': JSON.stringify(BENCH_USER),
    // The pin `src/sync/keys/modePin.ts` stores when the app creates the
    // workspace. Without it the app asks for the workspace's key.
    [`kmp-e2ee-mode:${BENCH_USER.id}:${workspaceId}`]: 'plaintext',
  })
  await context.addInitScript(installPageCounters, {userId: BENCH_USER.id, idleJobsMs: LAZY_DEEP_IDLE.minDelayMs})
  return context
}

/** Loads the app and waits for its first panel. */
const boot = async (page: Page, hash: string): Promise<void> => {
  const errors: string[] = []
  const onError = (error: Error) => { errors.push(error.message) }
  page.on('pageerror', onError)
  try {
    // A changed hash alone would navigate inside the running app.
    await page.goto('about:blank')
    await page.goto(`${ORIGIN}/${hash}`, {waitUntil: 'commit'})
    await page.waitForFunction(() => window.__omniliner?.repo?.activeWorkspaceId
      && document.querySelector('[data-panel-active="true"] [data-block-shell]'), null, {timeout: BOOT_MS})
  } catch (cause) {
    const text = await page.locator('body').innerText({timeout: 1000}).catch(() => '(no body)')
    throw new Error(`The app did not open its panel. It shows:\n${text}\nIt threw:\n${errors.join('\n')}`, {cause})
  } finally {
    page.off('pageerror', onError)
  }
}

const quiet = (page: Page): Promise<void> =>
  page.evaluate(gap => window.__bench.quiet(gap, 60_000), QUIET_GAP_MS)

const caughtUp = async (page: Page): Promise<void> => {
  await page.waitForFunction(ms => performance.now() > ms, CATCH_UP_MS, {timeout: CATCH_UP_MS * 3})
  await quiet(page)
}

const countBlocks = (page: Page): Promise<number> => page.evaluate(async () => {
  const {n} = await window.__omniliner!.repo!.db.get<{n: number}>('SELECT count(*) AS n FROM blocks')
  return n
})

/** Writes the graph where the app looks for its database, boots on it once, and
 *  leaves the graph's manifest beside it. */
const primeProfile = async (profile: string, appDir: string, graph: string): Promise<void> => {
  const scratch = scratchDir('seed')
  cpSync(graph, scratch, {recursive: true, mode: constants.COPYFILE_FICLONE})
  const manifest = readManifest(scratch)
  const seed = join(scratch, 'test.db')
  // The browser's VFSes keep their own log and cannot open a file whose
  // header asks for SQLite's WAL.
  const db = new Database(seed)
  db.pragma('journal_mode = DELETE')
  db.close()
  const cleanup = new Cleanup()
  try {
    const server = await serveApp(appDir, seed)
    cleanup.push(() => server.close())
    const context = await launch(profile, server.port, manifest.workspaceId)
    cleanup.push(() => context.close())
    const page = context.pages()[0] ?? await context.newPage()
    // A document of the app's origin that does not start the app.
    await page.goto(`${ORIGIN}/version.json`)
    await page.evaluate(async ([from, name]) => {
      const root = await navigator.storage.getDirectory()
      const file = await (await root.getFileHandle(name, {create: true})).createWritable()
      await (await fetch(from)).body!.pipeTo(file)
    }, [GRAPH_PATH, dbFilenameForUser(BENCH_USER.id, '/')] as const)
    await boot(page, `#${manifest.workspaceId}/${manifest.page}`)
    await caughtUp(page)
    const blocks = await countBlocks(page)
    if (blocks < manifest.blocks) throw new Error(`The app opened ${blocks} blocks of the graph's ${manifest.blocks}`)
  } finally {
    await cleanup.run()
  }
  cpSync(join(scratch, 'manifest.json'), join(profile, 'manifest.json'))
}

export interface GestureOptions {
  /** Whether the gesture's result is in the DOM. Runs in the page every frame:
   *  read the DOM only, never layout, and close over nothing. */
  shown: (arg: string) => unknown
  arg?: string
}

const SCROLLPORT = '[data-panel-active="true"] [data-panel-scrollport]'

/** The active panel shows `blockId` with at least `rows` real rows, its own
 *  included. */
export const showsPage = (blockId: string, rows: number): GestureOptions => ({
  shown: arg => {
    const {id, rows} = JSON.parse(arg) as {id: string; rows: number}
    const shown = document.querySelectorAll('[data-panel-active="true"] [data-block-shell][data-block-id]')
    return shown.length >= rows && shown[0].getAttribute('data-block-id') === id
  },
  arg: JSON.stringify({id: blockId, rows}),
})

/** {@link showsPage} of a page whose backlinks are grouped, up to the first row
 *  under a group. */
export const showsGroupedBacklinks = (blockId: string): GestureOptions => ({
  shown: id => {
    const shown = document.querySelectorAll('[data-panel-active="true"] [data-block-shell][data-block-id]')
    // The render scope of an entry in a group (`BacklinkGroup`).
    return shown[0]?.getAttribute('data-block-id') === id
      && document.querySelector('[data-panel-active="true"] [data-block-shell][data-render-scope-id^="backlink:group%3A"]')
  },
  arg: blockId,
})

/** The caret is in `id`'s own editor. For the page: see {@link GestureOptions}. */
export const editingBlock = (id: string): unknown =>
  document.activeElement?.closest('.cm-editor')
  && document.activeElement.closest('[data-block-shell]')?.getAttribute('data-block-id') === id

export class BenchSession {
  constructor(readonly page: Page, readonly cdp: CDPSession, readonly manifest: GraphManifest) {}

  /** Loads the app afresh on an ordinary page. Waits out the catch-up passes, so
   *  they cannot land inside a measurement. */
  async boot(): Promise<void> {
    await boot(this.page, `#${this.manifest.workspaceId}/${this.manifest.page}`)
    await this.onHandles(holdHandles)
    await caughtUp(this.page)
  }

  /** Runs one of `core/handles.ts` on the page's query handles. */
  async onHandles(act: typeof holdHandles): Promise<void> {
    await this.page.evaluate(`(${act.toString()})(window.__omniliner.repo.handleStore)`)
  }

  /** Waits until nothing runs and nothing has for {@link QUIET_GAP_MS}. */
  quiet(): Promise<void> {
    return quiet(this.page)
  }

  /** The first row showing `blockId` in the active panel, subtree included. */
  row(blockId: string): Locator {
    return this.page.locator(`[data-panel-active="true"] [data-block-shell][data-block-id="${blockId}"]`).first()
  }

  /** Performs `act` and resolves when its result has been painted, with the
   *  milliseconds since its first pointer or key press. */
  async gesture(act: () => unknown, {shown, arg = ''}: GestureOptions): Promise<number> {
    await this.page.evaluate(([source, value]) => {
      const test = (0, eval)(`(${source})`) as (arg: string) => unknown
      window.__bench.watch(() => test(value))
    }, [shown.toString(), arg] as const)
    await act()
    return this.page.evaluate(() => window.__bench.painted(30_000))
  }

  /** Opens `blockId` the way a followed link does; resolves once `rows` of its
   *  rows have painted, the page's own among them, or what `until` shows has. */
  navigate(
    blockId: string, {rows = 1, target = 'active', until}: {rows?: number; target?: 'active' | 'new-panel'; until?: GestureOptions} = {},
  ): Promise<number> {
    return this.gesture(() => this.page.evaluate(async ([id, where]) => {
      const {navigate} = await window.__bench.module<typeof import('@/utils/navigation.js')>('utils/navigation')
      window.__bench.begin()
      await navigate(window.__omniliner!.repo!, {target: where, blockId: id})
    }, [blockId, target] as const), until ?? showsPage(blockId, rows))
  }

  /** Whether the active panel shows `blockId`, with at least `rows` rows. */
  shows(blockId: string, rows = 1): Promise<boolean> {
    return this.holds(showsPage(blockId, rows))
  }

  /** Whether what a gesture waits for is on screen now. */
  async holds({shown, arg = ''}: GestureOptions): Promise<boolean> {
    return Boolean(await this.page.evaluate(`(${shown.toString()})(${JSON.stringify(arg)})`))
  }

  /** Clicks into `blockId`'s text; resolves once its editor has the caret. */
  edit(blockId: string): Promise<number> {
    return this.gesture(() => this.row(blockId).locator('.block-content').first().click(), {
      shown: editingBlock, arg: blockId,
    })
  }

  /** Scrolls the active panel to its end with the wheel, each turn once the rows
   *  the last one brought into view are there: however fast the page is, every
   *  row is mounted on the way. */
  async scrollToEnd(): Promise<void> {
    await this.page.locator(SCROLLPORT).hover()
    for (let more = true; more;) {
      await this.page.mouse.wheel(0, 800)
      more = await this.page.evaluate(async selector => {
        const pane = document.querySelector(selector)!
        const inView = (element: Element) => {
          const [view, box] = [pane.getBoundingClientRect(), element.getBoundingClientRect()]
          return box.bottom > view.top && box.top < view.bottom
        }
        for (let [still, at] = [0, '']; still < 3;) {
          await new Promise(resolve => requestAnimationFrame(resolve))
          const now = `${pane.scrollTop} ${pane.scrollHeight}`
          still = now === at && ![...pane.querySelectorAll('[data-lazy-block-id]')].some(inView) ? still + 1 : 0
          at = now
        }
        return pane.scrollTop + pane.clientHeight < pane.scrollHeight - 1
      }, SCROLLPORT)
    }
  }

  /** What stays allocated after garbage collection. */
  async retained(): Promise<{heapMb: number; domNodes: number; listeners: number}> {
    await this.cdp.send('HeapProfiler.collectGarbage')
    await this.cdp.send('HeapProfiler.collectGarbage')
    const {usedSize} = await this.cdp.send('Runtime.getHeapUsage')
    const {nodes, jsEventListeners} = await this.cdp.send('Memory.getDOMCounters')
    return {heapMb: usedSize / 2 ** 20, domNodes: nodes, listeners: jsEventListeners}
  }
}

/** Runs `run` in the app, booted and caught up on a private copy of the bench
 *  graph, and closes browser and server however it ends. */
export const withSession = async <T>(blocks: number, run: (session: BenchSession) => Promise<T>): Promise<T> => {
  const app = await appBuild()
  const template = await cachedDir('profiles', `${await graphKey(blocks)}-${app.key}`, KEPT_PROFILES, async dir => {
    const graph = await cachedGraph(blocks)
    console.error('priming a browser profile …')
    await primeProfile(dir, app.dir, graph)
  })
  const profile = scratchDir('profile')
  cpSync(template, profile, {recursive: true, mode: constants.COPYFILE_FICLONE})
  const manifest = readManifest(profile)
  const cleanup = new Cleanup()
  try {
    const server = await serveApp(app.dir)
    cleanup.push(() => server.close())
    const context = await launch(profile, server.port, manifest.workspaceId)
    cleanup.push(() => context.close())
    const page = context.pages()[0] ?? await context.newPage()
    const cdp = await context.newCDPSession(page)
    await cdp.send('Performance.enable')
    const session = new BenchSession(page, cdp, manifest)
    await session.boot()
    return await run(session)
  } finally {
    await cleanup.run()
  }
}

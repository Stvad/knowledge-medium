/**
 * The app as a user runs it: the production build in headless Chromium, signed
 * in locally, on the bench graph.
 *
 * Each session gets a private copy of a primed profile, one whose database is
 * the bench graph and whose first boot has already run its catch-up passes, so
 * what a session measures is an ordinary later visit.
 */

import {constants, cpSync, mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {basename, join} from 'node:path'
import Database from 'better-sqlite3'
import {chromium, type BrowserContext, type CDPSession, type Locator, type Page} from 'playwright'
import {dbFilenameForUser} from '@/data/localDbStorage.js'
import type {StartupPhase} from '@/utils/startupTimeline.js'
import {cacheRoot} from '../core/cacheRoot.js'
import {BENCH_USER, graphDir, readManifest, type GraphManifest} from '../fixture/graph.js'
import {appBuild, cachedDir, GRAPH_PATH, serveApp} from './appBuild.js'
import {installPageCounters, type PageWork} from './pageCounters.js'

/** OPFS and localStorage belong to an origin, port included, so a profile only
 *  works at the origin it was made for. The browser maps this one to whatever
 *  port the server got. */
const HOST = 'km-bench.localhost'
const ORIGIN = `http://${HOST}`

const PROFILES = cacheRoot('profiles')
const KEPT_PROFILES = 3

const BOOT_MS = 60_000
/** The app starts its deferred catch-up passes this long after boot. */
const CATCH_UP_MS = 12_000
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
  })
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
  await context.addInitScript(installPageCounters, BENCH_USER.id)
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

const quiet = (page: Page, timeoutMs = 60_000): Promise<void> =>
  page.evaluate(([gap, timeout]) => window.__bench.quiet(gap, timeout), [QUIET_GAP_MS, timeoutMs] as const)

const caughtUp = async (page: Page): Promise<void> => {
  await page.waitForFunction(ms => performance.now() > ms, CATCH_UP_MS, {timeout: CATCH_UP_MS * 3})
  await quiet(page)
}

const countBlocks = (page: Page): Promise<number> => page.evaluate(async () => {
  const {n} = await window.__omniliner!.repo!.db.get<{n: number}>('SELECT count(*) AS n FROM blocks')
  return n
})

/** Writes the graph where the app looks for its database, then boots on it once. */
const primeProfile = async (profile: string, appDir: string, graph: string): Promise<void> => {
  const manifest = readManifest(graph)
  const cleanup = new Cleanup()
  try {
    const scratch = mkdtempSync(join(tmpdir(), 'km-bench-seed-'))
    cleanup.push(() => rmSync(scratch, {recursive: true, force: true}))
    // The browser's VFSes keep their own log and cannot open a file whose
    // header asks for SQLite's WAL.
    const seed = join(scratch, 'seed.db')
    cpSync(join(graph, 'test.db'), seed, {mode: constants.COPYFILE_FICLONE})
    const db = new Database(seed)
    db.pragma('journal_mode = DELETE')
    db.close()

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
}

export interface BootFacts {
  /** Milliseconds from navigation to each startup phase the app marked. */
  marks: Partial<Record<StartupPhase, number>>
  /** Everything counted from the navigation to `until`. The SQL count starts when
   *  the database is constructed, so it includes the schema work. */
  work: PageWork
}

export interface GestureOptions {
  /** Whether the gesture's result is in the DOM. Runs in the page every frame:
   *  read the DOM only, never layout, and close over nothing. */
  shown: (arg: string) => unknown
  arg?: string
  timeoutMs?: number
}

export interface ProfileEntry {
  /** `function @ chunk:line:column`, a place in the built file under `tmp/bench-cache/builds`. */
  name: string
  selfMs: number
  /** With everything it called. */
  totalMs: number
}

export class BenchSession {
  constructor(readonly page: Page, readonly cdp: CDPSession, readonly manifest: GraphManifest) {}

  /** Loads the app afresh, by default on an ordinary page. `quiet` returns when
   *  the boot's own work is done; `caughtUp` also waits out the catch-up passes
   *  that start 10 s in, so they cannot land inside a measurement. */
  async boot(blockId = this.manifest.page, until: 'panel' | 'quiet' | 'caughtUp' = 'caughtUp'): Promise<BootFacts> {
    await boot(this.page, `#${this.manifest.workspaceId}/${blockId}`)
    if (until === 'quiet') await this.quiet()
    if (until === 'caughtUp') await caughtUp(this.page)
    return this.page.evaluate(async () => {
      const {getStartupTimeline} = await window.__bench.module<typeof import('@/utils/startupTimeline.js')>('utils/startupTimeline')
      return {marks: getStartupTimeline().marks, work: window.__bench.read()}
    })
  }

  /** Waits until nothing runs and nothing has for {@link QUIET_GAP_MS}. */
  quiet(timeoutMs?: number): Promise<void> {
    return quiet(this.page, timeoutMs)
  }

  /** The first row showing `blockId` in the active panel, subtree included. */
  row(blockId: string): Locator {
    return this.page.locator(`[data-panel-active="true"] [data-block-shell][data-block-id="${blockId}"]`).first()
  }

  /** Performs `act` and resolves when its result has been painted, with the
   *  milliseconds since its first pointer or key press. */
  async gesture(act: () => unknown, {shown, arg = '', timeoutMs = 30_000}: GestureOptions): Promise<number> {
    await this.page.evaluate(([source, value]) => {
      const test = (0, eval)(`(${source})`) as (arg: string) => unknown
      window.__bench.watch(() => test(value))
    }, [shown.toString(), arg] as const)
    await act()
    return this.page.evaluate(ms => window.__bench.painted(ms), timeoutMs)
  }

  /** Opens `blockId` in the active panel the way a followed link does. */
  navigate(blockId: string): Promise<number> {
    return this.gesture(() => this.page.evaluate(async id => {
      const {navigate} = await window.__bench.module<typeof import('@/utils/navigation.js')>('utils/navigation')
      window.__bench.begin()
      await navigate(window.__omniliner!.repo!, {target: 'active', blockId: id})
    }, blockId), {
      shown: id => document.querySelector(`[data-panel-active="true"] [data-block-shell]`)?.getAttribute('data-block-id') === id,
      arg: blockId,
    })
  }

  /** Clicks into `blockId`'s text; resolves once its editor has the caret. */
  edit(blockId: string): Promise<number> {
    return this.gesture(() => this.row(blockId).locator('.block-content').first().click(), {
      shown: id => document.activeElement?.closest('.cm-editor')
        && document.activeElement.closest('[data-block-shell]')?.getAttribute('data-block-id') === id,
      arg: blockId,
    })
  }

  /** What stays allocated after garbage collection. */
  async retained(): Promise<{heapMb: number; domNodes: number; listeners: number}> {
    await this.cdp.send('HeapProfiler.collectGarbage')
    await this.cdp.send('HeapProfiler.collectGarbage')
    const {usedSize} = await this.cdp.send('Runtime.getHeapUsage')
    const {nodes, jsEventListeners} = await this.cdp.send('Memory.getDOMCounters')
    return {heapMb: usedSize / 2 ** 20, domNodes: nodes, listeners: jsEventListeners}
  }

  /** The functions the main thread spent the most time in while `act` ran, by
   *  their own time or by the time under them. */
  async profile(act: () => unknown, {by = 'selfMs', top = 25}: {by?: 'selfMs' | 'totalMs'; top?: number} = {}): Promise<ProfileEntry[]> {
    await this.cdp.send('Profiler.enable')
    await this.cdp.send('Profiler.setSamplingInterval', {interval: 200})
    await this.cdp.send('Profiler.start')
    await act()
    const {profile: {nodes, samples = [], timeDeltas = []}} = await this.cdp.send('Profiler.stop')
    const callers = new Map(nodes.flatMap(node => (node.children ?? []).map(child => [child, node.id] as const)))
    const names = new Map(nodes.map(({id, callFrame: {functionName, url, lineNumber, columnNumber}}) =>
      [id, `${functionName || '(anonymous)'} @ ${basename(url)}:${lineNumber + 1}:${columnNumber + 1}`]))
    const entries = new Map<string, ProfileEntry>()
    samples.forEach((sampled, i) => {
      const ms = timeDeltas[i] / 1000
      const stack = new Set<string>()
      for (let id: number | undefined = sampled; id !== undefined; id = callers.get(id)) stack.add(names.get(id)!)
      let self = true
      for (const name of stack) {
        const entry = entries.get(name) ?? {name, selfMs: 0, totalMs: 0}
        if (self) entry.selfMs += ms
        entry.totalMs += ms
        entries.set(name, entry)
        self = false
      }
    })
    return [...entries.values()].sort((a, b) => b[by] - a[by]).slice(0, top)
  }
}

/** Runs `run` in the app, booted and caught up on a private copy of the bench
 *  graph, and removes browser, server and profile however it ends. */
export const withSession = async <T>(blocks: number, run: (session: BenchSession) => Promise<T>): Promise<T> => {
  const graph = await graphDir(blocks)
  const manifest = readManifest(graph)
  const app = await appBuild()
  const template = await cachedDir(PROFILES, `${basename(graph)}-${app.key}`, KEPT_PROFILES, async dir => {
    console.error('priming a browser profile …')
    await primeProfile(dir, app.dir, graph)
  })
  const cleanup = new Cleanup()
  try {
    const profile = mkdtempSync(join(PROFILES, '.session-'))
    const removeProfile = () => rmSync(profile, {recursive: true, force: true, maxRetries: 5})
    process.once('exit', removeProfile)
    cleanup.push(() => {
      removeProfile()
      process.off('exit', removeProfile)
    })
    cpSync(template, profile, {recursive: true, mode: constants.COPYFILE_FICLONE})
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

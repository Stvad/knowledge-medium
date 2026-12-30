/** One load of the app, measured: `BootProbe` reads what the page recorded. */

import type {Page} from 'playwright'
import type {StartupPhase} from '@/utils/startupTimeline.js'
import type {PageWork} from '../../browser/pageCounters.js'
import {countWork, explainStatements, serialWaves} from '../../browser/browserProbe.js'
import type {BenchSession} from '../../browser/session.js'
import type {Probe} from '../../core/measure.js'
import type {WireCall} from './recorder.js'

const LOAD_MS = 60_000

/** Loads `url` afresh and resolves once content has painted. */
export const load = async (page: Page, url: string): Promise<void> => {
  // A changed hash alone would navigate inside the running app.
  await page.goto('about:blank')
  await page.goto(url, {waitUntil: 'commit'})
  await painted(page)
}

export const painted = async (page: Page): Promise<void> => {
  try {
    await page.waitForFunction(() => window.__boot?.content, null, {timeout: LOAD_MS})
  } catch (cause) {
    throw new Error(`The app painted no content. It shows:\n${await page.locator('body').innerText()}`, {cause})
  }
}

/** Waits for the app to stamp `interactive`, which it does two quiet seconds
 *  after the last long task. */
export const interactive = async (session: BenchSession): Promise<void> => {
  await session.page.evaluate(async timeout => {
    const {hasStartupMark} = await window.__bench.module<typeof import('@/utils/startupTimeline.js')>('utils/startupTimeline')
    const deadline = performance.now() + timeout
    while (!hasStartupMark('interactive')) {
      if (performance.now() > deadline) throw new Error('The app never became interactive')
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  }, LOAD_MS)
  await session.quiet()
}

/** Deletes everything the browser stores for the app: database, caches, service
 *  worker and keys. */
export const forgetApp = async (session: BenchSession): Promise<void> => {
  const {page, cdp} = session
  const {origin} = new URL(page.url())
  await page.goto('about:blank')
  // A document of the app's origin that does not start the app.
  await page.goto(`${origin}/version.json`)
  await page.evaluate(async () => {
    for (const worker of await navigator.serviceWorker.getRegistrations()) await worker.unregister()
    for (const name of await caches.keys()) await caches.delete(name)
    for (const {name} of await indexedDB.databases()) if (name) indexedDB.deleteDatabase(name)
    const root = await navigator.storage.getDirectory()
    const deadline = performance.now() + 10_000
    for await (const name of root.keys()) {
      // The last page's workers hold their files until they have shut down.
      for (;;) {
        try {
          await root.removeEntry(name, {recursive: true})
          break
        } catch (error) {
          if (performance.now() > deadline) throw error
          await new Promise(resolve => setTimeout(resolve, 50))
        }
      }
    }
    localStorage.clear()
  })
  await cdp.send('Network.clearBrowserCache')
}

/** What had been done when `when` came, `calls` being those answered by then. */
const figures = (when: 'painted' | 'settled', work: PageWork, calls: readonly WireCall[], rows: number): Record<string, number> => {
  const {counts: {rowsRead}, noisy: {commits, renders}} = countWork(work)
  return Object.fromEntries(Object.entries({
    workerTrips: calls.length,
    serialTrips: serialWaves(calls).length,
    statements: calls.filter(({isStatement}) => isStatement).length,
    rowsRead, renders, commits, rows,
  }).map(([name, value]) => [`${when}.${name}`, value]))
}

export class BootProbe implements Probe {
  private lastGauges: Record<string, number> = {}
  private painted!: PageWork

  constructor(private readonly session: BenchSession) {}

  // A load starts from an empty page, so there is nothing to subtract.
  start(): void {}

  async stop(): Promise<Record<string, number>> {
    const {boot, end, marks, rows} = await this.session.page.evaluate(async () => {
      const {getStartupTimeline} = await window.__bench.module<typeof import('@/utils/startupTimeline.js')>('utils/startupTimeline')
      const {marks} = getStartupTimeline()
      return {
        boot: window.__boot!, end: window.__bench.read(), marks,
        rows: document.querySelectorAll('[data-panel-active="true"] .block-content').length,
      }
    })
    const {titleAt, content, calls, longTasks} = boot
    if (!content) throw new Error('Nothing was painted')
    this.painted = content.work
    const answered = calls.filter(call => call.to !== null)
    const {heapMb} = await this.session.retained()
    const phase = (from: StartupPhase, to: StartupPhase) => (marks[to] ?? NaN) - (marks[from] ?? NaN)
    const blocking = (tasks: typeof longTasks) => tasks.reduce((sum, {ms}) => sum + ms - 50, 0)
    this.lastGauges = {
      titleMs: titleAt ?? NaN,
      contentMs: content.at,
      // The app's own mark. It follows the installed extensions' first paint,
      // not the page's text, so it can come before that text.
      interactiveMs: marks.interactive ?? NaN,
      scriptMs: marks.dbRequested ?? NaN,
      openDbMs: phase('dbRequested', 'dbOpened'),
      schemaMs: phase('dbOpened', 'localSchemaApplied'),
      bootstrapMs: phase('localSchemaApplied', 'bootstrapDone'),
      renderMs: content.at - (marks.bootstrapDone ?? NaN),
      longTasks: longTasks.length,
      blockingMs: blocking(longTasks),
      blockingAfterPaintMs: blocking(longTasks.filter(({start}) => start > content.at)),
      heapMb,
    }
    return {
      ...figures('painted', content.work, answered.filter(({to}) => to! <= content.at), content.rows),
      ...figures('settled', end, answered, rows),
    }
  }

  gauges(): Record<string, number> {
    return this.lastGauges
  }

  /** What ran before content painted. */
  explain(): string[] {
    return explainStatements(this.painted)
  }
}

/** The scripts the page holds once content has painted, their characters, and
 *  how many of those belong to functions that have run. */
export const scriptUse = async ({page, cdp}: BenchSession): Promise<{files: number; total: number; run: number}> => {
  await cdp.send('Profiler.enable')
  await cdp.send('Profiler.startPreciseCoverage', {callCount: false, detailed: false})
  try {
    // A reload keeps the renderer process, and with it the coverage.
    await page.reload({waitUntil: 'commit'})
    await painted(page)
    const {result} = await cdp.send('Profiler.takePreciseCoverage')
    let [files, total, run] = [0, 0, 0]
    for (const {url, functions} of result) {
      if (!url.endsWith('.js') || url.includes('/src/')) continue
      const ranges = functions.flatMap(f => f.ranges)
      const size = ranges.reduce((most, {endOffset}) => Math.max(most, endOffset), 0)
      const ran = new Uint8Array(size)
      // Outer functions first, so an inner one that never ran is taken back out.
      for (const {startOffset, endOffset, count} of ranges.sort((a, b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset)) {
        ran.fill(count ? 1 : 0, startOffset, endOffset)
      }
      files++
      total += size
      run += ran.reduce((sum, value) => sum + value, 0)
    }
    return {files, total, run}
  } finally {
    await cdp.send('Profiler.stopPreciseCoverage')
    await cdp.send('Profiler.disable')
  }
}

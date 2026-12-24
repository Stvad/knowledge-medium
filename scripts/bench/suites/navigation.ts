/** Moving around the app: opening pages, going back, a second panel, quick find,
 *  the command palette, scrolling, and what a long session of it leaves behind.
 *
 *  `paintMs` runs until the target's own rows are on screen, not only its title;
 *  `waves` is how many times the gesture had to wait for a read before it knew
 *  the next one to send. */

import {BrowserProbe} from '../browser/browserProbe.js'
import {withSession, type BenchSession} from '../browser/session.js'
import {measure, type MeasureOptions, type Probe} from '../core/measure.js'
import type {CaseResult} from '../core/report.js'
import type {Suite} from '../core/suite.js'
import {ReadWaves} from './navigation/readWaves.js'

/** Rows of a unit page, its title included. */
const PAGE_ROWS = 25
/** Rows of the long page that fill the screen. */
const SCREEN_ROWS = 25
/** Backlink entries a tall screen shows. */
const SCREEN_ENTRIES = 5
/** Handles are dropped this long after their last use, so a page left longer
 *  ago than this is read again. */
const HANDLES_COLLECTED_MS = 5_500

const TOUR_PAGES = 30

/** The active panel shows `id` with at least `rows` real rows under it. */
const showsRows = (arg: string): boolean => {
  const {id, rows} = JSON.parse(arg) as {id: string; rows: number}
  const shown = document.querySelectorAll('[data-panel-active="true"] [data-block-shell][data-block-id]')
  return shown.length >= rows && shown[0].getAttribute('data-block-id') === id
}

const goTo = (session: BenchSession, blockId: string, rows: number, target: 'active' | 'new-panel' = 'active'): Promise<number> =>
  session.gesture(() => session.page.evaluate(async ([id, where]) => {
    const {navigate} = await window.__bench.module<typeof import('@/utils/navigation.js')>('utils/navigation')
    window.__bench.begin()
    await navigate(window.__omniliner!.repo!, {target: where, blockId: id})
  }, [blockId, target] as const), {shown: showsRows, arg: JSON.stringify({id: blockId, rows})})

/** Unit pages the session has not opened, a new one each call. */
const freshPages = async ({page, manifest}: BenchSession): Promise<() => {id: string; title: string}> => {
  const pages = await page.evaluate(async not => (await window.__omniliner!.repo!.db.getAll<{id: string; title: string}>(
    `SELECT id, content AS title FROM blocks WHERE workspace_id = ? AND parent_id IS NULL AND deleted = 0
       AND content LIKE 'Topic-%' AND id <> ? ORDER BY content`, [window.__omniliner!.repo!.activeWorkspaceId, not])), manifest.page)
  let next = 0
  return () => {
    const page = pages[next++]
    if (!page) throw new Error(`The graph has only ${pages.length} unit pages`)
    return page
  }
}

/** `mountedRows`: real rows on the active panel once the gesture is over. Only
 *  those on screen and a margin around it are needed.
 *  `rowsReplaced`, where `keeps` is set: rows shown before whose elements are
 *  gone after, though the gesture left their page open. */
class Rows implements Probe {
  constructor(private readonly session: BenchSession, private readonly keeps = false) {}

  async start(): Promise<void> {
    await this.session.page.evaluate(() => {
      (window as unknown as {__benchRows: Element[]}).__benchRows = [...document.querySelectorAll('[data-block-shell][data-block-id]')]
    })
  }

  async stop(): Promise<Record<string, number>> {
    const {mountedRows, rowsReplaced} = await this.session.page.evaluate(() => {
      const seen = window as unknown as {__benchRows: Element[]}
      const gone = seen.__benchRows.filter(row => !row.isConnected).length
      seen.__benchRows = []
      return {
        mountedRows: document.querySelectorAll('[data-panel-active="true"] [data-block-shell][data-block-id]').length,
        rowsReplaced: gone,
      }
    })
    return this.keeps ? {mountedRows, rowsReplaced} : {mountedRows}
  }
}

/** Whether a click reached the row it was aimed at. */
class ClicksLost implements Probe {
  constructor(private readonly session: BenchSession) {}

  async start(): Promise<void> {
    await this.session.page.evaluate(() => {
      const heard = window as unknown as {__benchClicks: Element[]}
      if (!heard.__benchClicks) addEventListener('pointerdown', event => heard.__benchClicks.push(event.target as Element), {capture: true})
      heard.__benchClicks = []
    })
  }

  async stop(): Promise<Record<string, number>> {
    const targets = await this.session.page.evaluate(() =>
      (window as unknown as {__benchClicks: Element[]}).__benchClicks.map(target => target.closest('[data-block-shell]') !== null))
    if (targets.length !== 1) throw new Error(`Expected one click, heard ${targets.length}`)
    return {clicksLost: targets.filter(onRow => !onRow).length}
  }
}

/** What stays behind once a tour of the pages is over, as the change from the
 *  tour before it: a leak grows on every one. */
class LeftBehind implements Probe {
  private before?: Record<string, number>
  private held: Record<string, number> = {}

  constructor(private readonly session: BenchSession) {}

  private async read(): Promise<Record<string, number>> {
    const {heapMb, domNodes, listeners} = await this.session.retained()
    const {handleCount, totalDeps} = await this.session.page.evaluate(() => window.__omniliner!.repo!.metrics().handleStoreInventory)
    const counts = {domNodes, listeners, handles: handleCount, handleDeps: totalDeps}
    this.held = {heapMb, ...counts}
    return counts
  }

  async start(): Promise<void> { this.before ??= await this.read() }

  async stop(): Promise<Record<string, number>> {
    await this.session.page.waitForTimeout(HANDLES_COLLECTED_MS)
    const [before, after] = [this.before!, await this.read()]
    this.before = after
    return Object.fromEntries(Object.entries(after).map(([name, value]) => [`${name}Left`, value - before[name]]))
  }

  /** The totals, so a zero change is not read as nothing counted. */
  gauges(): Record<string, number> { return this.held }
}

const suite: Suite = ({blocks, reps, only, explain}) => withSession(blocks, async session => {
  const {page, manifest} = session
  const probe = new BrowserProbe(session)
  const waves = new ReadWaves(session)
  const fresh = await freshPages(session)
  const tour = [
    ...manifest.days.slice(-4).map(([, id]) => ({id, rows: 1 + SCREEN_ENTRIES})),
    {id: manifest.hubLarge, rows: 1 + SCREEN_ENTRIES},
    ...Array.from({length: TOUR_PAGES - 5}, () => ({id: fresh().id, rows: PAGE_ROWS})),
  ]
  const results: CaseResult[] = []
  const run = async <T>(options: Omit<MeasureOptions<T>, 'reps'> & {reps: number}): Promise<void> => {
    const id = `navigation/${options.id}`
    if (!only(id)) return
    results.push(await measure({
      warmup: 1, settle: () => session.quiet(), probes: [probe, waves, new Rows(session)], ...options, id, reps: Math.min(reps, options.reps),
    }))
    explain(id, probe)
    explain(`${id}: waves`, {statements: () => waves.describe()})
  }

  /** Leaves whatever a case left open: one panel, on the ordinary page. */
  const backToStart = async (): Promise<void> => {
    for (const close = page.getByRole('button', {name: 'Close panel'}).last(); await close.count() > 0;) {
      await close.click()
      await session.quiet()
    }
    await goTo(session, manifest.page, PAGE_ROWS)
  }
  const reload = () => session.boot(manifest.page, 'quiet').then(() => {})
  const click = (name: 'Back' | 'Forward') =>
    page.locator('[data-panel-active="true"]').getByRole('button', {name, exact: true}).click()

  await run({
    id: 'open-page', what: 'Open an ordinary page for the first time', reps: 3,
    prepare: () => fresh().id,
    run: id => goTo(session, id, PAGE_ROWS),
  })
  await run({
    id: 'click-after-open', what: 'Click a row as soon as the page showing it is painted', reps: 3,
    probes: [new ClicksLost(session)],
    prepare: () => fresh().id,
    run: async id => {
      await goTo(session, id, PAGE_ROWS)
      const {x, y} = (await page.locator('[data-panel-active="true"] .block-content').nth(4).boundingBox())!
      await page.mouse.click(x + 2, y + 8)
    },
  })
  await run({
    id: 'open-daily-note', what: 'Open a journal day for the first time, with its backlinks grouped', reps: 3,
    prepare: rep => manifest.days[rep][1],
    run: id => goTo(session, id, 1 + SCREEN_ENTRIES),
  })
  await run({
    id: 'back', what: 'Press Back to a page left a moment ago', reps: 2,
    prepare: async () => {
      await goTo(session, manifest.page, PAGE_ROWS)
      await session.quiet()
      await goTo(session, manifest.hubSmall, 1)
    },
    run: () => session.gesture(() => click('Back'), {shown: showsRows, arg: JSON.stringify({id: manifest.page, rows: PAGE_ROWS})}),
  })
  await run({
    id: 'second-panel', what: 'Open an ordinary page in a second panel', reps: 2,
    probes: [probe, waves, new Rows(session, true)],
    prepare: async () => {
      await backToStart()
      return fresh().id
    },
    run: id => goTo(session, id, PAGE_ROWS, 'new-panel'),
  })
  if (results.at(-1)?.id === 'navigation/second-panel') await backToStart()

  const quickFind = '[data-quick-find-input]'
  await run({
    id: 'quick-find-open', what: 'Press the quick find shortcut', reps: 2,
    prepare: () => page.keyboard.press('Escape'),
    run: () => session.gesture(() => page.keyboard.press('ControlOrMeta+p'),
      {shown: () => document.activeElement?.matches('[data-quick-find-input]')}),
  })
  await run({
    id: 'quick-find-type', what: 'Type a page title into quick find, up to its results', reps: 3,
    prepare: async () => {
      if (!await page.locator(quickFind).count()) await page.keyboard.press('ControlOrMeta+p')
      await page.locator(quickFind).fill('')
      return fresh().title
    },
    run: title => session.gesture(() => page.keyboard.type(title), {
      shown: text => [...document.querySelectorAll('[data-quick-find-item]')].some(item => item.textContent.startsWith(text)),
      arg: title,
    }),
  })
  await run({
    id: 'quick-find-select', what: 'Press Enter on a quick find result, up to the page it opens', reps: 3,
    prepare: async () => {
      if (!await page.locator(quickFind).count()) await page.keyboard.press('ControlOrMeta+p')
      const target = fresh()
      await page.locator(quickFind).fill(target.title)
      await page.locator('[data-quick-find-item][data-selected="true"]').filter({hasText: target.title}).waitFor()
      return target.id
    },
    run: id => session.gesture(() => page.keyboard.press('Enter'), {shown: showsRows, arg: JSON.stringify({id, rows: PAGE_ROWS})}),
  })
  await run({
    id: 'command-palette', what: 'Press the command palette shortcut', reps: 2,
    prepare: () => page.keyboard.press('Escape'),
    run: () => session.gesture(() => page.keyboard.press('ControlOrMeta+k'), {shown: () => document.querySelector('[cmdk-item]')}),
  })
  if (results.some(result => /quick-find|palette/.test(result.id))) await page.keyboard.press('Escape')

  await run({
    id: 'open-hub', what: 'Open the page with the most backlinks after a reload', reps: 2, warmup: 0,
    prepare: reload,
    run: () => goTo(session, manifest.hubLarge, 1 + SCREEN_ENTRIES),
  })
  await run({
    id: 'open-long', what: 'Open a 1500-block page after a reload', reps: 1, warmup: 0,
    prepare: reload,
    run: () => goTo(session, manifest.longPage, SCREEN_ROWS),
  })
  const scrollThrough = async (): Promise<void> => {
    const pane = page.locator('[data-panel-active="true"] [data-panel-scrollport]')
    await pane.hover()
    const position = () => pane.evaluate(el => [el.scrollTop + el.clientHeight, el.scrollHeight])
    for (let [bottom, height] = await position(); bottom < height - 1; [bottom, height] = await position()) {
      await page.mouse.wheel(0, 800)
      await page.waitForFunction(from => {
        const el = document.querySelector('[data-panel-active="true"] [data-panel-scrollport]')!
        return el.scrollTop + el.clientHeight > from
      }, bottom)
    }
  }
  let scrolled = false
  await run({
    id: 'scroll-long', what: 'Scroll the 1500-block page from top to bottom after a reload', reps: 1, warmup: 0,
    prepare: async () => {
      await reload()
      await goTo(session, manifest.longPage, SCREEN_ROWS)
    },
    run: async () => {
      await scrollThrough()
      scrolled = true
    },
  })
  await run({
    id: 'reopen-long-scrolled', what: 'Open the 1500-block page again after having scrolled through it', reps: 1, warmup: 0,
    prepare: async () => {
      if (!scrolled) {
        await goTo(session, manifest.longPage, SCREEN_ROWS)
        await scrollThrough()
        scrolled = true
      }
      await goTo(session, manifest.page, PAGE_ROWS)
      await page.waitForTimeout(HANDLES_COLLECTED_MS)
    },
    run: () => goTo(session, manifest.longPage, SCREEN_ROWS),
  })
  await run({
    id: 'tour', what: `Visit the same ${TOUR_PAGES} pages again, daily notes among them`, reps: 1,
    probes: [new LeftBehind(session)],
    run: async () => {
      for (const {id, rows} of tour) await goTo(session, id, rows)
    },
  })
  return results
})

export default suite

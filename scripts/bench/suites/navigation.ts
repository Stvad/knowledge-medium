/** Moving around the app: opening pages, going back, a second panel, quick find,
 *  the command palette, scrolling, and what a long session of it leaves behind.
 *
 *  `paintMs` runs until the target's own rows are on screen, not only its title;
 *  `waves` is how many times the gesture had to wait for a read before it knew
 *  the next one to send. */

import {BrowserProbe} from '../browser/browserProbe.js'
import {showsGroupedBacklinks, showsPage, withSession, type BenchSession} from '../browser/session.js'
import {dropUnheldHandles} from '../core/handles.js'
import type {MeasureOptions, Probe} from '../core/measure.js'
import type {Suite} from '../core/suite.js'
import {ReadTimeline} from './navigation/readTimeline.js'

/** Rows of a unit page, its title included. */
const PAGE_ROWS = 25
/** Rows of the long page that fill the screen. */
const SCREEN_ROWS = 25
/** A title and the first backlink: all some days of the smallest graph have. */
const BACKLINK_ROWS = 2
const TOUR_PAGES = 30
const TOUR_DAYS = 4
/** About a mid-range phone, against a desktop. */
const SLOW_CPU = 4

/** What opening a page asks for repeats; which of those reads share a statement,
 *  or find a row another one just cached, does not. */
const asked = (count: string): boolean => /^(query\..*|handles\.loaderRuns|mountedRows|elements|txs|txStatements)$/.test(count)

/** The counts of a first or later open of the typical page that repeat; the
 *  rest follow the frames, as under `filling` below. */
const repeatingOnOpen = (count: string): boolean =>
  /^(childrenListedTwice|query\.(backlinks\.forBlock|core\.subtree|core\.aliasClaimants)|handles\.handlesWalked|db\.(execute|getOptional))$/.test(count)

/** Every unit page but the one the app starts on. */
const unitPages = ({page, manifest}: BenchSession): Promise<{id: string; title: string}[]> =>
  page.evaluate(not => window.__omniliner!.repo!.db.getAll<{id: string; title: string}>(
    `SELECT id, content AS title FROM blocks WHERE workspace_id = ? AND parent_id IS NULL AND deleted = 0
       AND content LIKE 'Topic-%' AND id <> ? ORDER BY content`, [window.__omniliner!.repo!.activeWorkspaceId, not]), manifest.page)

/** Rows shown before the gesture whose elements are gone after it, for one that
 *  leaves their page open. */
const rowsReplaced = ({page}: BenchSession): Probe => ({
  start: () => page.evaluate(() => {
    (window as unknown as {__benchRows: Element[]}).__benchRows = [...document.querySelectorAll('[data-block-shell][data-block-id]')]
  }),
  stop: async () => ({
    rowsReplaced: await page.evaluate(() => (window as unknown as {__benchRows: Element[]}).__benchRows.filter(row => !row.isConnected).length),
  }),
})

/** Whether a click reached the row it was aimed at, which depends on what the
 *  frame under it still covers. */
const clicksLost = ({page}: BenchSession): Probe => {
  let lost = 0
  return {
    start: () => page.evaluate(() => {
      const heard = window as unknown as {__benchClicks: Element[]}
      if (!heard.__benchClicks) addEventListener('pointerdown', event => heard.__benchClicks.push(event.target as Element), {capture: true})
      heard.__benchClicks = []
    }),
    stop: async () => {
      const onRow = await page.evaluate(() =>
        (window as unknown as {__benchClicks: Element[]}).__benchClicks.map(target => target.closest('[data-block-shell]') !== null))
      if (onRow.length !== 1) throw new Error(`Expected one click, heard ${onRow.length}`)
      lost = onRow[0] ? 0 : 1
      return {}
    },
    gauges: () => ({clicksLost: lost}),
  }
}

/** What stays behind once a tour of the pages is over, as the change from the
 *  tour before it: a leak grows on every one. */
const leftBehind = (session: BenchSession): Probe => {
  let before: Record<string, number> | undefined
  let held: Record<string, number> = {}
  const read = async (): Promise<Record<string, number>> => {
    await session.onHandles(dropUnheldHandles)
    const {heapMb, domNodes, listeners} = await session.retained()
    const {handleCount, totalDeps} = await session.page.evaluate(() => window.__omniliner!.repo!.metrics().handleStoreInventory)
    const counts = {domNodes, listeners, handles: handleCount, handleDeps: totalDeps}
    held = {heapMb, ...counts}
    return counts
  }
  return {
    start: async () => { before ??= await read() },
    stop: async () => {
      const [then, now] = [before!, await read()]
      before = now
      return Object.fromEntries(Object.entries(now).map(([name, value]) => [`${name}Left`, value - then[name]]))
    },
    // The totals, so a zero change is not read as nothing counted.
    gauges: () => held,
  }
}

const navigation: Suite = ({blocks, run: measured, wanted}) => withSession(blocks, async session => {
  const {page, cdp, manifest} = session
  const probe = new BrowserProbe(session)
  const opening = [probe, new ReadTimeline(session)]
  const units = await unitPages(session)
  let opened = 0
  /** A unit page the session has not opened. */
  const fresh = (): {id: string; title: string} => {
    const unit = units[opened++]
    if (!unit) throw new Error(`The graph has only ${units.length} unit pages`)
    return unit
  }
  const run = <T>(options: Omit<MeasureOptions<T>, 'settle'>): Promise<boolean> =>
    measured({reps: 2, warmup: 1, settle: () => session.quiet(), probes: [probe], ...options})

  /** Leaves whatever a case left open: one panel, on the ordinary page. */
  const backToStart = async (): Promise<void> => {
    for (const close = page.getByRole('button', {name: 'Close panel'}).last(); await close.count() > 0;) {
      await close.click()
      await session.quiet()
    }
    await session.navigate(manifest.page, {rows: PAGE_ROWS})
  }

  // These come first and once each: only the first visit since the app was
  // loaded finds nothing cached.
  const cold = {reps: 1, warmup: 0}
  // How many rows mount, and which of their reads share a statement, follows
  // the frames in which a page of rows as yet unmeasured fills the screen.
  const filling = {...cold, steady: () => false}
  const typical = {...cold, steady: repeatingOnOpen, probes: opening}
  await run({
    ...typical, id: 'open-typical', what: 'Open a page of 100 notes, with links, todos and comments, for the first time',
    run: () => session.navigate(manifest.typicalPage, {rows: SCREEN_ROWS}),
  })
  await run({
    ...filling, probes: opening, id: 'open-hub', what: 'Open the page with the most backlinks for the first time',
    run: () => session.navigate(manifest.hubLarge, {rows: BACKLINK_ROWS}),
  })
  await run({
    ...filling, id: 'open-long', what: 'Open a 1500-block page for the first time',
    run: () => session.navigate(manifest.longPage, {rows: SCREEN_ROWS}),
  })
  if (wanted('scroll-long', 'reopen-long-scrolled')) {
    await session.navigate(manifest.longPage, {rows: SCREEN_ROWS})
    await session.quiet()
    const scrolled = await run({
      ...filling, id: 'scroll-long', what: 'Scroll the 1500-block page from top to bottom for the first time',
      run: () => session.scrollToEnd(),
      landed: () => page.evaluate(() => !document.querySelector('[data-panel-active="true"] [data-lazy-block-id]')),
    })
    if (!scrolled) await session.scrollToEnd()
    await session.navigate(manifest.page, {rows: PAGE_ROWS})
    await run({
      ...filling, id: 'reopen-long-scrolled', what: 'Open the 1500-block page again after having scrolled through it',
      run: () => session.navigate(manifest.longPage, {rows: SCREEN_ROWS}),
    })
  }

  /** On the ordinary page, long enough after the typical one was left that the
   *  app has let go of what it held for it. */
  const typicalForgotten = async (): Promise<void> => {
    await session.navigate(manifest.page, {rows: PAGE_ROWS})
    await session.quiet()
    await session.onHandles(dropUnheldHandles)
  }
  const openTypical = (): Promise<number> => session.navigate(manifest.typicalPage, {rows: SCREEN_ROWS})
  await run({
    ...typical, warmup: 1, reps: 3, id: 'open-typical-again',
    what: 'Open the page of 100 notes again, visited before in this session and left a while ago',
    prepare: typicalForgotten, run: openTypical,
  })
  await run({
    ...typical, warmup: 1, reps: 2, id: 'open-typical-slow-cpu',
    what: `Open it, visited before in this session, with the main thread slowed ${SLOW_CPU} times`,
    prepare: async () => {
      await typicalForgotten()
      await cdp.send('Emulation.setCPUThrottlingRate', {rate: SLOW_CPU})
    },
    run: openTypical,
    landed: async () => {
      await cdp.send('Emulation.setCPUThrottlingRate', {rate: 1})
      return session.shows(manifest.typicalPage, SCREEN_ROWS)
    },
  })
  await run({
    steady: asked, probes: [probe, new ReadTimeline(session, true)], id: 'back-typical', what: 'Press Back to the page of 100 notes, left a moment ago',
    prepare: async () => {
      await openTypical()
      await session.quiet()
      await session.navigate(manifest.hubSmall)
    },
    run: () => session.gesture(
      () => page.locator('[data-panel-active="true"]').getByRole('button', {name: 'Back', exact: true}).click(),
      showsPage(manifest.typicalPage, SCREEN_ROWS)),
  })

  await run({
    steady: asked, probes: opening, id: 'open-page', what: 'Open an ordinary page for the first time',
    prepare: () => fresh().id,
    run: id => session.navigate(id, {rows: PAGE_ROWS}),
  })
  await run({
    // The scroll position of the page left is stored on a timer, during this or not.
    steady: count => asked(count) && !count.startsWith('tx'), probes: opening, id: 'open-daily-note', what: 'Open a journal day for the first time, with its backlinks grouped',
    // Days with notes of their own. The last ones are for the tour.
    prepare: rep => manifest.days.at(-1 - TOUR_DAYS - rep)![1],
    run: async id => {
      await session.navigate(id, {until: showsGroupedBacklinks(id)})
    },
    landed: id => session.holds(showsGroupedBacklinks(id)),
  })
  await run({
    steady: asked, id: 'back', what: 'Press Back to a page left a moment ago',
    prepare: async () => {
      await session.navigate(manifest.page, {rows: PAGE_ROWS})
      await session.quiet()
      await session.navigate(manifest.hubSmall)
    },
    run: () => session.gesture(
      () => page.locator('[data-panel-active="true"]').getByRole('button', {name: 'Back', exact: true}).click(),
      showsPage(manifest.page, PAGE_ROWS)),
  })
  const split = await run({
    steady: count => /^(mountedRows|elements|rowsReplaced)$/.test(count), id: 'second-panel', what: 'Open an ordinary page in a second panel',
    probes: [probe, rowsReplaced(session)],
    prepare: async () => {
      await backToStart()
      return fresh().id
    },
    run: id => session.navigate(id, {rows: PAGE_ROWS, target: 'new-panel'}),
  })
  if (split) await backToStart()

  const quickFind = page.locator('[data-quick-find-input]')
  const openQuickFind = async (text: string): Promise<void> => {
    if (!await quickFind.count()) await page.keyboard.press('ControlOrMeta+p')
    await quickFind.fill(text)
  }
  await run({
    id: 'quick-find-open', what: 'Press the quick find shortcut',
    prepare: () => page.keyboard.press('Escape'),
    run: () => session.gesture(() => page.keyboard.press('ControlOrMeta+p'),
      {shown: () => document.activeElement?.matches('[data-quick-find-input]')}),
  })
  await run({
    id: 'quick-find-type', what: 'Type a page title into quick find, up to its results',
    prepare: async () => {
      await openQuickFind('')
      return fresh().title
    },
    run: title => session.gesture(() => page.keyboard.type(title), {
      shown: text => [...document.querySelectorAll('[data-quick-find-item]')].some(item => item.textContent.startsWith(text)),
      arg: title,
    }),
  })
  await run({
    steady: asked, id: 'quick-find-select', what: 'Press Enter on a quick find result, up to the page it opens',
    prepare: async () => {
      const {id, title} = fresh()
      await openQuickFind(title)
      await page.locator('[data-quick-find-item][data-selected="true"]').filter({hasText: title}).waitFor()
      return id
    },
    run: id => session.gesture(() => page.keyboard.press('Enter'), showsPage(id, PAGE_ROWS)),
  })
  await page.keyboard.press('Escape')
  await session.navigate(manifest.page, {rows: PAGE_ROWS})
  await run({
    id: 'command-palette', what: 'Press the command palette shortcut with a block focused',
    // What it lists depends on where the focus is.
    prepare: async () => {
      await page.keyboard.press('Escape')
      await session.edit(manifest.pageChild)
      await page.keyboard.press('Escape')
    },
    run: () => session.gesture(() => page.keyboard.press('ControlOrMeta+k'), {shown: () => document.querySelector('[cmdk-item]')}),
  })
  await page.keyboard.press('Escape')

  await run({
    steady: asked, id: 'click-after-open', what: 'Click a row as soon as the page showing it is painted',
    probes: [probe, clicksLost(session)],
    prepare: () => fresh().id,
    run: async id => {
      await session.navigate(id, {rows: PAGE_ROWS})
      const {x, y} = (await page.locator('[data-panel-active="true"] .block-content').nth(4).boundingBox())!
      await page.mouse.click(x + 2, y + 8)
    },
  })

  const tour = [
    ...manifest.days.slice(-TOUR_DAYS).map(([, id]) => ({id, rows: BACKLINK_ROWS})),
    {id: manifest.hubLarge, rows: BACKLINK_ROWS},
    ...units.slice(5 - TOUR_PAGES).map(({id}) => ({id, rows: PAGE_ROWS})),
  ]
  await run({
    id: 'tour', what: `Visit the same ${tour.length} pages again, daily notes among them`, reps: 1,
    probes: [leftBehind(session)],
    run: async () => {
      for (const {id, rows} of tour) await session.navigate(id, {rows})
    },
  })
})

export default navigation

/**
 * What the outline does for one keyboard gesture while a block is being edited:
 * the real keys, in the built app.
 *
 * `page` is an ordinary page and runs every gesture. `long` is the 1500-block
 * page as it opens and `scrolled` the same page once scrolled through, which
 * leaves its rows mounted; they run the gestures whose work grows with the rows
 * on screen (`rowsMounted`). A gesture in one block should leave every other
 * row unrendered, so `otherRows` names a subscription wider than the row it
 * serves.
 */

import type {Page} from 'playwright'
import {measure} from '../core/measure.js'
import type {CaseResult} from '../core/report.js'
import type {Suite} from '../core/suite.js'
import {BrowserProbe} from '../browser/browserProbe.js'
import {withSession} from '../browser/session.js'
import {RowRenderProbe} from './editing/rowRenders.js'

/** The first visit to a row and the second. The report shows the larger count of
 *  the two, and both under `varied`. */
const MAX_REPS = 2
/** Short enough that a click in the middle of the row lands past its end. */
const ROW_TEXT = 'A row being edited'
const TYPED = 'the quick brown fox jumps over'
const ROWS_DOWN = 20
const SCROLL_STEP_PX = 900

interface Gesture<T> {
  id: string
  what: string
  prepare: (rep: number) => Promise<T>
  /** The blocks the gesture is about. */
  subjects: (prepared: T) => readonly string[]
  act: (prepared: T, page: Page) => Promise<unknown>
  /** Whether its result is in the DOM; see `GestureOptions.shown`. */
  shown: (arg: string) => unknown
  arg: (prepared: T) => string
}

const editingBlock = (id: string): unknown =>
  document.activeElement?.closest('.cm-editor')
  && document.activeElement.closest('[data-block-shell]')?.getAttribute('data-block-id') === id

const editingAnother = (id: string): unknown => {
  const now = document.activeElement?.closest('.cm-editor')?.closest('[data-block-shell]')?.getAttribute('data-block-id')
  return now && now !== id
}

const editorEndsWith = (text: string): unknown =>
  document.activeElement?.closest('.cm-content')?.textContent?.endsWith(text)

const focusedBlock = (id: string): unknown =>
  document.querySelector('[data-panel-active="true"] [data-block-focused="true"]')?.getAttribute('data-block-id') === id

/** `arg` is `child>parent`: the row draws inside that parent's. */
const drawnUnder = (arg: string): unknown => {
  const [child, parent] = arg.split('>')
  return document.querySelector(`[data-panel-active="true"] [data-block-shell][data-block-id="${child}"]`)
    ?.parentElement?.closest('[data-block-shell]')?.getAttribute('data-block-id') === parent
}

const drawn = (id: string): unknown => document.querySelector(`[data-panel-active="true"] [data-block-id="${id}"]`)
const notDrawn = (id: string): unknown => !document.querySelector(`[data-panel-active="true"] [data-block-id="${id}"]`)

/** `arg` is `id:checked`. */
const checkbox = (arg: string): unknown => {
  const [id, checked] = arg.split(':')
  const box = document.querySelector<HTMLInputElement>(`[data-panel-active="true"] [data-block-shell][data-block-id="${id}"] input[type=checkbox]`)
  return box && String(box.checked) === checked
}

const completionOffers = (text: string): unknown =>
  document.querySelector('.cm-tooltip-autocomplete li')?.textContent?.includes(text)

const editing: Suite = ({blocks, reps, only, explain}) => withSession(blocks, async session => {
  const {page, manifest} = session
  const probe = new BrowserProbe(session)
  const rowProbe = await RowRenderProbe.install(session)
  const cases: CaseResult[] = []
  const caseId = (id: string) => `editing/${id}`

  const gesture = async <T>({id, what, prepare, subjects, act, shown, arg}: Gesture<T>): Promise<void> => {
    if (!only(caseId(id))) return
    cases.push(await measure<T>({
      id: caseId(id), what, reps: Math.min(reps, MAX_REPS), warmup: 0, probes: [probe, rowProbe],
      prepare: async rep => {
        const prepared = await prepare(rep)
        rowProbe.subjects = subjects(prepared)
        return prepared
      },
      run: prepared => session.gesture(() => act(prepared, page), {shown, arg: arg(prepared)}),
      settle: () => session.quiet(),
    }))
    explain(caseId(id), probe, rowProbe.notes())
  }

  /** The page's rows in document order, and those of them whose text has no
   *  link: a click there can only edit. */
  const open = async (pageId: string) => {
    await session.navigate(pageId)
    await session.quiet()
    return page.evaluate(() => {
      const shells = [...document.querySelectorAll('[data-panel-active="true"] [data-block-shell][data-block-id]')].slice(1)
      const idOf = (shell: Element) => shell.getAttribute('data-block-id')!
      return {
        rows: shells.map(idOf),
        plain: shells.filter(shell => !shell.querySelector('.block-content')?.querySelector('a, button')).map(idOf),
      }
    })
  }

  /** Puts the caret at the end of `id`, whose text it resets. */
  const caretAtEnd = async (id: string) => {
    await page.evaluate(([blockId, text]) => window.__omniliner!.repo!.block(blockId).setContent(text), [id, ROW_TEXT] as const)
    await session.edit(id)
  }

  const setCollapsed = (id: string, value: boolean) => page.evaluate(async ([blockId, collapsed]) => {
    const {isCollapsedProp} = await window.__bench.module<typeof import('@/data/properties.js')>('data/properties')
    await window.__omniliner!.repo!.block(blockId).set(isCollapsedProp, collapsed)
  }, [id, value] as const)

  const setTodo = (id: string, status: 'none' | 'open') => page.evaluate(async ([blockId, wanted]) => {
    const {cycleTodoState} = await window.__bench.module<typeof import('@/plugins/todo/actions.js')>('plugins/todo/actions')
    const {TODO_TYPE, statusProp} = await window.__bench.module<typeof import('@/plugins/todo/schema.js')>('plugins/todo/schema')
    const {typesProp} = await window.__bench.module<typeof import('@/data/properties.js')>('data/properties')
    const block = window.__omniliner!.repo!.block(blockId)
    const now = () => block.peekProperty(typesProp)?.includes(TODO_TYPE) ? block.peekProperty(statusProp) : 'none'
    for (let i = 0; i < 3 && now() !== wanted; i++) await cycleTodoState(block)
  }, [id, status] as const)

  const setVim = (enabled: boolean) => page.evaluate(async on => {
    const {getPluginPrefsBlock} = await window.__bench.module<typeof import('@/data/stateBlocks.js')>('data/stateBlocks')
    const {extensionsOverridesProp, extensionsPrefsType} =
      await window.__bench.module<typeof import('@/plugins/extensions-settings/config.js')>('plugins/extensions-settings/config')
    const repo = window.__omniliner!.repo!
    const prefs = await getPluginPrefsBlock(repo, repo.activeWorkspaceId!, repo.user, extensionsPrefsType)
    await prefs.set(extensionsOverridesProp, current => new Map(current).set('system:vim-normal-mode', on))
  }, enabled).then(() => session.quiet())

  /** Presses ArrowDown until each of `next` in turn has the focus. A press made
   *  before the row it leaves has registered its shortcuts is lost, so each
   *  waits for the page to be idle. */
  const arrowDown = async (next: readonly string[], hasFocus: (id: string) => unknown) => {
    for (const id of next) {
      await page.keyboard.press('ArrowDown')
      await page.waitForFunction(hasFocus, id)
      await page.evaluate(() => new Promise(resolve => requestIdleCallback(resolve)))
    }
  }

  const type = (arm: string, row: string) => gesture({
    id: `${arm}/type-30`,
    what: `Type ${TYPED.length} characters without a pause, then let the save land`,
    prepare: () => caretAtEnd(row), subjects: () => [row],
    act: () => page.keyboard.type(TYPED), shown: editorEndsWith, arg: () => TYPED,
  })

  const clickNewRow = (arm: string, [row, ...fresh]: readonly string[]) => gesture({
    id: `${arm}/click-new-row`,
    what: 'Click into a row not visited before, while another one is being edited',
    prepare: async rep => {
      await caretAtEnd(row)
      return fresh[rep]
    },
    subjects: next => [row, next],
    act: next => session.row(next).locator('.block-content').first().click(), shown: editingBlock, arg: next => next,
  })

  const enter = async (arm: string, row: string) => {
    if (!only(caseId(`${arm}/enter`))) return
    const undo = () => page.evaluate(() => window.__omniliner!.repo!.undo())
    let split = false
    await gesture({
      id: `${arm}/enter`,
      what: 'Enter at the end of a row: a new row below, being edited',
      prepare: async () => {
        if (split) await undo()
        split = true
        await caretAtEnd(row)
      },
      subjects: () => [row],
      act: () => page.keyboard.press('Enter'), shown: editingAnother, arg: () => row,
    })
    await undo()
  }

  const measurePage = async () => {
    const arm = 'page'
    const {rows, plain} = await open(manifest.page)
    const section = rows[0]
    // A plain row with a sibling above it to go under, and another to come from.
    const [row, other] = plain.filter(id => rows.indexOf(id) > 1)
    const above = rows[rows.indexOf(row) - 1]
    const inRow = {subjects: () => [row], prepare: () => caretAtEnd(row)}

    await type(arm, row)
    await gesture({
      ...inRow, id: `${arm}/type-10-slowly`,
      what: 'Type 10 characters 200 ms apart, so the caret is stored after each and the text once',
      act: () => page.keyboard.type(TYPED.slice(0, 10), {delay: 200}), shown: editorEndsWith, arg: () => TYPED.slice(0, 10),
    })
    await gesture({
      id: `${arm}/click-another-row`,
      what: 'Click into a row visited before, while another one is being edited',
      prepare: async () => {
        await caretAtEnd(row)
        await caretAtEnd(other)
      },
      subjects: () => [row, other],
      act: () => session.row(row).locator('.block-content').first().click(), shown: editingBlock, arg: () => row,
    })
    await enter(arm, row)
    await gesture({
      ...inRow, id: `${arm}/tab`,
      what: 'Tab: the row being edited goes under the one above it',
      prepare: async () => {
        await caretAtEnd(row)
        if (await page.evaluate(drawnUnder, `${row}>${above}`)) await page.keyboard.press('Shift+Tab')
      },
      act: () => page.keyboard.press('Tab'), shown: drawnUnder, arg: () => `${row}>${above}`,
    })
    await gesture({
      ...inRow, id: `${arm}/shift-tab`,
      what: 'Shift-Tab: and back out',
      prepare: async () => {
        await caretAtEnd(row)
        if (await page.evaluate(drawnUnder, `${row}>${section}`)) await page.keyboard.press('Tab')
      },
      act: () => page.keyboard.press('Shift+Tab'), shown: drawnUnder, arg: () => `${row}>${section}`,
    })
    await gesture({
      ...inRow, id: `${arm}/todo-make`,
      what: 'Mod-Enter: the row being edited becomes a todo',
      prepare: async () => {
        await setTodo(row, 'none')
        await caretAtEnd(row)
      },
      act: () => page.keyboard.press('ControlOrMeta+Enter'), shown: checkbox, arg: () => `${row}:false`,
    })
    await gesture({
      ...inRow, id: `${arm}/todo-done`,
      what: 'Mod-Enter on an open todo: one property set',
      prepare: async () => {
        await setTodo(row, 'open')
        await caretAtEnd(row)
      },
      act: () => page.keyboard.press('ControlOrMeta+Enter'), shown: checkbox, arg: () => `${row}:true`,
    })
    await setTodo(row, 'none')
    const inSection = (collapsed: boolean) => ({
      subjects: () => [section],
      prepare: async () => {
        await setCollapsed(section, collapsed)
        await caretAtEnd(section)
      },
      arg: () => row,
    })
    await gesture({
      ...inSection(false), id: `${arm}/collapse`,
      what: 'Mod-Up: collapse the section being edited',
      act: () => page.keyboard.press('ControlOrMeta+ArrowUp'), shown: notDrawn,
    })
    await gesture({
      ...inSection(true), id: `${arm}/expand`,
      what: 'Mod-Down: expand it again',
      act: () => page.keyboard.press('ControlOrMeta+ArrowDown'), shown: drawn,
    })
    await gesture({
      ...inRow, id: `${arm}/link-autocomplete`,
      what: 'Type [[Topic-1 at 100 ms a key and wait for the offered pages',
      act: () => page.keyboard.type(' [[Topic-1', {delay: 100}), shown: completionOffers, arg: () => 'Topic-1',
    })
    const down = rows.slice(rows.indexOf(row), rows.indexOf(row) + ROWS_DOWN + 1)
    await gesture({
      id: `${arm}/arrow-down-20`,
      what: `Arrow down through ${ROWS_DOWN} rows in edit mode, each press once the last one landed`,
      prepare: () => caretAtEnd(row), subjects: () => down,
      act: () => arrowDown(down.slice(1), editingBlock),
      shown: editingBlock, arg: () => down[ROWS_DOWN],
    })
  }

  const measureLong = async () => {
    const {plain} = await open(manifest.longPage)
    const [row, ...fresh] = plain.slice(1)
    await type('long', row)
    await clickNewRow('long', [row, ...fresh])
    await enter('long', row)
    if (only(caseId('long/vim-down-20'))) {
      await setVim(true)
      const {rows} = await open(manifest.longPage)
      const down = rows.slice(rows.indexOf(row), rows.indexOf(row) + ROWS_DOWN + 1)
      await gesture({
        id: 'long/vim-down-20',
        what: `Arrow down through ${ROWS_DOWN} rows in vim normal mode, each press once the last one landed`,
        prepare: () => session.row(row).locator('.block-content').first().click(),
        subjects: () => down,
        act: () => arrowDown(down.slice(1), focusedBlock),
        shown: focusedBlock, arg: () => down[ROWS_DOWN],
      })
      await setVim(false)
    }
  }

  const measureScrolled = async () => {
    const {plain} = await open(manifest.longPage)
    const top = () => page.evaluate(() =>
      document.querySelector('[data-panel-active="true"] [data-block-shell][data-block-id]')!.getBoundingClientRect().top)
    await page.mouse.move(640, 500)
    for (let from = Infinity, at = await top(); at < from; from = at, at = await top()) {
      await page.mouse.wheel(0, SCROLL_STEP_PX)
      await page.waitForTimeout(80)
    }
    await page.mouse.wheel(0, -1e6)
    await session.quiet()
    // The long arm's rows are visited by now; these are further down.
    const [row, ...fresh] = plain.slice(8)
    await type('scrolled', row)
    await clickNewRow('scrolled', [row, ...fresh])
    await enter('scrolled', row)
  }

  const arms = {page: measurePage, long: measureLong, scrolled: measureScrolled}
  const ids = ['type-30', 'type-10-slowly', 'click-another-row', 'click-new-row', 'enter', 'tab', 'shift-tab', 'todo-make',
    'todo-done', 'collapse', 'expand', 'link-autocomplete', 'arrow-down-20', 'vim-down-20']
  for (const [arm, run] of Object.entries(arms)) {
    if (ids.some(id => only(caseId(`${arm}/${id}`)))) await run()
  }
  return cases
})

export default editing

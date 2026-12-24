/**
 * What the outline does for one keyboard gesture while a block is being edited:
 * the real keys, in the built app.
 *
 * `page` is an ordinary page and runs every gesture, `vim` the same page in
 * vim's normal mode. `scrolled` is the 1500-block page once scrolled through,
 * which leaves its rows mounted; it runs the gestures whose work grows with the
 * rows on screen (`mountedRows`). A gesture in one block should leave every
 * other row unrendered, so `otherRows` names a subscription wider than the row
 * it serves.
 *
 * `@first` is a gesture's first time since the app was loaded and `@again` the
 * second, when what it needs is cached. A gesture whose counts vary by itself
 * has no `@again`.
 */

import type {Page} from 'playwright'
import type {Suite} from '../core/suite.js'
import {BrowserProbe} from '../browser/browserProbe.js'
import {editingBlock, withSession, type GestureOptions} from '../browser/session.js'
import {RowRenderProbe} from './editing/rowRenders.js'

/** Short enough that a click in the middle of the row lands past its end. */
const ROW_TEXT = 'A row being edited'
const TYPED = 'the quick brown fox jumps over'
const ROWS_DOWN = 20

interface Gesture {
  what: string
  /** `visit` counts the times the gesture was made before. */
  prepare: (visit: number) => Promise<unknown>
  /** The blocks the gesture is about, once prepared. */
  subjects: () => readonly string[]
  act: (page: Page) => Promise<unknown>
  /** Whether its result is in the DOM; see `GestureOptions.shown`. */
  shown: GestureOptions['shown']
  arg: () => string
  /** The block that has the caret afterwards, where `shown` does not say. */
  caret?: () => string
  /** Undoes the last repetition. */
  after?: () => Promise<unknown>
  /** See `MeasureOptions.steady`. */
  steady?: (count: string) => boolean
}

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

/** For a gesture that takes longer than the editor waits before it stores text
 *  or caret: how many saves it makes, and what each reads again, varies. The
 *  rows it touches do not. */
const onScreen = (count: string): boolean => /^(otherRows|mountedRows|documentListens)$/.test(count)

const editing: Suite = ({blocks, run, wanted}) => withSession(blocks, async session => {
  const {page, manifest} = session
  const probe = new BrowserProbe(session)
  const rowProbe = await RowRenderProbe.install(session)

  const measureGesture = async (id: string, {what, prepare, subjects, act, shown, arg, caret, after, steady}: Gesture): Promise<void> => {
    let visit = 0
    const options = {
      steady,
      probes: [probe, rowProbe],
      prepare: async () => {
        await prepare(visit++)
        rowProbe.subjects = subjects()
      },
      run: () => session.gesture(() => act(page), {shown, arg: arg()}),
      settle: () => session.quiet(),
      landed: async () => Boolean(await page.evaluate(shown, arg())) && (!caret || Boolean(await page.evaluate(editingBlock, caret()))),
    }
    const first = await run({...options, id: `${id}@first`, what: `${what}, the first time`, reps: 1, warmup: 0})
    const again = !steady && await run({...options, id: `${id}@again`, what, reps: 1, warmup: first ? 0 : 1})
    if (first || again) await after?.()
  }

  /** Measures the gestures `--case` picks among `cases`, on what `open` opened. */
  const measureOn = async <Opened>(
    name: string, open: () => Promise<Opened>, cases: Record<string, (opened: Opened) => Gesture>,
  ): Promise<void> => {
    const picked = Object.entries(cases).filter(([id]) => wanted(`${name}/${id}@first`, `${name}/${id}@again`))
    if (picked.length === 0) return
    const opened = await open()
    for (const [id, gesture] of picked) await measureGesture(`${name}/${id}`, gesture(opened))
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

  /** A gesture made with the caret at the end of `row`, which keeps it. */
  const inRow = (row: string) => ({subjects: () => [row], prepare: () => caretAtEnd(row), caret: () => row})

  const type = (row: string): Gesture => ({
    ...inRow(row),
    what: `Type ${TYPED.length} characters without a pause, then let the save land`,
    act: () => page.keyboard.type(TYPED), shown: editorEndsWith, arg: () => TYPED,
  })

  const enter = (row: string): Gesture => {
    const undo = () => page.evaluate(() => window.__omniliner!.repo!.undo())
    return {
      what: 'Enter at the end of a row: a new row below, being edited',
      prepare: async visit => {
        if (visit > 0) await undo()
        await caretAtEnd(row)
      },
      subjects: () => [row],
      act: () => page.keyboard.press('Enter'), shown: editingAnother, arg: () => row,
      after: undo,
    }
  }

  const openPage = async () => {
    const {rows, plain} = await open(manifest.page)
    // A plain row with a sibling above it to go under, and another to come from.
    const [row, other] = plain.filter(id => rows.indexOf(id) > 1)
    const at = rows.indexOf(row)
    return {section: rows[0], row, other, above: rows[at - 1], down: rows.slice(at, at + ROWS_DOWN + 1)}
  }
  await measureOn('page', openPage, {
    'type-30': ({row}) => type(row),
    'type-10-slowly': ({row}) => ({
      ...inRow(row),
      what: 'Type 10 characters 200 ms apart, so the caret is stored after each and the text once',
      act: () => page.keyboard.type(TYPED.slice(0, 10), {delay: 200}), shown: editorEndsWith, arg: () => TYPED.slice(0, 10),
      steady: onScreen,
    }),
    'click-another-row': ({row, other}) => ({
      what: 'Click into a row visited before, while another one is being edited',
      prepare: async () => {
        await caretAtEnd(row)
        await caretAtEnd(other)
      },
      subjects: () => [row, other],
      act: () => session.row(row).locator('.block-content').first().click(), shown: editingBlock, arg: () => row,
    }),
    enter: ({row}) => enter(row),
    tab: ({row, above}) => ({
      ...inRow(row),
      what: 'Tab: the row being edited goes under the one above it',
      prepare: async () => {
        await caretAtEnd(row)
        if (await page.evaluate(drawnUnder, `${row}>${above}`)) await page.keyboard.press('Shift+Tab')
      },
      act: () => page.keyboard.press('Tab'), shown: drawnUnder, arg: () => `${row}>${above}`,
    }),
    'shift-tab': ({row, section}) => ({
      ...inRow(row),
      what: 'Shift-Tab: and back out',
      prepare: async () => {
        await caretAtEnd(row)
        if (await page.evaluate(drawnUnder, `${row}>${section}`)) await page.keyboard.press('Tab')
      },
      act: () => page.keyboard.press('Shift+Tab'), shown: drawnUnder, arg: () => `${row}>${section}`,
    }),
    'todo-make': ({row}) => ({
      ...inRow(row),
      what: 'Mod-Enter: the row being edited becomes a todo',
      prepare: async () => {
        await setTodo(row, 'none')
        await caretAtEnd(row)
      },
      act: () => page.keyboard.press('ControlOrMeta+Enter'), shown: checkbox, arg: () => `${row}:false`,
      after: () => setTodo(row, 'none'),
    }),
    'todo-done': ({row}) => ({
      ...inRow(row),
      what: 'Mod-Enter on an open todo: one property set',
      prepare: async () => {
        await setTodo(row, 'open')
        await caretAtEnd(row)
      },
      act: () => page.keyboard.press('ControlOrMeta+Enter'), shown: checkbox, arg: () => `${row}:true`,
      after: () => setTodo(row, 'none'),
    }),
    collapse: ({row, section}) => ({
      ...inRow(section),
      what: 'Mod-Up: collapse the section being edited',
      prepare: async () => {
        await setCollapsed(section, false)
        await caretAtEnd(section)
      },
      act: () => page.keyboard.press('ControlOrMeta+ArrowUp'), shown: notDrawn, arg: () => row,
      after: () => setCollapsed(section, false),
    }),
    expand: ({row, section}) => ({
      ...inRow(section),
      what: 'Mod-Down: expand it again',
      prepare: async () => {
        await setCollapsed(section, true)
        await caretAtEnd(section)
      },
      act: () => page.keyboard.press('ControlOrMeta+ArrowDown'), shown: drawn, arg: () => row,
    }),
    'link-autocomplete': ({row}) => ({
      ...inRow(row),
      what: 'Type [[Topic-1 at 100 ms a key and wait for the offered pages',
      act: () => page.keyboard.type(' [[Topic-1', {delay: 100}), shown: completionOffers, arg: () => 'Topic-1',
      steady: () => false,
    }),
    'arrow-down-20': ({row, down}) => ({
      what: `Arrow down through ${ROWS_DOWN} rows in edit mode, each press once the last one landed`,
      prepare: () => caretAtEnd(row), subjects: () => down,
      act: () => arrowDown(down.slice(1), editingBlock), shown: editingBlock, arg: () => down[ROWS_DOWN],
      steady: onScreen,
    }),
  })

  await measureOn('vim', async () => {
    await setVim(true)
    return openPage()
  }, {
    'down-20': ({down}) => ({
      what: `Arrow down through ${ROWS_DOWN} rows in vim normal mode, each press once the last one landed`,
      prepare: () => session.row(down[0]).locator('.block-content').first().click(),
      subjects: () => down,
      act: () => arrowDown(down.slice(1), focusedBlock), shown: focusedBlock, arg: () => down[ROWS_DOWN],
      steady: onScreen,
      after: () => setVim(false),
    }),
  })

  let next = ''
  await measureOn('scrolled', async () => {
    const {plain: [, row, ...fresh]} = await open(manifest.longPage)
    await session.scrollToEnd()
    await page.mouse.wheel(0, -1e6)
    await session.quiet()
    return {row, fresh}
  }, {
    'type-30': ({row}) => ({...type(row), steady: onScreen}),
    'click-new-row': ({row, fresh}) => ({
      what: 'Click into a row not visited before, while another one is being edited',
      prepare: visit => {
        next = fresh[visit]
        return caretAtEnd(row)
      },
      subjects: () => [row, next],
      act: () => session.row(next).locator('.block-content').first().click(), shown: editingBlock, arg: () => next,
      steady: onScreen,
    }),
    enter: ({row}) => ({...enter(row), steady: onScreen}),
  })
})

export default editing

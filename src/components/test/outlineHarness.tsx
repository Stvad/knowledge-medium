/** A small outline drawn with real rows, real block editors and the default
 *  edit-mode actions, for tests that press keys while earlier writes are still
 *  in flight. Timers are faked while it is open, so a debounce fires only when
 *  the test says so. A file using it mocks `@/components/Login.tsx` to return
 *  `USER` of `blockEditorHarness`. */
import { Suspense } from 'react'
import { act, cleanup, render } from '@testing-library/react'
import { deleteCharBackward } from '@codemirror/commands'
import { EditorView } from '@codemirror/view'
import { expect, vi } from 'vitest'
import { ChangeScope } from '@/data/api'
import type { TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import type { Repo } from '@/data/repo'
import { focusBlock } from '@/data/properties'
import { outlineRenderScopeId } from '@/utils/renderScope'
import { resolveFacetRuntimeSync, type AppExtension } from '@/facets/facet'
import { AppRuntimeContextProvider } from '@/extensions/runtimeContext'
import { ActiveContextsProvider } from '@/shortcuts/ActiveContexts'
import { BlockContextProvider } from '@/context/block'
import { RepoContext, useRepo } from '@/context/repo'
import { useInEditMode } from '@/data/globalState'
import { useChildIds } from '@/hooks/block'
import { CodeMirrorContentRenderer } from '@/components/renderer/CodeMirrorContentRenderer'
import { getDefaultActions } from '@/shortcuts/defaultShortcuts'
import { ActionContextTypes, type ActionConfig, type ActionTrigger } from '@/shortcuts/types'
import { ignoreSelectionChange, USER } from './blockEditorHarness'

export const ROOT = 'root'
const WS = 'ws-1'
const PANEL = 'panel'
const SCOPE = outlineRenderScopeId(ROOT)

export const KEYS = {
  enter: 'split_block_cm',
  backspace: 'delete_empty_block_cm',
  delete: 'merge_next_block_cm',
  tab: 'edit.cm.indent_block',
  shiftTab: 'edit.cm.outdent_block',
  moveUp: 'move_block_up_cm',
  moveDown: 'move_block_down_cm',
} as const
export type Key = keyof typeof KEYS

export interface OutlineRow {
  id: string
  parentId: string
  content: string
}

function Row({id}: {id: string}) {
  const repo = useRepo()
  const inEditMode = useInEditMode(id)
  return (
    <div>
      <div data-row={id}>{inEditMode && <CodeMirrorContentRenderer block={repo.block(id)}/>}</div>
      <Rows parentId={id}/>
    </div>
  )
}

function Rows({parentId}: {parentId: string}) {
  const childIds = useChildIds(useRepo().block(parentId))
  return childIds.map(id => (
    <BlockContextProvider key={id} initialValue={{panelId: PANEL, renderScopeId: SCOPE, scopeRootId: ROOT}}>
      <Row id={id}/>
    </BlockContextProvider>
  ))
}

export interface OpenOutline {
  repo: Repo
  /** The editor on screen, if any, and the row it is in. */
  editor: () => {id: string; view: EditorView} | null
  /** Press `key` in the open editor. Resolves once the action is done; not
   *  awaiting it is how a test presses the next key early. */
  press: (key: Key, options?: {
    /** Delete the character before the caret unless the action prevents it, as
     *  the editor does with a Backspace. */
    orDelete?: boolean
  }) => Promise<void>
  /** Insert `text` at the caret, as typing does. */
  type: (text: string) => void
  paste: (text: string) => void
  caret: (offset: number) => void
  /** Queue a write no editor here made. Nothing happens if the row is gone by
   *  the time it runs. */
  writeElsewhere: (id: string, next: (content: string) => string) => void
  /** Take the write lock, so that every later write queues until `release`. */
  hold: () => void
  release: () => void
  /** Let `turns` event-loop turns pass. */
  turns: (turns: number) => Promise<void>
  debounce: () => void
  /** Release the lock, then run every queued write and timer. */
  settle: () => Promise<void>
  /** Whether a pressed key or a queued write has not finished. */
  busy: () => boolean
  /** What pressed keys and queued writes threw. */
  failures: readonly unknown[]
  /** Live rows below the root, in outline order. */
  rows: () => Promise<OutlineRow[]>
  unmount: () => void
  close: () => Promise<void>
}

/** Open an outline with one top-level row per entry of `contents`, ids `a`,
 *  `b`, … in order, editing `editing` with the caret at its start. */
export const openOutline = async (
  db: TestDb['db'],
  contents: readonly string[],
  editing: string,
  {extensions, idOf = ix => String.fromCharCode(97 + ix)}: {
    extensions?: AppExtension[]
    /** The id of each row, for a test that needs ids a reference can hold. */
    idOf?: (ix: number) => string
  } = {},
): Promise<OpenOutline> => {
  const stopIgnoring = ignoreSelectionChange()
  const {repo} = createTestRepo({db, user: USER, extensions})
  repo.setActiveWorkspaceId(WS)
  await repo.tx(async tx => {
    await tx.create({id: PANEL, workspaceId: WS, parentId: null, orderKey: 'a0', content: ''})
    await tx.create({id: ROOT, workspaceId: WS, parentId: null, orderKey: 'b0', content: 'Root'})
    for (const [ix, content] of contents.entries()) {
      await tx.create({id: idOf(ix), workspaceId: WS, parentId: ROOT, orderKey: `a${ix}`, content})
    }
  }, {scope: ChangeScope.BlockDefault, description: 'outline fixture'})
  repo.undoManager.clear()
  const panel = repo.block(PANEL)
  await focusBlock(panel, editing, {edit: true, renderScopeId: SCOPE, selection: {start: 0}})
  const actions = getDefaultActions({repo})
  const actionFor = (key: Key) => actions.find(
    (action): action is ActionConfig<typeof ActionContextTypes.EDIT_MODE_CM> =>
      action.id === KEYS[key] && action.context === ActionContextTypes.EDIT_MODE_CM)!

  const {unmount} = render(
    <RepoContext value={repo}>
      <AppRuntimeContextProvider value={resolveFacetRuntimeSync([])}>
        <ActiveContextsProvider>
          <Suspense fallback={null}><Rows parentId={ROOT}/></Suspense>
        </ActiveContextsProvider>
      </AppRuntimeContextProvider>
    </RepoContext>,
  )
  const editor = () => {
    const dom = document.querySelector<HTMLElement>('[data-row] .cm-editor')
    const view = dom && EditorView.findFromDOM(dom)
    return view ? {id: dom.closest<HTMLElement>('[data-row]')!.dataset.row!, view} : null
  }
  await vi.waitFor(() => expect(editor()).not.toBeNull())
  vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'Date']})

  const running = new Set<Promise<unknown>>()
  const failures: unknown[] = []
  const run = (work: Promise<unknown>) => {
    const tracked = work.then(() => {}, (error: unknown) => { failures.push(error) }).finally(() => { running.delete(tracked) })
    running.add(tracked)
  }
  let openLock: (() => void) | null = null
  const release = () => { openLock?.(); openLock = null }
  const fence = () => act(async () => { await repo.tx(async () => {}, {scope: ChangeScope.UiState, description: 'fence'}) })
  /** Wait out every pressed key and queued write. The faked clock keeps real
   *  time meanwhile: a key can be waiting on a timer (`withRowSlide` is, when no
   *  row is redrawn), and nothing else would fire it. */
  const finishRunning = async () => {
    const clock = setInterval(() => { vi.advanceTimersByTime(10) }, 10)
    try {
      await act(async () => { await Promise.all(running) })
    } finally {
      clearInterval(clock)
    }
  }
  const settle = async () => {
    release()
    // A finished key can leave a debounced save, which can leave a render.
    for (let round = 0; round < 3; round++) {
      await finishRunning()
      await fence()
      act(() => { vi.advanceTimersByTime(400) })
      await fence()
    }
  }

  return {
    repo,
    editor,
    press: (key, {orDelete = false} = {}) => {
      const open = editor()
      if (!open) return Promise.resolve()
      let pressed!: Promise<void>
      const preventDefault = vi.fn()
      act(() => {
        pressed = Promise.resolve(actionFor(key).handler(
          {block: repo.block(open.id), editorView: open.view, uiStateBlock: panel, scopeRootId: ROOT, renderScopeId: SCOPE},
          {preventDefault} as unknown as ActionTrigger,
        )).then(() => {})
        run(pressed)
        if (orDelete && !preventDefault.mock.calls.length) deleteCharBackward(open.view)
      })
      return pressed
    },
    type: text => {
      const view = editor()?.view
      if (!view) return
      act(() => { view.dispatch(view.state.replaceSelection(text)) })
    },
    paste: text => {
      const event = new Event('paste', {bubbles: true, cancelable: true})
      Object.defineProperty(event, 'clipboardData', {value: {getData: (type: string) => type === 'text/plain' ? text : ''}})
      act(() => { editor()?.view.contentDOM.dispatchEvent(event) })
    },
    caret: offset => { act(() => { editor()?.view.dispatch({selection: {anchor: offset}}) }) },
    writeElsewhere: (id, next) => {
      run(repo.tx(async tx => {
        const row = await tx.get(id)
        if (row && !row.deleted) await tx.update(id, {content: next(row.content)})
      }, {scope: ChangeScope.BlockDefault, description: 'write from elsewhere'}))
    },
    hold: () => {
      if (openLock) return
      const gate = new Promise<void>(resolve => { openLock = resolve })
      run(repo.tx(async tx => { await tx.get(ROOT); await gate }, {scope: ChangeScope.UiState, description: 'hold the write lock'}))
    },
    release,
    turns: async turns => {
      for (let turn = 0; turn < turns; turn++) await act(async () => { await new Promise(resolve => setImmediate(resolve)) })
    },
    debounce: () => { act(() => { vi.advanceTimersByTime(300) }) },
    settle,
    busy: () => running.size > 0,
    failures,
    rows: async () => {
      const rows = await db.getAll<{id: string; parent_id: string; content: string}>(
        'SELECT id, parent_id, content FROM blocks WHERE deleted = 0 AND workspace_id = ? ORDER BY order_key, id', [WS])
      const below = (parentId: string): OutlineRow[] => rows
        .filter(row => row.parent_id === parentId)
        .flatMap(row => [{id: row.id, parentId, content: row.content}, ...below(row.id)])
      return below(ROOT)
    },
    unmount,
    close: async () => {
      release()
      await finishRunning()
      vi.useRealTimers()
      cleanup()
      stopIgnoring()
      await repo.tx(async () => {}, {scope: ChangeScope.UiState})
    },
  }
}

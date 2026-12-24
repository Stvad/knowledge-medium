// @vitest-environment jsdom
// CodeMirror needs selectionchange delivered after its DOM update; happy-dom
// dispatches it synchronously from Selection.collapse.
/**
 * The text and caret of an open editor are stored on a debounce. Neither a
 * focus request nor a remount may put the editor back to what is stored.
 */
import { Suspense } from 'react'
import { act, cleanup, render } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { EditorView } from '@codemirror/view'
import { ChangeScope, type User } from '@/data/api'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import type { Repo } from '@/data/repo'
import { flushPendingEditorContent } from '@/data/pendingEditorContent'
import { editorSelection, focusBlock, isEditingProp, requestEditorFocus, setIsEditing } from '@/data/properties'
import { outlineRenderScopeId } from '@/utils/renderScope'
import { resolveFacetRuntimeSync } from '@/facets/facet'
import { AppRuntimeContextProvider } from '@/extensions/runtimeContext'
import { ActiveContextsProvider } from '@/shortcuts/ActiveContexts'
import { BlockContextProvider } from '@/context/block'
import { RepoContext, useRepo } from '@/context/repo'
import { useInEditMode } from '@/data/globalState'
import { BlockEditor } from '@/components/BlockEditor'
import { enterEditMode } from '@/shortcuts/blockActions'

const WS = 'ws-1'
const USER: User = {id: 'user-1', name: 'Alice'}
/** Panel rows are their own ui-state blocks, so the real globalState hooks read them. */
const PANELS = ['panel', 'other-panel']
const ROW = 'row'
const SCOPE = outlineRenderScopeId(ROW)

vi.mock('@/components/Login.tsx', () => ({useUser: () => USER}))

// The debounces never expire by themselves: everything typed stays unsaved
// until the editor flushes it.
vi.mock('lodash-es', async importOriginal => {
  const actual = await importOriginal<typeof import('lodash-es')>()
  return {...actual, debounce: (fn: (...args: unknown[]) => unknown) => actual.debounce(fn, 2 ** 30)}
})

function EditorWhileEditing({place}: {place: string}) {
  const repo = useRepo()
  // A new key is what moving the row to another parent does to its editor.
  return useInEditMode(ROW) && <BlockEditor key={place} block={repo.block(ROW)}/>
}

describe('an open editor against what is stored of it', () => {
  let sharedDb: TestDb
  let repo: Repo

  beforeAll(async () => {
    // jsdom has no layout; CodeMirror measures text through these.
    Object.assign(Range.prototype, {
      getClientRects: () => [],
      getBoundingClientRect: () => new DOMRect(),
    })
    sharedDb = await createTestDb()
  })
  afterAll(async () => { await sharedDb.cleanup() })

  beforeEach(async () => {
    // The deferred exit from edit mode after a blur never comes due.
    vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(0)
    await resetTestDb(sharedDb.db)
    repo = createTestRepo({db: sharedDb.db, user: USER}).repo
    repo.setActiveWorkspaceId(WS)
    await repo.tx(async tx => {
      for (const id of PANELS) await tx.create({id, workspaceId: WS, parentId: null, orderKey: 'a0', content: ''})
      await tx.create({id: ROW, workspaceId: WS, parentId: null, orderKey: 'b0', content: 'start'})
    }, {scope: ChangeScope.BlockDefault, description: 'live caret fixture'})
    for (const id of PANELS) {
      await focusBlock(repo.block(id), ROW, {edit: true, renderScopeId: SCOPE, selection: {start: 5}})
    }
  })

  afterEach(async () => {
    cleanup()
    await settled()
    vi.restoreAllMocks()
  })

  const tree = (place: string, panels: readonly string[]) => (
    <RepoContext value={repo}>
      <AppRuntimeContextProvider value={resolveFacetRuntimeSync([])}>
        <ActiveContextsProvider>
          <Suspense fallback={null}>
            {panels.map(panelId => (
              <BlockContextProvider key={panelId} initialValue={{panelId, renderScopeId: SCOPE}}>
                <div data-testid={panelId}><EditorWhileEditing place={place}/></div>
              </BlockContextProvider>
            ))}
          </Suspense>
        </ActiveContextsProvider>
      </AppRuntimeContextProvider>
    </RepoContext>
  )

  const editorIn = (panelId: string): EditorView => {
    const dom = document.querySelector(`[data-testid="${panelId}"] .cm-editor`)
    const view = dom instanceof HTMLElement ? EditorView.findFromDOM(dom) : null
    if (!view) throw new Error(`No editor in ${panelId}`)
    return view
  }

  const mount = async (panels: readonly string[] = ['panel']) => {
    const {rerender} = render(tree('here', panels))
    for (const id of panels) await vi.waitFor(() => editorIn(id))
    return {remount: () => {
      const outgoing = editorIn('panel')
      rerender(tree('there', panels))
      expect(editorIn('panel')).not.toBe(outgoing)
    }}
  }

  const type = (text: string) => act(() => {
    const view = editorIn('panel')
    view.dispatch(view.state.replaceSelection(text))
  })
  const caret = () => editorIn('panel').state.selection.main.head
  const text = () => editorIn('panel').state.doc.toString()
  const settled = () => act(() => repo.tx(async () => {}, {scope: ChangeScope.UiState, description: 'fence'}))

  const requestFocus = async (panelId: string) => {
    act(() => requestEditorFocus(repo.block(panelId)))
    await settled()
  }

  it('a focus request leaves the caret of an editor that has focus', async () => {
    await mount()
    type(' one')
    expect(editorIn('panel').hasFocus).toBe(true)
    // The stored caret is behind the live one, and names this block.
    await act(() => repo.block('panel').set(editorSelection, {blockId: ROW, start: 0}))
    await act(() => focusBlock(repo.block('panel'), ROW, {edit: true, renderScopeId: SCOPE, selection: {start: 0}}))

    await requestFocus('panel')

    expect(caret()).toBe('start one'.length)
  })

  it('a focus request returns focus with the caret where it was, not where it was last stored', async () => {
    await mount()
    type(' one')
    // Blur flushes the caret; what the tx has not committed yet is not stored.
    act(() => editorIn('panel').contentDOM.blur())
    await requestFocus('panel')
    expect(editorIn('panel').hasFocus).toBe(true)
    expect(caret()).toBe('start one'.length)
  })

  it('a focus request applies a placement stored for an editor without focus', async () => {
    await mount()
    type(' one')
    act(() => editorIn('panel').contentDOM.blur())
    await act(() => focusBlock(repo.block('panel'), ROW, {edit: true, renderScopeId: SCOPE, selection: {start: 2}}))

    await requestFocus('panel')

    expect(caret()).toBe(2)
  })

  it('a remounted editor has the text and caret of the outgoing one before its save lands', async () => {
    const {remount} = await mount()
    type(' one')
    expect(repo.block(ROW).peek()?.content).toBe('start')

    remount()
    expect([text(), caret()]).toEqual(['start one', 'start one'.length])

    // Typed while the outgoing editor's save is still on its way.
    type(' two')
    await settled()
    expect([text(), caret()]).toEqual(['start one two', 'start one two'.length])
    cleanup()
    await settled()
    expect(repo.block(ROW).peek()?.content).toBe('start one two')
  })

  it('a remounted editor has what was typed after a save that has landed', async () => {
    const {remount} = await mount()
    type(' one')
    flushPendingEditorContent()
    type(' two')
    await settled()
    expect(repo.block(ROW).peek()?.content).toBe('start one')

    remount()
    expect([text(), caret()]).toEqual(['start one two', 'start one two'.length])
  })

  it('a remounted editor is not put back by an earlier save that lands after it', async () => {
    const {remount} = await mount()
    type(' one')
    flushPendingEditorContent()
    // Holds the write lock between the save above and the outgoing editor's last one.
    let release = () => {}
    const held = new Promise<void>(resolve => { release = resolve })
    const between = repo.tx(() => held, {scope: ChangeScope.UiState, description: 'between two saves'})
    type(' two')
    remount()

    try {
      await act(() => vi.waitFor(() => expect(repo.block(ROW).peek()?.content).toBe('start one')))
      expect(text()).toBe('start one two')
      type(' three')
    } finally {
      release()
      await act(() => between)
    }
    await settled()
    cleanup()
    await settled()
    expect(repo.block(ROW).peek()?.content).toBe('start one two three')
  })

  it('a remounted editor has what was typed after another panel adopted the save before it', async () => {
    const {remount} = await mount(PANELS)
    type(' one')
    flushPendingEditorContent()
    type(' two')
    await vi.waitFor(() => expect(editorIn('other-panel').state.doc.toString()).toBe('start one'))

    remount()
    expect(text()).toBe('start one two')
  })

  it('a refocus that places no caret keeps the live one', async () => {
    const {remount} = await mount()
    type(' one')
    await act(() => focusBlock(repo.block('panel'), ROW, {edit: true, renderScopeId: SCOPE}))

    remount()
    expect(caret()).toBe('start one'.length)
  })

  it('an editor opened after the save reads the block, not what was once typed', async () => {
    await mount()
    type(' one')
    act(() => cleanup())
    await settled()
    expect(repo.block(ROW).peek()?.content).toBe('start one')
    await repo.block(ROW).setContent('elsewhere')

    await mount()
    expect(text()).toBe('elsewhere')
  })

  it('an editor opened after it adopted an outside change reads the block', async () => {
    await mount()
    await act(() => repo.block(ROW).setContent('adopted'))
    await vi.waitFor(() => expect(text()).toBe('adopted'))
    act(() => cleanup())
    await repo.block(ROW).setContent('elsewhere')

    await mount()
    expect(text()).toBe('elsewhere')
  })

  it('an outside change stands when it arrives over typing that was taken back', async () => {
    await mount()
    type('x')
    act(() => editorIn('panel').dispatch({changes: {from: 'start'.length, to: 'startx'.length}}))
    await act(() => repo.block(ROW).setContent('adopted'))
    await vi.waitFor(() => expect(text()).toBe('adopted'))

    act(() => flushPendingEditorContent())
    await settled()
    expect(repo.block(ROW).peek()?.content).toBe('adopted')
    act(() => cleanup())
    await mount()
    expect(text()).toBe('adopted')
  })

  it.each([
    ['focusBlock', () => focusBlock(repo.block('panel'), ROW, {edit: true, renderScopeId: SCOPE, selection: {start: 1}})],
    ['enterEditMode', async () => enterEditMode(repo.block('panel'), {blockId: ROW, start: 1})],
  ])('a placement by %s wins over the caret the last editor left', async (_name, enter) => {
    await mount()
    type(' one')
    await act(async () => setIsEditing(repo.block('panel'), false))
    await vi.waitFor(() => expect(document.querySelector('.cm-editor')).toBeNull())
    await settled()

    await act(enter)
    await vi.waitFor(() => expect(repo.block('panel').peekProperty(isEditingProp)).toBe(true))
    await vi.waitFor(() => editorIn('panel'))
    expect(caret()).toBe(1)
  })

  it('a focus request reaches only the panel it names when two show the same row', async () => {
    await mount(PANELS)
    for (const id of [...PANELS, 'panel']) {
      await requestFocus(id)
      expect(PANELS.filter(panel => editorIn(panel).hasFocus)).toEqual([id])
    }
  })

  it('a focus request writes nothing', async () => {
    const tx = vi.spyOn(repo, 'tx')
    requestEditorFocus(repo.block('panel'))
    expect(tx).not.toHaveBeenCalled()
  })
})

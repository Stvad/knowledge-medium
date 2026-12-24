// @vitest-environment happy-dom

import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest'
import {act, cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react'
import {useEffect, type ReactNode} from 'react'
import type {BlockContentDecorator, BlockResolveContext} from '@/extensions/blockInteraction'
import type {BlockRenderer} from '@/types'
import {ChangeScope} from '@/data/api'
import type {Block} from '@/data/block'
import {PAGE_TYPE} from '@/data/blockTypes'
import {topLevelBlockIdProp, typesProp} from '@/data/properties'
import type {Repo} from '@/data/repo'
import {createTestDb, resetTestDb, type TestDb} from '@/data/test/createTestDb'
import {createTestRepo} from '@/data/test/createTestRepo'
import {BlockContextProvider, NestedBlockContextProvider} from '@/context/block'
import {kernelPropertyUiExtension} from '@/components/propertyEditors/typesPropertyUi'
import {kernelValuePresetsExtension} from '@/components/propertyEditors/kernelValuePresets'
import {DefaultBlockRenderer} from '@/components/renderer/DefaultBlockRenderer'
import {defaultEditorInteractionExtension} from '@/editor/defaultInteractions'
import {defaultRenderersExtension} from '@/extensions/defaultRenderers'
import {AppRuntimeContextProvider} from '@/extensions/runtimeContext'
import {ActiveContextsProvider} from '@/shortcuts/ActiveContexts'
import {keybindingOverridesFacet} from '@/shortcuts/keybindingOverrides.js'
import {backlinkRenderScopeId, panelRenderScopeId} from '@/utils/renderScope'
import {showInfo} from '@/utils/toast.js'
import {plainOutlinerPlugin} from '@/plugins/plain-outliner'
import {referencesPlugin} from '@/plugins/references'
import {LazyBlockEntry} from '@/plugins/backlinks/BlockEntry'
import {addComment} from './addComment'
import {annotationsPlugin} from './index'
import {annotationActions, COMMENT_ON_READ_SELECTION_ACTION_ID, COPY_REFERENCE_TO_READ_SELECTION_ACTION_ID, HIGHLIGHT_READ_SELECTION_ACTION_ID, readSelectionGestures, readSelectionTarget, runOnReadTarget, SUGGEST_EDIT_READ_SELECTION_ACTION_ID, type SelectionTarget} from './actions'
import {THREAD_TYPE, annotationTargetProp} from './schema'
import {mapReadSelection, type SelectionEnds} from './readSelection'
import {commentSurfaceContribution, ThreadCard} from './ui'
import {useAnnotationSurface, type AnnotationSurface} from './surface'
import {closeComposer, peekComposer, viewKey} from './uiStore'

const clipboard = vi.hoisted(() => ({write: vi.fn<(text: string | Promise<string>) => Promise<void>>()}))
/** Like the browser's write, it settles with the text it was handed. */
const writesItsText = async (text: string | Promise<string>) => { await text }
/** The text the last write put on the clipboard. */
const copiedText = async () => await clipboard.write.mock.lastCall![0]

vi.mock('@/utils/copy.js', async importOriginal => ({
  ...await importOriginal<typeof import('@/utils/copy.js')>(),
  writeTextToClipboard: clipboard.write,
}))

const repoRef = vi.hoisted(() => ({current: undefined as Repo | undefined}))
const uiStateBlockRef = vi.hoisted(() => ({current: undefined as Block | undefined}))

vi.mock('@/context/repo.tsx', () => ({
  useRepo: () => {
    if (!repoRef.current) throw new Error('test repo not initialised')
    return repoRef.current
  },
}))

vi.mock('@/data/globalState.ts', async () => {
  const actual = await vi.importActual<typeof import('@/data/globalState.js')>('@/data/globalState.ts')
  const properties = await vi.importActual<typeof import('@/data/properties')>('@/data/properties')
  const uiStateBlock = () => {
    if (!uiStateBlockRef.current) throw new Error('test UI state block not initialised')
    return uiStateBlockRef.current
  }
  return {
    ...actual,
    useUIStateBlock: uiStateBlock,
    useUIStateProperty: <T,>(schema: import('@/data/api').PropertySchema<T>): [T, (value: T) => void] => [
      uiStateBlock().peekProperty(schema) ?? schema.defaultValue,
      (value: T) => { void uiStateBlock().set(schema, value) },
    ],
    useInFocus: (blockId: string): boolean => properties.isFocusedBlock(uiStateBlock(), blockId),
    useInEditMode: (): boolean => false,
    useIsSelected: (): boolean => false,
  }
})

vi.mock('@/utils/toast.js', async importOriginal => ({
  ...await importOriginal<typeof import('@/utils/toast.js')>(),
  showInfo: vi.fn(),
}))

vi.mock('@/components/util/LazyViewportMount.tsx', () => ({
  LazyViewportMount: ({children}: {children: ReactNode}) => <>{children}</>,
}))

const WS = 'ws'
const REFERENCED = '33333333-3333-4333-8333-333333333333'
const RICH = `Some **bold** text, see [[Launch plan]] and ((${REFERENCED})) after https://example.com then end.`
// The referenced block's `ab` sits at the same offsets, 4–6, as the host's.
const SAME_OFFSETS = '44444444-4444-4444-8444-444444444444'
// A block shown inside itself: its copy's `bar` sits at its own `bar`'s offsets.
const SELF = '55555555-5555-4555-8555-555555555555'

describe('a read-mode selection, mapped to raw offsets', () => {
  let db: TestDb
  let repo: Repo

  beforeAll(async () => { db = await createTestDb() })
  afterAll(async () => { await db.cleanup() })

  beforeEach(async () => {
    await resetTestDb(db.db)
    repo = createTestRepo({
      db: db.db,
      user: {id: 'alex', name: 'Alex'},
      extensions: [
        kernelPropertyUiExtension,
        kernelValuePresetsExtension,
        defaultEditorInteractionExtension,
        defaultRenderersExtension,
        plainOutlinerPlugin,
        referencesPlugin,
        annotationsPlugin,
      ],
    }).repo
    repo.setActiveWorkspaceId(WS)
    repoRef.current = repo
    await repo.tx(async tx => {
      await tx.create({id: 'page', workspaceId: WS, parentId: null, orderKey: 'a0', content: 'Notes',
        properties: {[typesProp.name]: [PAGE_TYPE]}})
      await tx.create({id: 'rich', workspaceId: WS, parentId: 'page', orderKey: 'a0', content: RICH})
      await tx.create({id: 'other', workspaceId: WS, parentId: 'page', orderKey: 'a1', content: 'Another block'})
      await tx.create({id: REFERENCED, workspaceId: WS, parentId: null, orderKey: 'a1', content: 'Referenced words'})
      await tx.create({id: 'escaped', workspaceId: WS, parentId: 'page', orderKey: 'a2', content: 'A \\*literal\\* star'})
      await tx.create({id: 'host', workspaceId: WS, parentId: 'page', orderKey: 'a3', content: `See ab ((${SAME_OFFSETS}))`})
      await tx.create({id: SAME_OFFSETS, workspaceId: WS, parentId: null, orderKey: 'a4', content: 'x **ab**'})
      await tx.create({id: SELF, workspaceId: WS, parentId: 'page', orderKey: 'a5', content: `**bar** ((${SELF}))`})
      await tx.create({id: 'list', workspaceId: WS, parentId: 'page', orderKey: 'a6', content: '- first item\n- second item'})
      await tx.create({id: 'trimmed', workspaceId: WS, parentId: 'page', orderKey: 'a7', content: 'first \nsecond line'})
      await tx.create({id: 'footnote', workspaceId: WS, parentId: 'page', orderKey: 'a8', content: 'see[^1]\n\n[^1]: note x'})
      await tx.create({id: 'embed-host', workspaceId: WS, parentId: 'page', orderKey: 'a9', content: `!((${REFERENCED}))`})
      await tx.create({id: 'ui-state', workspaceId: WS, parentId: null, orderKey: 'a2',
        properties: {[topLevelBlockIdProp.name]: topLevelBlockIdProp.codec.encode('page')}})
    }, {scope: ChangeScope.BlockDefault})
    uiStateBlockRef.current = repo.block('ui-state')
  })

  afterEach(() => {
    act(() => { document.getSelection()?.removeAllRanges() })
    cleanup()
    repoRef.current = undefined
    uiStateBlockRef.current = undefined
  })

  const renderInOutline = (children: ReactNode, renderScopeId = panelRenderScopeId('panel', 'page')) => render(
    <AppRuntimeContextProvider value={repo.facetRuntime!}>
      <BlockContextProvider initialValue={{panelId: 'panel', scopeRootId: 'page', renderScopeId}}>
        <ActiveContextsProvider>{children}</ActiveContextsProvider>
      </BlockContextProvider>
    </AppRuntimeContextProvider>,
  )

  const renderIn = async (renderScopeId: string, ids: string[]) => {
    const settled = ids.includes('host') ? 'x' : ids.includes(SELF) ? 'bar' : 'Referenced words'
    renderInOutline(ids.map(id => <DefaultBlockRenderer key={id} block={repo.block(id)}/>), renderScopeId)
    await screen.findAllByText(settled, {exact: false})
  }

  const renderBlocks = (...ids: string[]) => renderIn(panelRenderScopeId('panel', 'page'), ids)

  /** The text node holding `text` (its first occurrence, or the `nth`), and
   *  the offset of `text` in it. */
  const at = (text: string, nth = 0, root: ParentNode = document.body): {node: Text; offset: number} => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    let seen = 0
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const offset = (node as Text).data.indexOf(text)
      if (offset >= 0 && seen++ === nth) return {node: node as Text, offset}
    }
    throw new Error(`no text node holds ${JSON.stringify(text)}`)
  }

  /** From the start of `from` to the end of `to`. */
  const ends = (from: string, to: string): SelectionEnds => {
    const start = at(from)
    const end = at(to)
    return {anchorNode: start.node, anchorOffset: start.offset, focusNode: end.node, focusOffset: end.offset + to.length}
  }

  const contentOf = (id: string) => repo.block(id).peek()?.content
  const quoteOf = (selection: ReturnType<typeof mapReadSelection>) =>
    selection?.kind === 'range' ? selection.content.slice(selection.from, selection.to) : selection

  const selectText = (text: string) => {
    const {node, offset} = at(text)
    act(() => {
      document.getSelection()!.setBaseAndExtent(node, offset, node, offset + text.length)
      document.dispatchEvent(new Event('selectionchange'))
    })
    expect(quoteOf(mapReadSelection(document.getSelection(), contentOf))).toBe(text)
    return node.parentElement!
  }

  it.each(['embed', 'backlink', 'comment card'] as const)('offers and runs Copy reference in a %s selection', async surface => {
    clipboard.write.mockReset().mockImplementation(writesItsText)
    let blockId = REFERENCED
    if (surface === 'embed') {
      await renderBlocks('embed-host')
    } else if (surface === 'backlink') {
      renderInOutline(<LazyBlockEntry block={repo.block(REFERENCED)} initialParents={[]} scopeId="entry"/>)
    } else {
      const {threadId, commentId} = await addComment(repo, {targetId: 'rich', comment: 'Referenced words'})
      blockId = commentId!
      renderInOutline(<ThreadCard thread={{id: threadId, open: true, anchor: {kind: 'block'}, commentCount: 1, quoterCount: 0, createdAt: 0, suggestion: false}}/>)
    }
    await screen.findByText('Referenced words')
    const text = selectText('Referenced')
    expect(mapReadSelection(document.getSelection(), contentOf)).toMatchObject({blockId})

    fireEvent.contextMenu(text)

    const copy = await screen.findByRole('menuitem', {name: 'Copy reference'})
    expect(screen.queryByRole('menuitem', {name: 'Comment'})).toBeNull()
    expect(screen.queryByRole('menuitem', {name: 'Highlight'})).toBeNull()
    expect(screen.queryByRole('menuitem', {name: 'Suggest edit'})).toBeNull()
    expect(text.isConnected).toBe(true)
    fireEvent.click(copy)

    await waitFor(() => expect(clipboard.write).toHaveBeenCalledOnce())
    // Settles once the thread it names exists.
    const copied = await copiedText()
    const [threadId] = await repo.query['core.typedBlockIds']({
      workspaceId: WS, types: [THREAD_TYPE], referencedBy: {id: blockId, sourceField: annotationTargetProp.name},
    }).load()
    expect((await repo.load(threadId))?.content).toBe('Referenced')
    expect(copied).toBe(`((${threadId}))`)

    await renderBlocks('rich')
    fireEvent.contextMenu(selectText('Some'))
    await screen.findByRole('menuitem', {name: 'Copy reference'})
    const items = screen.getAllByRole('menuitem')
    expect(items).toEqual(['Comment', 'Highlight', 'Suggest edit', 'Copy reference'].map(name =>
      screen.getByRole('menuitem', {name}),
    ))
  })

  it('costs nothing per key press while no text is selected', async () => {
    await renderBlocks('embed-host')
    const listen = vi.spyOn(document, 'addEventListener')
    fireEvent.keyDown(document.body, {key: 'a'})
    expect(listen).not.toHaveBeenCalled()
    listen.mockRestore()
  })

  it('has the first item in focus when the menu key opens it', async () => {
    await renderBlocks('rich')
    const text = selectText('Some')
    fireEvent.keyDown(text, {key: 'ContextMenu'})
    fireEvent.contextMenu(text)
    await waitFor(() => expect(screen.getByRole('menuitem', {name: 'Comment'})).toHaveFocus())
  })

  it('stays open when the selection goes while it is up', async () => {
    await renderBlocks('rich')
    fireEvent.contextMenu(selectText('Some'))
    await screen.findByRole('menuitem', {name: 'Comment'})
    act(() => {
      document.getSelection()!.removeAllRanges()
      document.dispatchEvent(new Event('selectionchange'))
    })
    expect(screen.getByRole('menuitem', {name: 'Comment'})).toBeInTheDocument()
  })

  it('stays closed after a pen press that drops the selection', async () => {
    await renderBlocks('rich')
    const text = selectText('Some')
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']})
    try {
      fireEvent.pointerDown(text, {pointerType: 'pen', pointerId: 1})
      act(() => {
        document.getSelection()!.removeAllRanges()
        document.dispatchEvent(new Event('selectionchange'))
      })
      fireEvent.pointerUp(text, {pointerType: 'pen', pointerId: 1})
      act(() => { vi.advanceTimersByTime(1_000) })
      expect(screen.queryByRole('menu')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('uses the effective read-selection bindings for inline menu hints', async () => {
    repo.facetRuntime!.setRuntimeContributions(keybindingOverridesFacet, 'test', [
      {actionId: COMMENT_ON_READ_SELECTION_ACTION_ID, binding: {keys: 'F9'}, source: 'test'},
      {actionId: HIGHLIGHT_READ_SELECTION_ACTION_ID, binding: {unbound: true}, source: 'test'},
    ])
    await renderBlocks('rich')
    fireEvent.contextMenu(selectText('Some'))

    expect(await screen.findByRole('menuitem', {name: 'Comment'})).toHaveTextContent('F9')
    expect(screen.getByRole('menuitem', {name: 'Highlight'})).toHaveTextContent(/^Highlight$/)
    expect(screen.getByRole('menuitem', {name: 'Copy reference'})).toHaveTextContent(/^Copy reference$/)
  })

  it('leaves the browser menu when no gesture runs on the selected surface', async () => {
    const copy = readSelectionGestures.find(gesture => gesture.actionId === COPY_REFERENCE_TO_READ_SELECTION_ACTION_ID)!
    copy.outlineOnly = true
    try {
      await renderBlocks('embed-host')
      const text = selectText('Referenced')
      const event = new MouseEvent('contextmenu', {bubbles: true, cancelable: true})
      fireEvent(text, event)
      expect(event.defaultPrevented).toBe(false)
      expect(screen.queryByRole('menu')).toBeNull()
    } finally {
      cleanup()
      copy.outlineOnly = false
    }
  })

  // Mounting the nested menus and dismissing one measured about 1.3s under load.
  it.each(['both', 'start', 'end'] as const)('leaves the browser menu with inline reference endpoints (%s)', async inside => {
    await repo.tx(tx => tx.update(REFERENCED, {content: `An inline ((${SAME_OFFSETS})) reference`}), {scope: ChangeScope.BlockDefault})
    renderInOutline(<DefaultBlockRenderer block={repo.block('embed-host')}/>)
    await screen.findByText('ab')
    const start = at('An inline')
    const end = at(' reference')
    const reference = at('ab')
    expect(reference.node.parentElement!.closest('a[data-block-id]')).not.toBeNull()
    const select = (anchor: typeof start, focus: typeof start, length: number) => {
      act(() => {
        document.getSelection()!.setBaseAndExtent(anchor.node, anchor.offset, focus.node, focus.offset + length)
        document.dispatchEvent(new Event('selectionchange'))
      })
    }
    select(start, end, ' reference'.length)
    expect(mapReadSelection(document.getSelection(), contentOf)).toMatchObject({kind: 'range', blockId: REFERENCED})
    fireEvent.contextMenu(reference.node.parentElement!)
    await screen.findByRole('menuitem', {name: 'Copy reference'})
    fireEvent.keyDown(screen.getByRole('menu'), {key: 'Escape'})
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())

    select(inside === 'end' ? start : reference, inside === 'start' ? end : reference, inside === 'start' ? ' reference'.length : 2)
    expect(mapReadSelection(document.getSelection(), contentOf)).toEqual({kind: 'inexact'})
    const event = new MouseEvent('contextmenu', {bubbles: true, cancelable: true})
    fireEvent(reference.node.parentElement!, event)
    expect(event.defaultPrevented).toBe(false)
    expect(screen.queryByRole('menu')).toBeNull()
  }, 20_000)

  it('offers the menu in a full embed nested inside an inline reference', async () => {
    await repo.tx(async tx => {
      await tx.update(REFERENCED, {content: `An inline ((${SAME_OFFSETS})) reference`})
      await tx.update(SAME_OFFSETS, {content: `A nested !((${SELF})) embed`})
    }, {scope: ChangeScope.BlockDefault})
    renderInOutline(<DefaultBlockRenderer block={repo.block('embed-host')}/>)
    await screen.findByText('bar')
    const text = selectText('bar')
    expect(text.closest('a[data-block-id]')).not.toBeNull()
    expect(mapReadSelection(document.getSelection(), contentOf)).toMatchObject({kind: 'range', blockId: SELF})
    fireEvent.contextMenu(text)
    await screen.findByRole('menuitem', {name: 'Copy reference'})
  })

  it('maps plain text and formatted text to the raw text they render', async () => {
    await renderBlocks('rich')
    expect(mapReadSelection(ends('Some', 'Some'), contentOf)).toMatchObject({
      kind: 'range', blockId: 'rich', renderScopeId: expect.stringContaining('page'), from: 0, to: 4,
    })
    expect(quoteOf(mapReadSelection(ends('old', 'text'), contentOf))).toBe('old** text')
  })

  it('maps a selection made backwards', async () => {
    await renderBlocks('rich')
    const forwards = ends('bold', 'end.')
    const backwards = {
      anchorNode: forwards.focusNode, anchorOffset: forwards.focusOffset,
      focusNode: forwards.anchorNode, focusOffset: forwards.anchorOffset,
    }
    expect(mapReadSelection(backwards, contentOf)).toEqual(mapReadSelection(forwards, contentOf))
  })

  it('maps across a wikilink, a block ref and a bare URL, from the text beside them', async () => {
    await renderBlocks('rich')
    expect(quoteOf(mapReadSelection(ends('see', 'and'), contentOf))).toBe('see [[Launch plan]] and')
    expect(quoteOf(mapReadSelection(ends(' after', 'then'), contentOf)))
      .toBe(` after https://example.com then`)
    expect(quoteOf(mapReadSelection(ends('and', 'then'), contentOf)))
      .toBe(`and ((${REFERENCED})) after https://example.com then`)
  })

  it('refuses an endpoint inside a rendered reference', async () => {
    await renderBlocks('rich')
    expect(mapReadSelection(ends('see', 'Launch'), contentOf)).toEqual({kind: 'inexact'})
    expect(mapReadSelection(ends('Referenced', 'end.'), contentOf)).toEqual({kind: 'inexact'})
  })

  it('maps an end that sits between nodes through the text beside it', async () => {
    await renderBlocks('rich')
    const paragraph = at('Some').node.parentElement!
    const {node, offset} = at('text')
    const between = (child: number) => ({anchorNode: paragraph, anchorOffset: child, focusNode: node, focusOffset: offset + 4})
    expect(quoteOf(mapReadSelection(between(1), contentOf))).toBe('**bold** text')
    expect(quoteOf(mapReadSelection(between(2), contentOf))).toBe(' text')
  })

  it('refuses a selection that holds no text, rather than comment on the whole block', async () => {
    await renderBlocks('rich')
    const {node} = at('Some')
    // From the end of `Some ` to the point just after it: two DOM positions,
    // one raw offset.
    const ends = {anchorNode: node, anchorOffset: node.length, focusNode: node.parentElement!, focusOffset: 1}
    expect(mapReadSelection(ends, contentOf)).toMatchObject({kind: 'range', from: 5, to: 5})
    expect(readSelectionTarget(repo, ends)).toBe('Select some text first.')
  })

  it('refuses an end in text that is not its source', async () => {
    await renderBlocks('escaped', 'rich')
    expect(mapReadSelection(ends('A ', 'literal'), contentOf)).toEqual({kind: 'inexact'})
  })

  it('refuses an end in a referenced block’s text, even where its offsets would fit the host', async () => {
    await renderBlocks('host')
    const start = at('See')
    const end = at('ab', 1)
    expect(end.node.parentElement!.closest('.markdown-content-inline')).not.toBeNull()
    expect(mapReadSelection(
      {anchorNode: start.node, anchorOffset: start.offset, focusNode: end.node, focusOffset: end.offset + 2},
      contentOf,
    )).toEqual({kind: 'inexact'})
  })

  it('refuses a selection across two blocks', async () => {
    await renderBlocks('rich', 'other')
    expect(mapReadSelection(ends('Some', 'Another'), contentOf)).toEqual({kind: 'several'})
  })

  it('refuses an element holding text nodes it did not record', async () => {
    await renderBlocks('rich')
    const {node} = at('Some')
    node.parentElement!.append(document.createTextNode('injected'))
    expect(mapReadSelection(ends('Some', 'Some'), contentOf)).toEqual({kind: 'inexact'})
  })

  it('refuses a render the content has moved past, even where both ends still match', async () => {
    await renderBlocks('rich')
    // Same length, changed between the ends: each end's own text is intact.
    const moved = RICH.replace('**bold**', '**cold**')
    expect(mapReadSelection(ends('Some', 'text'), () => RICH)).toMatchObject({kind: 'range'})
    expect(mapReadSelection(ends('Some', 'text'), () => moved)).toEqual({kind: 'inexact'})
  })

  it('refuses an end in the copy of a block shown inside itself', async () => {
    await renderBlocks(SELF)
    const copy = at('bar', 1)
    expect(copy.node.parentElement!.closest('.markdown-content-inline')).not.toBeNull()
    const start = at('bar')
    expect(mapReadSelection(
      {anchorNode: start.node, anchorOffset: 0, focusNode: copy.node, focusOffset: 2},
      contentOf,
    )).toEqual({kind: 'inexact'})
  })

  it('maps text in a tight list item, whose paragraph the renderer unwraps', async () => {
    await renderBlocks('list', 'rich')
    expect(quoteOf(mapReadSelection(ends('second', 'second item'), contentOf))).toBe('second item')
  })

  it('refuses text changed in the page after it rendered', async () => {
    await renderBlocks('rich')
    at('Some').node.data = 'Sxme '
    expect(mapReadSelection(ends('Sxme', 'Sxme'), contentOf)).toEqual({kind: 'inexact'})
  })

  it('refuses an end in text the renderer extended, a footnote’s last text', async () => {
    await renderBlocks('footnote', 'rich')
    const {node} = at('note x')
    // The footer appends a space to the text node itself, so the counts agree.
    expect(node.data).toBe('note x ')
    expect(mapReadSelection({anchorNode: node, anchorOffset: 0, focusNode: node, focusOffset: 7}, contentOf))
      .toEqual({kind: 'inexact'})
  })

  it('refuses text the parser changed, a space dropped before a line break', async () => {
    await renderBlocks('trimmed', 'rich')
    expect(mapReadSelection(ends('second', 'line'), contentOf)).toEqual({kind: 'inexact'})
  })

  it('clears the read selection once a step lands, but not a caret the step put elsewhere', async () => {
    await renderBlocks('rich', 'other')
    const select = () => {
      const {node, offset} = at('bold')
      document.getSelection()!.setBaseAndExtent(node, offset, node, offset + 'bold'.length)
    }
    const target = () => readSelectionTarget(repo, document.getSelection()) as SelectionTarget

    select()
    await runOnReadTarget(target(), async () => true)
    expect(document.getSelection()!.rangeCount).toBe(0)

    // A new comment's editor takes focus, and the selection with it, as a caret.
    select()
    const caret = at('Another').node
    await runOnReadTarget(target(), async () => {
      document.getSelection()!.collapse(caret, 2)
      return true
    })
    expect(document.getSelection()!.focusNode).toBe(caret)
  })

  it('copies a reference to the selected text, through the read-mode gesture', async () => {
    clipboard.write.mockReset().mockImplementation(writesItsText)
    await renderBlocks('rich')
    const {node, offset} = at('bold')
    document.getSelection()!.setBaseAndExtent(node, offset, node, offset + 'bold'.length)
    const copy = annotationActions.find(action => action.id === COPY_REFERENCE_TO_READ_SELECTION_ACTION_ID)!

    await copy.handler({uiStateBlock: repo.block('ui-state')} as never, {} as never)

    const [threadId] = await repo.query['core.typedBlockIds']({
      workspaceId: WS, types: [THREAD_TYPE], referencedBy: {id: 'rich', sourceField: annotationTargetProp.name},
    }).load()
    expect((await repo.load(threadId))?.content).toBe('bold')
    expect(await copiedText()).toBe(`((${threadId}))`)
    expect(document.getSelection()!.isCollapsed).toBe(true)
  })

  describe('suggesting an edit', () => {
    const PANEL = panelRenderScopeId('panel', 'page')
    const suggest = annotationActions.find(action => action.id === SUGGEST_EDIT_READ_SELECTION_ACTION_ID)!
    const dispatch = () => suggest.handler({uiStateBlock: repo.block('ui-state')} as never, new KeyboardEvent('keydown'))

    const select = (from: string, to: string) => {
      const {anchorNode, anchorOffset, focusNode, focusOffset} = ends(from, to)
      act(() => { document.getSelection()!.setBaseAndExtent(anchorNode!, anchorOffset, focusNode!, focusOffset) })
    }

    beforeEach(() => { vi.mocked(showInfo).mockClear() })
    afterEach(() => {
      document.getSelection()?.removeAllRanges()
      closeComposer(viewKey(PANEL, 'rich'))
    })

    it('opens the composer from the context menu on exactly the selected raw text', async () => {
      await renderIn(PANEL, ['rich'])
      select('old', 'and')
      fireEvent.contextMenu(at('old').node.parentElement!)
      fireEvent.click(await screen.findByRole('menuitem', {name: 'Suggest edit'}))
      const quote = 'old** text, see [[Launch plan]] and'
      expect(await screen.findByLabelText('Replacement')).toHaveProperty('textContent', quote)
      expect(peekComposer(viewKey(PANEL, 'rich'))?.anchor).toMatchObject({quote, quoteStart: RICH.indexOf(quote)})
    })

    it('refuses a selection across blocks, or ending inside a rendered reference', async () => {
      await renderIn(PANEL, ['rich', 'other'])
      select('Some', 'Another')
      await dispatch()
      select('see', 'Launch')
      await dispatch()
      expect(vi.mocked(showInfo).mock.calls).toEqual([
        ['Select text within one block.'],
        [expect.stringMatching(/^Can’t tell exactly which text that is/)],
      ])
      expect(peekComposer(viewKey(PANEL, 'rich'))).toBeUndefined()
    })

    it('refuses off the outline, where no composer renders', async () => {
      const backlink = backlinkRenderScopeId(PANEL, 'x')
      await renderIn(backlink, ['rich'])
      select('Some', 'text')
      expect(mapReadSelection(document.getSelection(), contentOf)).toMatchObject({kind: 'range', renderScopeId: backlink, from: 0, to: 18})
      await dispatch()
      expect(peekComposer(viewKey(backlink, 'rich'))).toBeUndefined()
      expect(showInfo).toHaveBeenCalledWith('Open the block in its page to suggest an edit to it.')
    })
  })

  describe('the surface a renderer that draws its own text gets', () => {
    const seen: {surface: AnnotationSurface | null; inside: (AnnotationSurface | null)[]} = {surface: null, inside: []}
    /** What renders inside a block's content sees: another block, or the
     *  same block in another render scope, as an embed or a block ref is. */
    const Inside = ({blockId}: {blockId: string}) => {
      const surface = useAnnotationSurface(blockId)
      useEffect(() => { seen.inside.push(surface) })
      return null
    }
    const Probe: BlockRenderer = ({block}) => {
      const surface = useAnnotationSurface(block.id)
      useEffect(() => { seen.surface = surface })
      return (
        <>
          <Inside blockId="rich"/>
          <NestedBlockContextProvider overrides={{renderScopeId: 'embed-scope'}}><Inside blockId={block.id}/></NestedBlockContextProvider>
        </>
      )
    }
    const Decorated = (commentSurfaceContribution({} as BlockResolveContext) as BlockContentDecorator)(Probe)

    afterEach(() => {
      seen.surface = null
      seen.inside = []
    })

    it('belongs to its block as rendered there, not to another block or scope inside it', async () => {
      renderInOutline(<Decorated block={repo.block('other')}/>)
      await waitFor(() => expect(seen.surface).toMatchObject({blockId: 'other'}))
      expect(seen.inside.length).toBeGreaterThan(0)
      expect(seen.inside.every(surface => surface === null)).toBe(true)
    })

    it('offers the read-mode gestures, and a highlight one makes comes back as a range', async () => {
      renderInOutline(<Decorated block={repo.block('other')}/>)
      await waitFor(() => expect(seen.surface).not.toBeNull())
      expect(seen.surface!.gestures.map(gesture => gesture.id)).toEqual(readSelectionGestures.map(gesture => gesture.actionId))

      const content = 'Another block'
      const range = {content, from: content.indexOf('block'), to: content.length}
      const highlight = seen.surface!.gestures.find(gesture => gesture.label === 'Highlight')!
      expect(await highlight.run(range)).toBe(true)

      const [threadId] = await repo.query['core.typedBlockIds']({
        workspaceId: WS, types: [THREAD_TYPE], referencedBy: {id: 'other', sourceField: annotationTargetProp.name},
      }).load()
      expect((await repo.load(threadId))?.content).toBe('block')
      await waitFor(() => expect(seen.surface!.highlightsIn(content))
        .toEqual([{from: range.from, to: range.to, moved: false, suggestion: false}]))
    })

    it('offers off the outline only the gestures that run there', async () => {
      renderInOutline(<Decorated block={repo.block('other')}/>, backlinkRenderScopeId(panelRenderScopeId('panel', 'page'), 'x'))
      await waitFor(() => expect(seen.surface).not.toBeNull())
      expect(seen.surface!.gestures.map(gesture => gesture.label)).toEqual(['Copy reference'])
    })
  })
})

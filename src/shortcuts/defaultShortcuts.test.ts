// @vitest-environment happy-dom

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const grabSoftKeyboard = vi.hoisted(() => vi.fn())
vi.mock('@/utils/softKeyboardGrab.js', () => ({ grabSoftKeyboard }))
import { waitFor } from '@testing-library/react'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import {
  ChangeScope,
  CORE_BLOCK_MERGED_EVENT,
  CORE_BLOCK_SPLIT_EVENT,
  defineSameTxProcessor,
  ProcessorRejection,
  type User,
} from '@/data/api'
import { sameTxProcessorsFacet } from '@/data/facets'
import { childrenViewFacet } from '@/data/childrenView'
import { Repo } from '@/data/repo'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo, isBlockDeleted } from '@/data/test/createTestRepo'
import {
  activePanelIdProp,
  editorSelection,
  focusBlock,
  focusedBlockLocationProp,
  isCollapsedProp,
  isEditingProp,
  panelMaximizedProp,
  peekFocusedBlockLocation,
  selectionStateProp,
  topLevelBlockIdProp,
  aliasesProp,
} from '@/data/properties'
import { aliasSameTxProcessors } from '@/plugins/alias/syncProcessor'
import { getLayoutSessionBlock, getUIStateBlock, getUserPrefsBlock } from '@/data/stateBlocks'
import {
  CREATE_NODE_IN_ACTIVE_PANEL_ACTION_ID,
  OPEN_PREFERENCES_ACTION_ID,
  RELOAD_IN_SAFE_MODE_ACTION_ID,
  getDefaultActions,
} from '@/shortcuts/defaultShortcuts'
import { __resetLayoutSessionIdForTesting } from '@/utils/layoutSessionId'
import { createMinimalMarkdownConfig, createTypeScriptConfig } from '@/utils/codemirror'
import {
  insertPanelRow,
  panelBlockId,
  allPanelRowsInLayoutOrder,
  layoutSlotsFromRows,
  insertSidebarStackedPanel,
} from '@/utils/panelLayoutProjection'
import { panelRenderScopeId } from '@/utils/renderScope'
import {
  ActionContextTypes,
  type ActionConfig,
  type ActionTrigger,
  type BlockShortcutDependencies,
  type CodeMirrorEditModeDependencies,
  type MultiSelectModeDependencies,
} from '@/shortcuts/types'
import { createSharedBlockActions } from '@/shortcuts/blockActions'
import { blockDeletionGuardsFacet } from '@/extensions/core'
import { BULK_DELETE_CONFIRM_THRESHOLD } from '@/utils/deleteBlockThroughUi'
import { __resetDialogsForTests, getDialogQueue } from '@/utils/dialogs'
import * as viewTransition from '@/utils/viewTransition'
import { kernelDataExtension } from '@/data/kernelDataExtension'
import { disarmCut, getArmedCut } from '@/paste/armedCut'
import { resolveFacetRuntimeSync } from '@/facets/facet'
import { editorViewAt } from '@/test/editorView'

const WS = 'ws-1'
const USER: User = {id: 'user-1'}

interface Harness {
  h: TestDb
  repo: Repo
}

const setup = async (): Promise<Harness> => {
  await resetTestDb(sharedDb.db)
  const h = sharedDb
  const { repo } = createTestRepo({
    db: h.db,
    user: USER,
  })
  repo.setActiveWorkspaceId(WS)
  return {h, repo}
}

const emptyEditorView = (): EditorView => editorViewAt('', 0)

const childIds = async (parentId: string | null): Promise<string[]> => {
  const rows = parentId === null
    ? await env.h.db.getAll<{id: string}>("SELECT id FROM blocks WHERE parent_id IS NULL AND deleted = 0 ORDER BY order_key, id")
    : await env.h.db.getAll<{id: string}>("SELECT id FROM blocks WHERE parent_id = ? AND deleted = 0 ORDER BY order_key, id", [parentId])
  return rows.map(row => row.id)
}

const findEditModeAction = (
  repo: Repo,
  id: string,
): ActionConfig<typeof ActionContextTypes.EDIT_MODE_CM> => {
  const action = getDefaultActions({repo}).find(
    (candidate): candidate is ActionConfig<typeof ActionContextTypes.EDIT_MODE_CM> =>
      candidate.id === id && candidate.context === ActionContextTypes.EDIT_MODE_CM,
  )
  if (!action) throw new Error(`Action not found: ${id}`)
  return action
}

const findMultiSelectAction = (
  repo: Repo,
  id: string,
): ActionConfig<typeof ActionContextTypes.MULTI_SELECT_MODE> => {
  const action = getDefaultActions({repo}).find(
    (candidate): candidate is ActionConfig<typeof ActionContextTypes.MULTI_SELECT_MODE> =>
      candidate.id === id && candidate.context === ActionContextTypes.MULTI_SELECT_MODE,
  )
  if (!action) throw new Error(`Action not found: ${id}`)
  return action
}

const findNormalModeAction = (
  repo: Repo,
  id: string,
): ActionConfig<typeof ActionContextTypes.NORMAL_MODE> => {
  const action = getDefaultActions({repo}).find(
    (candidate): candidate is ActionConfig<typeof ActionContextTypes.NORMAL_MODE> =>
      candidate.id === id && candidate.context === ActionContextTypes.NORMAL_MODE,
  )
  if (!action) throw new Error(`Action not found: ${id}`)
  return action
}

const findGlobalAction = (
  repo: Repo,
  id: string,
): ActionConfig<typeof ActionContextTypes.GLOBAL> => {
  const action = getDefaultActions({repo}).find(
    (candidate): candidate is ActionConfig<typeof ActionContextTypes.GLOBAL> =>
      candidate.id === id && candidate.context === ActionContextTypes.GLOBAL,
  )
  if (!action) throw new Error(`Action not found: ${id}`)
  return action
}

const seedPanelAndContent = async (): Promise<{uiStateBlock: ReturnType<Repo['block']>; block: ReturnType<Repo['block']>}> => {
  await env.repo.tx(async tx => {
    await tx.create({
      id: 'panel',
      workspaceId: WS,
      parentId: null,
      orderKey: 'a0',
      properties: {[topLevelBlockIdProp.name]: topLevelBlockIdProp.codec.encode('content')},
    })
    await tx.create({
      id: 'content',
      workspaceId: WS,
      parentId: null,
      orderKey: 'b0',
      content: 'content',
    })
  }, {scope: ChangeScope.UiState})
  return {
    uiStateBlock: env.repo.block('panel'),
    block: env.repo.block('content'),
  }
}

let sharedDb: TestDb
let env: Harness
beforeAll(async () => { sharedDb = await createTestDb() })
afterAll(async () => { await sharedDb.cleanup() })
beforeEach(async () => {
  __resetLayoutSessionIdForTesting()
  __resetDialogsForTests()
  env = await setup()
})

describe('default CodeMirror shortcuts', () => {
  it.each([
    {name: 'uses the selection as the label and puts the caret in the URL', anchor: 11, head: 6, expected: 'hello [world]()!', caret: 14},
    {name: 'puts the caret in the label when there is no selection', anchor: 6, head: 6, expected: 'hello []()world!', caret: 7},
  ])('Create link $name', async ({anchor, head, expected, caret}) => {
    const view = new EditorView({state: EditorState.create({
      doc: 'hello world!',
      selection: {anchor, head},
      extensions: createMinimalMarkdownConfig(),
    })})
    try {
      const {block, uiStateBlock} = await seedPanelAndContent()
      await findEditModeAction(env.repo, 'edit.cm.create_link')
        .handler({block, uiStateBlock, editorView: view}, new CustomEvent('test'))

      expect(view.state.doc.toString()).toBe(expected)
      expect(view.state.selection.main).toMatchObject({anchor: caret, head: caret})
    } finally {
      view.destroy()
    }
  })

  it('declines to insert Markdown into the TypeScript editor', async () => {
    const view = new EditorView({state: EditorState.create({
      doc: 'const answer = 42',
      extensions: createTypeScriptConfig(),
    })})
    try {
      const {block, uiStateBlock} = await seedPanelAndContent()
      const result = await findEditModeAction(env.repo, 'edit.cm.create_link')
        .handler({block, uiStateBlock, editorView: view}, new CustomEvent('test'))

      expect(view.state.doc.toString()).toBe('const answer = 42')
      expect(result).toBe(false)
    } finally {
      view.destroy()
    }
  })

  it('prevents native CodeMirror handling for structural move shortcuts', () => {
    const moveBlockUpAction = findEditModeAction(env.repo, 'move_block_up_cm')
    const moveBlockDownAction = findEditModeAction(env.repo, 'move_block_down_cm')

    expect(moveBlockUpAction.defaultBinding?.eventOptions?.preventDefault).toBe(true)
    expect(moveBlockDownAction.defaultBinding?.eventOptions?.preventDefault).toBe(true)
  })

  // The tests below pin the edit-mode HANDLER contract (when it takes over vs.
  // stands aside). They call the handler directly, so they observe only the
  // handler's own trigger.preventDefault() — NOT the dispatcher's event-option
  // application. The dispatcher-level guarantee (a binding's preventDefault:
  // false leaves the native default intact, which is what makes Shift+Arrow
  // text-selection survive) is covered end-to-end in HotkeyReconciler.test.tsx
  // ('event options (preventDefault)').
  it('does not take over (no manual preventDefault, stays in edit mode) when the caret is mid-text', async () => {
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'prev', content: 'previous'})
    await env.repo.mutate.createChild({parentId: 'root', id: 'current', content: 'current text'})
    await env.repo.mutate.createChild({parentId: 'root', id: 'next', content: 'next'})

    const uiStateBlock = env.repo.block('ui')
    await uiStateBlock.set(topLevelBlockIdProp, 'root')
    await focusBlock(uiStateBlock, 'current')
    await uiStateBlock.set(isEditingProp, true)

    const deps = {
      block: env.repo.block('current'),
      editorView: editorViewAt('current text', 4), // caret mid-text
      uiStateBlock,
      scopeRootId: 'root',
    } satisfies CodeMirrorEditModeDependencies

    const upTrigger = {preventDefault: vi.fn()} as unknown as ActionTrigger
    const downTrigger = {preventDefault: vi.fn()} as unknown as ActionTrigger
    await findEditModeAction(env.repo, 'edit.cm.extend_selection_up').handler(deps, upTrigger)
    await findEditModeAction(env.repo, 'edit.cm.extend_selection_down').handler(deps, downTrigger)

    expect(upTrigger.preventDefault).not.toHaveBeenCalled()
    expect(downTrigger.preventDefault).not.toHaveBeenCalled()
    // Still editing — block selection was not triggered. Safe to peek
    // synchronously: the mid-text path returns before any setIsEditing write,
    // so nothing races the value set above (the edge test, which does write,
    // uses waitFor).
    expect(uiStateBlock.peekProperty(isEditingProp)).toBe(true)
  })

  it('escalates to block selection (preventDefault, exits edit mode) when the caret is at the block edge — Roam-style: first press selects just the current block, next extends', async () => {
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'prev', content: 'previous'})
    await env.repo.mutate.createChild({parentId: 'root', id: 'current', content: 'current'})
    await env.repo.mutate.createChild({parentId: 'root', id: 'next', content: 'next'})

    const uiStateBlock = env.repo.block('ui')
    await uiStateBlock.set(topLevelBlockIdProp, 'root')
    await focusBlock(uiStateBlock, 'current')
    await uiStateBlock.set(isEditingProp, true)

    const editDeps = {
      block: env.repo.block('current'),
      editorView: editorViewAt('current', 0), // caret at block start
      uiStateBlock,
      scopeRootId: 'root',
    } satisfies CodeMirrorEditModeDependencies

    const trigger = {preventDefault: vi.fn()} as unknown as ActionTrigger
    await findEditModeAction(env.repo, 'edit.cm.extend_selection_up').handler(editDeps, trigger)

    expect(trigger.preventDefault).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(uiStateBlock.peekProperty(isEditingProp)).toBe(false))
    // First press selects ONLY the focused block (Roam-style) — and clearEditing
    // folded the edit-mode exit into the same transaction.
    expect(uiStateBlock.peekProperty(selectionStateProp)?.selectedBlockIds).toEqual(['current'])

    // Second press now extends to the previous visible block.
    await findEditModeAction(env.repo, 'edit.cm.extend_selection_up').handler(
      editDeps,
      {preventDefault: vi.fn()} as unknown as ActionTrigger,
    )
    await waitFor(() =>
      expect(uiStateBlock.peekProperty(selectionStateProp)?.selectedBlockIds).toEqual(['prev', 'current']),
    )
  })

  it('stays in edit mode when Shift+ArrowUp at block start has no previous block to escalate into', async () => {
    // Editing the surface root itself (e.g. a zoomed-in single block): there
    // is no previous visible block, so escalation must NOT drop the user out
    // of edit mode into a dead state with nothing selected.
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'only', content: 'only'})

    const uiStateBlock = env.repo.block('ui')
    await uiStateBlock.set(topLevelBlockIdProp, 'root')
    await focusBlock(uiStateBlock, 'only')
    await uiStateBlock.set(isEditingProp, true)

    const trigger = {preventDefault: vi.fn()} as unknown as ActionTrigger
    await findEditModeAction(env.repo, 'edit.cm.extend_selection_up').handler({
      block: env.repo.block('only'),
      editorView: editorViewAt('only', 0), // caret at start
      uiStateBlock,
      scopeRootId: 'only', // focused block IS the surface root → no previous visible block
    } satisfies CodeMirrorEditModeDependencies, trigger)

    // No neighbour to escalate into → no takeover: the key is left for native
    // (a no-op at head 0) and we stay in edit mode. preventDefault is the
    // deterministic signal; isEditing is reliable here too because the
    // no-target path issues no setIsEditing write to race the value set above.
    expect(trigger.preventDefault).not.toHaveBeenCalled()
    expect(uiStateBlock.peekProperty(isEditingProp)).toBe(true)
  })

  it('selects just the current block when Shift+ArrowDown at block end has no next block (Roam-style first press)', async () => {
    // Editing the last block in a panel: there's no next visible block, but the
    // Roam-style first press still selects the current block (so you can act on
    // it) rather than no-opping.
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'first', content: 'first'})
    await env.repo.mutate.createChild({parentId: 'root', id: 'last', content: 'last'})

    const uiStateBlock = env.repo.block('ui')
    await uiStateBlock.set(topLevelBlockIdProp, 'root')
    await focusBlock(uiStateBlock, 'last')
    await uiStateBlock.set(isEditingProp, true)

    const trigger = {preventDefault: vi.fn()} as unknown as ActionTrigger
    await findEditModeAction(env.repo, 'edit.cm.extend_selection_down').handler({
      block: env.repo.block('last'),
      editorView: editorViewAt('last', 'last'.length), // caret at end
      uiStateBlock,
      scopeRootId: 'root',
    } satisfies CodeMirrorEditModeDependencies, trigger)

    expect(trigger.preventDefault).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(uiStateBlock.peekProperty(isEditingProp)).toBe(false))
    expect(uiStateBlock.peekProperty(selectionStateProp)?.selectedBlockIds).toEqual(['last'])
  })

  it('opens the root preferences block from the global action', async () => {
    const action = findGlobalAction(env.repo, OPEN_PREFERENCES_ACTION_ID)

    const rootUiState = await getUIStateBlock(env.repo, WS, USER, {})
    const layoutSession = await getLayoutSessionBlock(rootUiState, env.repo.activeLayoutSessionId)
    const prefsBlock = await getUserPrefsBlock(env.repo, WS, USER)

    await action.handler(
      {uiStateBlock: rootUiState},
      {preventDefault: vi.fn()} as unknown as ActionTrigger,
    )

    await waitFor(async () => {
      const rows = await env.repo.query.subtree({id: layoutSession.id}).load()
      const panels = allPanelRowsInLayoutOrder(layoutSession.id, rows)
      expect(panelBlockId(panels[0])).toBe(prefsBlock.id)
    })
  })

  it('closes the current panel from normal mode', async () => {
    const {uiStateBlock, block} = await seedPanelAndContent()
    const action = findNormalModeAction(env.repo, 'close_current_panel')

    await action.handler({
      block,
      uiStateBlock,
    } satisfies BlockShortcutDependencies, {preventDefault: vi.fn()} as unknown as ActionTrigger)

    expect(await isBlockDeleted(env.repo, 'panel')).toBe(true)
  })

  it.each([
    {context: 'normal mode', actionId: 'open_focused_in_panel'},
    {context: 'CodeMirror edit mode', actionId: 'edit.cm.open_focused_in_panel'},
  ])('opens the focused block in the existing sidebar stack from $context', async ({actionId, context}) => {
    await env.repo.tx(async tx => {
      for (const [id, orderKey] of [
        ['source', 'a0'],
        ['focused', 'b0'],
        ['right', 'c0'],
        ['last', 'd0'],
      ] as const) {
        await tx.create({id, workspaceId: WS, parentId: null, orderKey, content: id})
      }
    }, {scope: ChangeScope.BlockDefault})

    const uiState = await getUIStateBlock(env.repo, WS, USER, {})
    const layoutSession = await getLayoutSessionBlock(uiState, env.repo.activeLayoutSessionId)
    const sourcePanelId = await insertPanelRow(env.repo, layoutSession, 'source')
    const rightPanelId = await insertSidebarStackedPanel(env.repo, layoutSession, 'right', {sourcePanelId})
    await insertPanelRow(env.repo, layoutSession, 'last')
    const rightPanel = await env.repo.block(rightPanelId).load()
    const existingStackId = rightPanel?.parentId
    if (!existingStackId) throw new Error('Expected the right panel to belong to a sidebar stack')
    const topLevelRowIds = await childIds(layoutSession.id)
    expect(topLevelRowIds).toHaveLength(3)
    const action = context === 'normal mode'
      ? findNormalModeAction(env.repo, actionId)
      : findEditModeAction(env.repo, actionId)
    const dependencies = context === 'normal mode'
      ? {block: env.repo.block('focused'), uiStateBlock: env.repo.block(sourcePanelId)}
      : {
          block: env.repo.block('focused'),
          editorView: emptyEditorView(),
          uiStateBlock: env.repo.block(sourcePanelId),
        }

    await action.handler(
      dependencies as BlockShortcutDependencies & CodeMirrorEditModeDependencies,
      {preventDefault: vi.fn()} as unknown as ActionTrigger,
    )

    await waitFor(async () => {
      const rows = await env.repo.query.subtree({id: layoutSession.id}).load()
      expect(await childIds(layoutSession.id)).toEqual(topLevelRowIds)
      expect((await env.repo.block(existingStackId).load())?.parentId).toBe(layoutSession.id)
      expect(layoutSlotsFromRows(layoutSession.id, rows)).toEqual([
        {kind: 'leaf', blockId: 'source'},
        {
          kind: 'stack',
          children: [
            {kind: 'leaf', blockId: 'focused', active: true},
            {kind: 'leaf', blockId: 'right'},
          ],
        },
        {kind: 'leaf', blockId: 'last'},
      ])
      const panelRows = allPanelRowsInLayoutOrder(layoutSession.id, rows)
      expect(panelRows.map(panelBlockId)).toEqual(['source', 'focused', 'right', 'last'])
      expect((await env.repo.block(rightPanelId).load())?.parentId).toBe(existingStackId)
    })
  })

  it('closes the current panel from CodeMirror edit mode', async () => {
    const {uiStateBlock, block} = await seedPanelAndContent()
    const action = findEditModeAction(env.repo, 'edit.cm.close_current_panel')

    await action.handler({
      block,
      editorView: emptyEditorView(),
      uiStateBlock,
    } satisfies CodeMirrorEditModeDependencies, {preventDefault: vi.fn()} as unknown as ActionTrigger)

    expect(await isBlockDeleted(env.repo, 'panel')).toBe(true)
  })

  it('registers a command-palette action for reloading in safe mode', () => {
    const action = findGlobalAction(env.repo, RELOAD_IN_SAFE_MODE_ACTION_ID)

    expect(action.description).toBe('Reload in safe mode')
  })

  it('grabs the soft keyboard inside the gesture, before any await, unless the workspace is read-only', async () => {
    // The assertion is made synchronously after the call: the grab must run
    // before the handler's first await, or it is outside the tap's gesture.
    grabSoftKeyboard.mockClear()
    const rootUiState = await getUIStateBlock(env.repo, WS, USER, {})
    const action = findGlobalAction(env.repo, CREATE_NODE_IN_ACTIVE_PANEL_ACTION_ID)
    const trigger = {preventDefault: vi.fn()} as unknown as ActionTrigger

    const run = action.handler({uiStateBlock: rootUiState}, trigger)
    expect(grabSoftKeyboard).toHaveBeenCalledOnce()
    await run

    grabSoftKeyboard.mockClear()
    env.repo.setReadOnly(true)
    try {
      await action.handler({uiStateBlock: rootUiState}, trigger)
      expect(grabSoftKeyboard).not.toHaveBeenCalled()
    } finally {
      env.repo.setReadOnly(false)
    }
  })

  it('creates a new editable child in the active panel from the global action', async () => {
    await env.repo.tx(async tx => {
      await tx.create({
        id: 'root',
        workspaceId: WS,
        parentId: null,
        orderKey: 'a0',
        content: 'Root',
      })
      await tx.create({
        id: 'existing-child',
        workspaceId: WS,
        parentId: 'root',
        orderKey: 'a0',
        content: 'Existing',
      })
    }, {scope: ChangeScope.BlockDefault})

    const rootUiState = await getUIStateBlock(env.repo, WS, USER, {})
    const layoutSession = await getLayoutSessionBlock(rootUiState, env.repo.activeLayoutSessionId)
    const panelId = await insertPanelRow(env.repo, layoutSession, 'root')
    await env.repo.block(panelId).set(focusedBlockLocationProp, {
      blockId: 'existing-child',
      renderScopeId: 'embed:other:existing-child:0',
    })
    const action = findGlobalAction(env.repo, CREATE_NODE_IN_ACTIVE_PANEL_ACTION_ID)

    await action.handler(
      {uiStateBlock: rootUiState},
      {preventDefault: vi.fn()} as unknown as ActionTrigger,
    )

    const rootChildren = await childIds('root')
    expect(rootChildren[0]).toBe('existing-child')
    expect(rootChildren).toHaveLength(2)
    const newNodeId = rootChildren[1]

    const panelBlock = env.repo.block(panelId)
    await panelBlock.load()
    expect(peekFocusedBlockLocation(panelBlock)?.blockId).toBe(newNodeId)
    expect(panelBlock.peekProperty(focusedBlockLocationProp)).toEqual({
      blockId: newNodeId,
      renderScopeId: panelRenderScopeId(panelId, 'root'),
    })
    expect(panelBlock.peekProperty(isEditingProp)).toBe(true)
  })

  // This action CREATES a block in whichever pane it resolves, so resolving to
  // a hidden one writes into a page the user cannot see. It used to hand-roll
  // the active-pane rule over raw row order; it now shares the navigation
  // resolver, which narrows to what is rendered.
  it('creates the node in the maximized pane, not the hidden one the pointer names', async () => {
    await env.repo.tx(async tx => {
      await tx.create({id: 'hidden-page', workspaceId: WS, parentId: null, orderKey: 'a0'})
      await tx.create({id: 'shown-page', workspaceId: WS, parentId: null, orderKey: 'a1'})
    }, {scope: ChangeScope.BlockDefault})

    const rootUiState = await getUIStateBlock(env.repo, WS, USER, {})
    const layoutSession = await getLayoutSessionBlock(rootUiState, env.repo.activeLayoutSessionId)
    const hiddenPanelId = await insertPanelRow(env.repo, layoutSession, 'hidden-page')
    const shownPanelId = await insertPanelRow(env.repo, layoutSession, 'shown-page')
    await env.repo.block(shownPanelId).set(panelMaximizedProp, true)
    // The pointer legitimately lags onto the hidden pane after a `;max` arrival.
    await layoutSession.set(activePanelIdProp, hiddenPanelId)

    await findGlobalAction(env.repo, CREATE_NODE_IN_ACTIVE_PANEL_ACTION_ID).handler(
      {uiStateBlock: rootUiState},
      {preventDefault: vi.fn()} as unknown as ActionTrigger,
    )

    expect(await childIds('shown-page')).toHaveLength(1)
    expect(await childIds('hidden-page')).toHaveLength(0)
  })

  it('defaults cross-block focus to the per-pane scope instead of preserving stale nested scope', async () => {
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'current', content: 'current'})
    await env.repo.mutate.createChild({parentId: 'root', id: 'next', content: 'next'})

    const uiStateBlock = env.repo.block('ui')
    await uiStateBlock.set(topLevelBlockIdProp, 'root')
    await uiStateBlock.set(focusedBlockLocationProp, {
      blockId: 'current',
      renderScopeId: 'embed:parent:current:0',
    })

    await focusBlock(uiStateBlock, 'next')

    // 'ui' carries topLevelBlockIdProp, so focusBlock treats it as a panel
    // row and defaults to the per-pane scope.
    expect(uiStateBlock.peekProperty(focusedBlockLocationProp)).toEqual({
      blockId: 'next',
      renderScopeId: panelRenderScopeId('ui', 'root'),
    })
  })

  it('places the cursor at the beginning of the next block after pressing right at block end', async () => {
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'current', content: 'current'})
    await env.repo.mutate.createChild({parentId: 'root', id: 'next', content: 'next'})

    const uiStateBlock = env.repo.block('ui')
    await uiStateBlock.set(topLevelBlockIdProp, 'root')
    await focusBlock(uiStateBlock, 'current')

    const action = findEditModeAction(env.repo, 'move_right_from_cm_end')
    const trigger = {preventDefault: vi.fn()} as unknown as ActionTrigger

    await action.handler({
      block: env.repo.block('current'),
      editorView: editorViewAt('current', 'current'.length),
      uiStateBlock,
      scopeRootId: 'root',
    } satisfies CodeMirrorEditModeDependencies, trigger)

    expect(trigger.preventDefault).toHaveBeenCalledTimes(1)
    expect(peekFocusedBlockLocation(uiStateBlock)?.blockId).toBe('next')
    expect(uiStateBlock.peekProperty(editorSelection)).toEqual({
      blockId: 'next',
      start: 0,
    })
  })

  it('places the cursor at the end of the previous block after pressing left at block start', async () => {
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'prev', content: 'previous'})
    await env.repo.mutate.createChild({parentId: 'root', id: 'current', content: 'current'})

    const uiStateBlock = env.repo.block('ui')
    await uiStateBlock.set(topLevelBlockIdProp, 'root')
    await focusBlock(uiStateBlock, 'current')

    const action = findEditModeAction(env.repo, 'move_left_from_cm_start')
    const trigger = {preventDefault: vi.fn()} as unknown as ActionTrigger

    await action.handler({
      block: env.repo.block('current'),
      editorView: editorViewAt('current', 0),
      uiStateBlock,
      scopeRootId: 'root',
    } satisfies CodeMirrorEditModeDependencies, trigger)

    expect(trigger.preventDefault).toHaveBeenCalledTimes(1)
    expect(peekFocusedBlockLocation(uiStateBlock)?.blockId).toBe('prev')
    expect(uiStateBlock.peekProperty(editorSelection)).toEqual({
      blockId: 'prev',
      start: 'previous'.length,
    })
  })

  it('places the cursor at the end of the previous block after deleting an empty block with backspace', async () => {
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'prev', content: 'previous'})
    await env.repo.mutate.createChild({parentId: 'root', id: 'empty', content: ''})

    const uiStateBlock = env.repo.block('ui')
    await uiStateBlock.set(topLevelBlockIdProp, 'root')
    await focusBlock(uiStateBlock, 'empty')

    const action = findEditModeAction(env.repo, 'delete_empty_block_cm')
    const trigger = {preventDefault: vi.fn()} as unknown as ActionTrigger

    await action.handler({
      block: env.repo.block('empty'),
      editorView: emptyEditorView(),
      uiStateBlock,
      scopeRootId: 'root',
    } satisfies CodeMirrorEditModeDependencies, trigger)

    expect(trigger.preventDefault).toHaveBeenCalledTimes(1)
    expect(env.repo.block('empty').peek()).toBeNull()
    expect(env.repo.block('empty').peekRaw()?.deleted).toBe(true)
    expect(peekFocusedBlockLocation(uiStateBlock)?.blockId).toBe('prev')
    expect(uiStateBlock.peekProperty(editorSelection)).toEqual({
      blockId: 'prev',
      start: 'previous'.length,
    })
  })

  it('refuses to Backspace away the scope root even when it is empty', async () => {
    // Reachable from the keyboard: split the zoomed page at cursor 0 (its
    // content moves down), then Backspace at 0 in the now-empty root —
    // without the canMergeUp guard the handler tombstoned the whole
    // rendered surface.
    // This gates the BACKSPACE gesture, which means "consume this block and
    // put the cursor on the previous visible one" and has nowhere to land at
    // the scope root. An explicit Delete on the same block IS allowed — that's
    // page deletion (see the delete_block tests below).
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0', content: ''})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'child', content: 'child'})

    const uiStateBlock = env.repo.block('ui')
    await uiStateBlock.set(topLevelBlockIdProp, 'root')
    await focusBlock(uiStateBlock, 'root')

    const action = findEditModeAction(env.repo, 'delete_empty_block_cm')
    const trigger = {preventDefault: vi.fn()} as unknown as ActionTrigger

    await action.handler({
      block: env.repo.block('root'),
      editorView: emptyEditorView(),
      uiStateBlock,
      scopeRootId: 'root',
    } satisfies CodeMirrorEditModeDependencies, trigger)

    expect(trigger.preventDefault).not.toHaveBeenCalled()
    expect(env.repo.block('root').peek()).not.toBeNull()
    expect(env.repo.block('root').peekRaw()?.deleted).toBe(false)
  })

  it('Backspace on an empty block consults the deletion guards', async () => {
    // Not the scope root, so `canMergeUp` is true and this path used to run
    // straight to `block.delete()`. That let a daily note rendered as a child
    // (its natural place, under the Journal) be destroyed by emptying its title
    // and pressing Backspace — straight past the veto.
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0', content: 'r'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'first', content: 'first'})
    await env.repo.mutate.createChild({parentId: 'root', id: 'protected', content: ''})

    const uiStateBlock = env.repo.block('ui')
    await uiStateBlock.set(topLevelBlockIdProp, 'root')
    env.repo.setFacetRuntime(resolveFacetRuntimeSync([
      // setFacetRuntime REPLACES the registries, so the kernel data
      // contribution has to be re-included or `childIds` stops resolving.
      kernelDataExtension,
      blockDeletionGuardsFacet.of(
        block => (block.id === 'protected' ? 'Nope.' : null),
        {source: 'test'},
      ),
    ]))

    const action = findEditModeAction(env.repo, 'delete_empty_block_cm')
    await action.handler({
      block: env.repo.block('protected'),
      editorView: emptyEditorView(),
      uiStateBlock,
      scopeRootId: 'root',
    } satisfies CodeMirrorEditModeDependencies, {preventDefault: vi.fn()} as unknown as ActionTrigger)

    expect(await isBlockDeleted(env.repo, 'protected')).toBe(false)
    // Focus must not have moved for a delete that never happened.
    expect(peekFocusedBlockLocation(uiStateBlock)?.blockId).not.toBe('first')
  })

  it('Backspace on an emptied block with a big subtree asks before moving the cursor', async () => {
    // An emptied block can still hold a page's worth of content. Deleting that
    // line of the confirm call leaves every existing test here green, because
    // they all use fixtures far below the threshold.
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0', content: 'r'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'first', content: 'first'})
    await env.repo.mutate.createChild({parentId: 'root', id: 'emptied', content: ''})
    for (let i = 0; i < BULK_DELETE_CONFIRM_THRESHOLD; i++) {
      await env.repo.mutate.createChild({parentId: 'emptied', id: `kid-${i}`, content: `kid ${i}`})
    }

    const uiStateBlock = env.repo.block('ui')
    await uiStateBlock.set(topLevelBlockIdProp, 'root')

    const action = findEditModeAction(env.repo, 'delete_empty_block_cm')
    const handling = action.handler({
      block: env.repo.block('emptied'),
      editorView: emptyEditorView(),
      uiStateBlock,
      scopeRootId: 'root',
    } satisfies CodeMirrorEditModeDependencies, {preventDefault: vi.fn()} as unknown as ActionTrigger)

    await vi.waitFor(() => expect(getDialogQueue()).toHaveLength(1))
    // The cursor must still be where the user left it while the question is up.
    expect(peekFocusedBlockLocation(uiStateBlock)?.blockId).not.toBe('first')
    getDialogQueue()[0].finalize(null)
    await handling

    expect(await isBlockDeleted(env.repo, 'emptied')).toBe(false)
    expect(await isBlockDeleted(env.repo, 'kid-0')).toBe(false)
    expect(peekFocusedBlockLocation(uiStateBlock)?.blockId).not.toBe('first')
  })

  it('leaves the cursor put when the delete is refused after the landing spot is read', async () => {
    // The landing spot must be read while the tree is live, but moving the
    // cursor there before the delete is confirmed is how a block that survives
    // looks like it vanished.
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0', content: 'r'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'first', content: 'first'})
    await env.repo.mutate.createChild({parentId: 'root', id: 'emptied', content: ''})

    const uiStateBlock = env.repo.block('ui')
    await uiStateBlock.set(topLevelBlockIdProp, 'root')
    await focusBlock(uiStateBlock, 'emptied')

    // Start refusing from inside the landing read — the window this ordering
    // exists for. `repo.block(id)` is identity-stable, so the instance spy
    // catches the load `beforeWrite` actually makes.
    const prev = env.repo.block('first')
    const realLoad = prev.load.bind(prev)
    vi.spyOn(prev, 'load').mockImplementation(async () => {
      const data = await realLoad()
      env.repo.setFacetRuntime(resolveFacetRuntimeSync([
        kernelDataExtension,
        blockDeletionGuardsFacet.of(
          block => (block.id === 'emptied' ? 'Nope.' : null),
          {source: 'test'},
        ),
      ]))
      return data
    })

    const action = findEditModeAction(env.repo, 'delete_empty_block_cm')
    await action.handler({
      block: env.repo.block('emptied'),
      editorView: emptyEditorView(),
      uiStateBlock,
      scopeRootId: 'root',
    } satisfies CodeMirrorEditModeDependencies, {preventDefault: vi.fn()} as unknown as ActionTrigger)

    expect(await isBlockDeleted(env.repo, 'emptied')).toBe(false)
    expect(peekFocusedBlockLocation(uiStateBlock)?.blockId).toBe('emptied')
  })

  it('Delete on a big subtree raises its question outside the view transition', async () => {
    // Pins the call site, not just the choke point: wrapping this handler in
    // `withMoveTransition` again — the shape it had before — renders the dialog
    // under the frozen snapshot, where it can never be clicked.
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0', content: 'r'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'doomed', content: 'doomed'})
    for (let i = 0; i < BULK_DELETE_CONFIRM_THRESHOLD; i++) {
      await env.repo.mutate.createChild({parentId: 'doomed', id: `kid-${i}`, content: `kid ${i}`})
    }

    const seen: string[] = []
    vi.spyOn(viewTransition, 'withMoveTransition').mockImplementation(async run => {
      seen.push(`transition:${getDialogQueue().length} pending`)
      await run()
    })

    const {deleteBlock} = createSharedBlockActions({repo: env.repo})
    const handling = deleteBlock.handler(
      {block: env.repo.block('doomed'), uiStateBlock: env.repo.block('ui'), scopeRootId: 'root'},
      {preventDefault: vi.fn()} as unknown as ActionTrigger,
    )

    await vi.waitFor(() => expect(getDialogQueue()).toHaveLength(1))
    expect(seen).toEqual([])
    getDialogQueue()[0].finalize(true)
    await handling

    expect(seen).toEqual(['transition:0 pending'])
    expect(await isBlockDeleted(env.repo, 'doomed')).toBe(true)
  })

  it('multi-select Delete refuses the whole selection when one block is guarded', async () => {
    // Matches cut. The fan-out is per-block, so without a batch preflight the
    // unguarded sibling was deleted and only the protected one survived —
    // `Delete` half-deleting a selection that `d` refuses wholesale.
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0', content: 'r'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'ordinary', content: 'ordinary'})
    await env.repo.mutate.createChild({parentId: 'root', id: 'protected', content: 'protected'})

    const uiStateBlock = env.repo.block('ui')
    env.repo.setFacetRuntime(resolveFacetRuntimeSync([
      kernelDataExtension,
      blockDeletionGuardsFacet.of(
        block => (block.id === 'protected' ? 'Nope.' : null),
        {source: 'test'},
      ),
    ]))

    await uiStateBlock.set(selectionStateProp, {
      ...selectionStateProp.defaultValue,
      selectedBlockIds: ['ordinary', 'protected'],
    })

    const action = findMultiSelectAction(env.repo, 'multi_select.delete_block')
    await action.handler({
      uiStateBlock,
      selectedBlocks: [env.repo.block('ordinary'), env.repo.block('protected')],
      anchorBlock: null,
    } as MultiSelectModeDependencies, {preventDefault: vi.fn()} as unknown as ActionTrigger)

    expect(await isBlockDeleted(env.repo, 'protected')).toBe(false)
    expect(await isBlockDeleted(env.repo, 'ordinary')).toBe(false)
    // Refused: the selection is intact so the user can narrow it and retry.
    expect(uiStateBlock.peekProperty(selectionStateProp)?.selectedBlockIds)
      .toEqual(['ordinary', 'protected'])
  })

  it('multi-select Delete clears the selection, so the pane leaves multi-select', async () => {
    // MULTI_SELECT_MODE is modal and stays active while `selectedBlockIds` is
    // non-empty. Leaving the deleted ids there parked the pane in multi-select
    // over tombstones — nothing highlighted, every keystroke still routed to
    // multi-select handlers. `cut` cleared it; `Delete` did not.
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0', content: 'r'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'one', content: 'one'})
    await env.repo.mutate.createChild({parentId: 'root', id: 'two', content: 'two'})

    const uiStateBlock = env.repo.block('ui')
    await uiStateBlock.set(selectionStateProp, {
      ...selectionStateProp.defaultValue,
      selectedBlockIds: ['one', 'two'],
    })

    const action = findMultiSelectAction(env.repo, 'multi_select.delete_block')
    await action.handler({
      uiStateBlock,
      selectedBlocks: [env.repo.block('one'), env.repo.block('two')],
      anchorBlock: null,
    } as MultiSelectModeDependencies, {preventDefault: vi.fn()} as unknown as ActionTrigger)

    expect(await isBlockDeleted(env.repo, 'one')).toBe(true)
    expect(await isBlockDeleted(env.repo, 'two')).toBe(true)
    expect(uiStateBlock.peekProperty(selectionStateProp)?.selectedBlockIds).toEqual([])
  })

  it('cut deletes nothing: it writes the clipboard and arms the blocks to move, guarded ones too', async () => {
    // `cut_selected_blocks` (`$mod+x`, `d`) deletes nothing, so the deletion
    // guards and the bulk-delete confirmation don't apply to it.
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0', content: 'r'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'ordinary', content: 'ordinary'})
    await env.repo.mutate.createChild({parentId: 'root', id: 'protected', content: 'protected'})

    const uiStateBlock = env.repo.block('ui')
    env.repo.setFacetRuntime(resolveFacetRuntimeSync([
      // setFacetRuntime REPLACES the registries, so the kernel data
      // contribution has to be re-included or `childIds` stops resolving.
      kernelDataExtension,
      blockDeletionGuardsFacet.of(
        block => (block.id === 'protected' ? 'Nope.' : null),
        {source: 'test'},
      ),
    ]))

    await uiStateBlock.set(selectionStateProp, {
      ...selectionStateProp.defaultValue,
      selectedBlockIds: ['ordinary', 'protected'],
    })
    const write = vi.fn(async () => {})
    vi.stubGlobal('ClipboardItem', class { })
    vi.stubGlobal('navigator', {clipboard: {write}})
    disarmCut()

    const action = findMultiSelectAction(env.repo, 'cut_selected_blocks')
    await action.handler({
      uiStateBlock,
      selectedBlocks: [env.repo.block('ordinary'), env.repo.block('protected')],
      anchorBlock: null,
    } as MultiSelectModeDependencies, {preventDefault: vi.fn()} as unknown as ActionTrigger)

    expect(await isBlockDeleted(env.repo, 'ordinary')).toBe(false)
    expect(await isBlockDeleted(env.repo, 'protected')).toBe(false)
    expect(write).toHaveBeenCalledTimes(1)
    expect(getArmedCut()?.rootIds).toEqual(['ordinary', 'protected'])
    expect(uiStateBlock.peekProperty(selectionStateProp)?.selectedBlockIds).toEqual([])
    disarmCut()
    vi.unstubAllGlobals()
  })

  it('cut moves focus past the cut blocks, so a paste there is not inside the cut', async () => {
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0', content: 'r'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'cut-me', content: 'cut me'})
    await env.repo.mutate.createChild({parentId: 'cut-me', id: 'cut-child', content: 'child'})
    await env.repo.mutate.createChild({parentId: 'root', id: 'next', content: 'next'})
    const uiStateBlock = env.repo.block('ui')
    vi.stubGlobal('ClipboardItem', class { })
    vi.stubGlobal('navigator', {clipboard: {write: vi.fn(async () => {})}})
    disarmCut()

    const action = findMultiSelectAction(env.repo, 'cut_selected_blocks')
    await action.handler({
      uiStateBlock,
      selectedBlocks: [env.repo.block('cut-me')],
      anchorBlock: null,
      scopeRootId: 'root',
    } as MultiSelectModeDependencies, {preventDefault: vi.fn()} as unknown as ActionTrigger)

    await vi.waitFor(() =>
      expect(uiStateBlock.peekProperty(focusedBlockLocationProp)?.blockId).toBe('next'))
    disarmCut()
    vi.unstubAllGlobals()
  })

  it('cutting the last siblings focuses an earlier one, not another cut block', async () => {
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0', content: 'r'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    for (const id of ['keep', 'cut-1', 'cut-2']) {
      await env.repo.mutate.createChild({parentId: 'root', id, content: id})
    }
    const uiStateBlock = env.repo.block('ui')
    vi.stubGlobal('ClipboardItem', class { })
    vi.stubGlobal('navigator', {clipboard: {write: vi.fn(async () => {})}})
    disarmCut()

    const action = findMultiSelectAction(env.repo, 'cut_selected_blocks')
    await action.handler({
      uiStateBlock,
      selectedBlocks: [env.repo.block('cut-1'), env.repo.block('cut-2')],
      anchorBlock: null,
      scopeRootId: 'root',
    } as MultiSelectModeDependencies, {preventDefault: vi.fn()} as unknown as ActionTrigger)

    await vi.waitFor(() =>
      expect(uiStateBlock.peekProperty(focusedBlockLocationProp)?.blockId).toBe('keep'))
    disarmCut()
    vi.unstubAllGlobals()
  })

  it('a cut whose clipboard write is refused arms nothing and keeps the selection', async () => {
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0', content: 'r'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'ordinary', content: 'ordinary'})
    const uiStateBlock = env.repo.block('ui')
    await uiStateBlock.set(selectionStateProp, {
      ...selectionStateProp.defaultValue,
      selectedBlockIds: ['ordinary'],
    })
    vi.stubGlobal('ClipboardItem', class { })
    vi.stubGlobal('navigator', {clipboard: {write: vi.fn(async () => { throw new Error('NotAllowedError') })}})
    disarmCut()

    const action = findMultiSelectAction(env.repo, 'cut_selected_blocks')
    await action.handler({
      uiStateBlock,
      selectedBlocks: [env.repo.block('ordinary')],
      anchorBlock: null,
    } as MultiSelectModeDependencies, {preventDefault: vi.fn()} as unknown as ActionTrigger)

    expect(getArmedCut()).toBeNull()
    expect(uiStateBlock.peekProperty(selectionStateProp)?.selectedBlockIds).toEqual(['ordinary'])
    vi.unstubAllGlobals()
  })

  it('normal-mode cut that the clipboard refuses leaves the focused block and data intact', async () => {
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0', content: 'r'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'cut-me', content: 'cut me'})
    await env.repo.mutate.createChild({parentId: 'root', id: 'next', content: 'next'})
    const uiStateBlock = env.repo.block('ui')
    await uiStateBlock.set(topLevelBlockIdProp, 'root')
    await focusBlock(uiStateBlock, 'cut-me')
    vi.stubGlobal('ClipboardItem', class { })
    vi.stubGlobal('navigator', {clipboard: {write: vi.fn(async () => { throw new Error('NotAllowedError') })}})
    disarmCut()

    const action = findNormalModeAction(env.repo, 'cut_block')
    await action.handler({uiStateBlock, block: env.repo.block('cut-me'), scopeRootId: 'root'} satisfies BlockShortcutDependencies,
      {preventDefault: vi.fn()} as unknown as ActionTrigger)

    expect(getArmedCut()).toBeNull()
    expect(await isBlockDeleted(env.repo, 'cut-me')).toBe(false)
    expect(uiStateBlock.peekProperty(focusedBlockLocationProp)?.blockId).toBe('cut-me')
    vi.unstubAllGlobals()
  })

  it("merges a first child with children into its parent when it is the parent's only child", async () => {
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'parent', content: 'parent '})
    await env.repo.mutate.createChild({parentId: 'parent', id: 'current', content: 'current'})
    await env.repo.mutate.createChild({parentId: 'current', id: 'child', content: 'child'})

    const uiStateBlock = env.repo.block('ui')
    await uiStateBlock.set(topLevelBlockIdProp, 'root')
    await focusBlock(uiStateBlock, 'current')

    const action = findEditModeAction(env.repo, 'delete_empty_block_cm')
    const trigger = {preventDefault: vi.fn()} as unknown as ActionTrigger

    await action.handler({
      block: env.repo.block('current'),
      editorView: editorViewAt('current', 0),
      uiStateBlock,
      scopeRootId: 'root',
    } satisfies CodeMirrorEditModeDependencies, trigger)

    expect(trigger.preventDefault).toHaveBeenCalledTimes(1)
    expect(env.repo.block('parent').peek()?.content).toBe('parent current')
    expect(env.repo.block('current').peek()).toBeNull()
    expect(env.repo.block('current').peekRaw()?.deleted).toBe(true)
    expect(await childIds('parent')).toEqual(['child'])
    expect(env.repo.block('child').peek()?.deleted).toBe(false)
    expect(peekFocusedBlockLocation(uiStateBlock)?.blockId).toBe('parent')
    expect(uiStateBlock.peekProperty(editorSelection)).toEqual({
      blockId: 'parent',
      start: 'parent '.length,
    })
  })

  it('does not merge when both blocks have independent children', async () => {
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'parent', content: 'parent '})
    await env.repo.mutate.createChild({parentId: 'parent', id: 'current', content: 'current'})
    await env.repo.mutate.createChild({parentId: 'parent', id: 'sibling', content: 'sibling'})
    await env.repo.mutate.createChild({parentId: 'current', id: 'child', content: 'child'})

    const uiStateBlock = env.repo.block('ui')
    await uiStateBlock.set(topLevelBlockIdProp, 'root')
    await focusBlock(uiStateBlock, 'current')

    const action = findEditModeAction(env.repo, 'delete_empty_block_cm')
    const trigger = {preventDefault: vi.fn()} as unknown as ActionTrigger

    await action.handler({
      block: env.repo.block('current'),
      editorView: editorViewAt('current', 0),
      uiStateBlock,
      scopeRootId: 'root',
    } satisfies CodeMirrorEditModeDependencies, trigger)

    expect(trigger.preventDefault).not.toHaveBeenCalled()
    expect(env.repo.block('parent').peek()?.content).toBe('parent ')
    expect(env.repo.block('current').peek()?.deleted).toBe(false)
    expect(await childIds('parent')).toEqual(['current', 'sibling'])
    expect(await childIds('current')).toEqual(['child'])
  })

  it('a guarded next block is not merged away — and the editor is left untouched', async () => {
    // A merge DESTROYS the next block (`core.merge` soft-deletes its `from`),
    // so it needs the deletion guards. The editor assertion is the load-bearing
    // one: this handler re-arms CodeMirror with the concatenated text, and that
    // dispatch is a real doc change, so `onChange` → debounced `pushChange`
    // persists it. Guarding after the dispatch (as the first version did) left
    // a refused merge writing the merged content while the next block survived.
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'current', content: 'current'})
    await env.repo.mutate.createChild({parentId: 'root', id: 'protected', content: 'protected'})

    const uiStateBlock = env.repo.block('ui')
    await uiStateBlock.set(topLevelBlockIdProp, 'root')
    await focusBlock(uiStateBlock, 'current')
    env.repo.setFacetRuntime(resolveFacetRuntimeSync([
      kernelDataExtension,
      blockDeletionGuardsFacet.of(
        block => (block.id === 'protected' ? 'Nope.' : null),
        {source: 'test'},
      ),
    ]))

    const action = findEditModeAction(env.repo, 'merge_next_block_cm')
    const editorView = editorViewAt('current', 'current'.length)
    await action.handler({
      block: env.repo.block('current'),
      editorView,
      uiStateBlock,
      scopeRootId: 'root',
    } satisfies CodeMirrorEditModeDependencies, {preventDefault: vi.fn()} as unknown as ActionTrigger)

    expect(await isBlockDeleted(env.repo, 'protected')).toBe(false)
    expect(env.repo.block('current').peek()?.content).toBe('current')
    // No half-applied merge parked in the editor waiting to be flushed.
    expect(editorView.state.doc.toString()).toBe('current')
  })

  it('puts the editor text back when a Delete merge is refused', async () => {
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'current', content: 'current'})
    await env.repo.mutate.createChild({parentId: 'root', id: 'next', content: 'next'})
    env.repo.setRuntimeContributions(sameTxProcessorsFacet, 'test-refuse-merge', [defineSameTxProcessor({
      name: 'test.refuseMerge',
      watches: {kind: 'event', events: [CORE_BLOCK_MERGED_EVENT]},
      apply: async () => { throw new ProcessorRejection('refused', 'test.refused') },
    })])

    const uiStateBlock = env.repo.block('ui')
    await uiStateBlock.set(topLevelBlockIdProp, 'root')
    await focusBlock(uiStateBlock, 'current')
    const action = findEditModeAction(env.repo, 'merge_next_block_cm')
    const editorView = editorViewAt('current', 'current'.length)
    await expect(action.handler({
      block: env.repo.block('current'),
      editorView,
      uiStateBlock,
      scopeRootId: 'root',
    } satisfies CodeMirrorEditModeDependencies, {preventDefault: vi.fn()} as unknown as ActionTrigger))
      .rejects.toBeInstanceOf(ProcessorRejection)

    expect(await isBlockDeleted(env.repo, 'next')).toBe(false)
    // Left merged, the editor's next flush would copy `next` into this block.
    expect(editorView.state.doc.toString()).toBe('current')
    expect(editorView.state.selection.main.head).toBe('current'.length)
  })

  it('a guarded block is not merged away by Backspace at offset 0', async () => {
    // The Backspace twin of the above: this branch merges the CURRENT block
    // into the previous one, which destroys the current block.
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'first', content: 'first'})
    await env.repo.mutate.createChild({parentId: 'root', id: 'protected', content: 'protected'})

    const uiStateBlock = env.repo.block('ui')
    await uiStateBlock.set(topLevelBlockIdProp, 'root')
    await focusBlock(uiStateBlock, 'protected')
    env.repo.setFacetRuntime(resolveFacetRuntimeSync([
      kernelDataExtension,
      blockDeletionGuardsFacet.of(
        block => (block.id === 'protected' ? 'Nope.' : null),
        {source: 'test'},
      ),
    ]))

    const action = findEditModeAction(env.repo, 'delete_empty_block_cm')
    await action.handler({
      block: env.repo.block('protected'),
      editorView: editorViewAt('protected', 0),
      uiStateBlock,
      scopeRootId: 'root',
    } satisfies CodeMirrorEditModeDependencies, {preventDefault: vi.fn()} as unknown as ActionTrigger)

    expect(await isBlockDeleted(env.repo, 'protected')).toBe(false)
    expect(env.repo.block('first').peek()?.content).toBe('first')
  })

  it('merges the next block into the current block when pressing delete at block end', async () => {
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'current', content: 'current'})
    await env.repo.mutate.createChild({parentId: 'root', id: 'next', content: 'next'})

    const uiStateBlock = env.repo.block('ui')
    await uiStateBlock.set(topLevelBlockIdProp, 'root')
    await focusBlock(uiStateBlock, 'current')

    const action = findEditModeAction(env.repo, 'merge_next_block_cm')
    const trigger = {preventDefault: vi.fn()} as unknown as ActionTrigger
    const editorView = editorViewAt('current', 'current'.length)

    await action.handler({
      block: env.repo.block('current'),
      editorView,
      uiStateBlock,
      scopeRootId: 'root',
    } satisfies CodeMirrorEditModeDependencies, trigger)

    expect(trigger.preventDefault).toHaveBeenCalledTimes(1)
    expect(env.repo.block('current').peek()?.content).toBe('currentnext')
    expect(env.repo.block('next').peek()).toBeNull()
    expect(env.repo.block('next').peekRaw()?.deleted).toBe(true)
    // Focus stays in this block, caret parked at the join; the editor is
    // re-armed synchronously with the merged text so a debounced flush
    // can't roll it back.
    expect(editorView.state.doc.toString()).toBe('currentnext')
    expect(editorView.state.selection.main.from).toBe('current'.length)
    expect(peekFocusedBlockLocation(uiStateBlock)?.blockId).toBe('current')
    expect(uiStateBlock.peekProperty(editorSelection)).toEqual({
      blockId: 'current',
      start: 'current'.length,
    })
  })

  it('deletes an empty next block when pressing delete at block end', async () => {
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'current', content: 'current'})
    await env.repo.mutate.createChild({parentId: 'root', id: 'empty', content: ''})

    const uiStateBlock = env.repo.block('ui')
    await uiStateBlock.set(topLevelBlockIdProp, 'root')
    await focusBlock(uiStateBlock, 'current')

    const action = findEditModeAction(env.repo, 'merge_next_block_cm')
    const trigger = {preventDefault: vi.fn()} as unknown as ActionTrigger

    await action.handler({
      block: env.repo.block('current'),
      editorView: editorViewAt('current', 'current'.length),
      uiStateBlock,
      scopeRootId: 'root',
    } satisfies CodeMirrorEditModeDependencies, trigger)

    expect(trigger.preventDefault).toHaveBeenCalledTimes(1)
    expect(env.repo.block('current').peek()?.content).toBe('current')
    expect(env.repo.block('empty').peek()).toBeNull()
    expect(env.repo.block('empty').peekRaw()?.deleted).toBe(true)
  })

  describe.each(['extension', 'html-document'])('next to a %s block', type => {
    const seed = async (firstType?: string, secondType?: string) => {
      await env.repo.tx(async tx => {
        await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0'})
        await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
      }, {scope: ChangeScope.BlockDefault})
      await env.repo.mutate.createChild({parentId: 'root', id: 'first', content: 'first'})
      await env.repo.mutate.createChild({parentId: 'root', id: 'second', content: 'second'})
      await env.repo.tx(async tx => {
        if (firstType) await tx.update('first', {properties: {types: [firstType]}})
        if (secondType) await tx.update('second', {properties: {types: [secondType]}})
      }, {scope: ChangeScope.BlockDefault})
      const uiStateBlock = env.repo.block('ui')
      await uiStateBlock.set(topLevelBlockIdProp, 'root')
      return uiStateBlock
    }

    const expectBothIntact = () => {
      expect(env.repo.block('first').peek()?.content).toBe('first')
      expect(env.repo.block('second').peek()?.content).toBe('second')
    }

    it('Enter mid-source does not split it', async () => {
      const uiStateBlock = await seed(type, undefined)
      await focusBlock(uiStateBlock, 'first')
      await findEditModeAction(env.repo, 'split_block_cm').handler({
        block: env.repo.block('first'),
        editorView: editorViewAt('first', 2),
        uiStateBlock,
        scopeRootId: 'root',
      } satisfies CodeMirrorEditModeDependencies, {preventDefault: vi.fn()} as unknown as ActionTrigger)
      expectBothIntact()
      expect(await childIds('root')).toEqual(['first', 'second'])
    })

    it.each([
      ['prose, with source above', type, undefined],
      ['source, with prose above', undefined, type],
    ] as const)('Backspace at the start of %s does not join them', async (_name, firstType, secondType) => {
      const uiStateBlock = await seed(firstType, secondType)
      await focusBlock(uiStateBlock, 'second')
      await findEditModeAction(env.repo, 'delete_empty_block_cm').handler({
        block: env.repo.block('second'),
        editorView: editorViewAt('second', 0),
        uiStateBlock,
        scopeRootId: 'root',
      } satisfies CodeMirrorEditModeDependencies, {preventDefault: vi.fn()} as unknown as ActionTrigger)
      expectBothIntact()
    })

    it.each([
      ['prose, with source below', undefined, type],
      ['source, with prose below', type, undefined],
    ] as const)('Delete at the end of %s does not join them', async (_name, firstType, secondType) => {
      const uiStateBlock = await seed(firstType, secondType)
      await focusBlock(uiStateBlock, 'first')
      const editorView = editorViewAt('first', 'first'.length)
      await findEditModeAction(env.repo, 'merge_next_block_cm').handler({
        block: env.repo.block('first'),
        editorView,
        uiStateBlock,
        scopeRootId: 'root',
      } satisfies CodeMirrorEditModeDependencies, {preventDefault: vi.fn()} as unknown as ActionTrigger)
      expectBothIntact()
      expect(editorView.state.doc.toString()).toBe('first')
    })
  })

  it("merges an only child into its parent when pressing delete at the parent's end", async () => {
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'parent', content: 'parent '})
    await env.repo.mutate.createChild({parentId: 'parent', id: 'current', content: 'current'})
    await env.repo.mutate.createChild({parentId: 'current', id: 'child', content: 'child'})

    const uiStateBlock = env.repo.block('ui')
    await uiStateBlock.set(topLevelBlockIdProp, 'root')
    await focusBlock(uiStateBlock, 'parent')

    const action = findEditModeAction(env.repo, 'merge_next_block_cm')
    const trigger = {preventDefault: vi.fn()} as unknown as ActionTrigger

    await action.handler({
      block: env.repo.block('parent'),
      editorView: editorViewAt('parent ', 'parent '.length),
      uiStateBlock,
      scopeRootId: 'root',
    } satisfies CodeMirrorEditModeDependencies, trigger)

    expect(trigger.preventDefault).toHaveBeenCalledTimes(1)
    expect(env.repo.block('parent').peek()?.content).toBe('parent current')
    expect(env.repo.block('current').peek()).toBeNull()
    expect(env.repo.block('current').peekRaw()?.deleted).toBe(true)
    expect(await childIds('parent')).toEqual(['child'])
    expect(env.repo.block('child').peek()?.deleted).toBe(false)
    expect(peekFocusedBlockLocation(uiStateBlock)?.blockId).toBe('parent')
    expect(uiStateBlock.peekProperty(editorSelection)).toEqual({
      blockId: 'parent',
      start: 'parent '.length,
    })
  })

  it('does not merge the next block when both blocks have independent children', async () => {
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'a', content: 'a'})
    await env.repo.mutate.createChild({parentId: 'a', id: 'ac', content: 'ac'})
    await env.repo.mutate.createChild({parentId: 'root', id: 'b', content: 'b'})
    await env.repo.mutate.createChild({parentId: 'b', id: 'bc', content: 'bc'})
    // Collapse `a` so its next visible block is sibling `b` (not child `ac`),
    // putting two independent child lists on either side of the boundary.
    await env.repo.block('a').set(isCollapsedProp, true)

    const uiStateBlock = env.repo.block('ui')
    await uiStateBlock.set(topLevelBlockIdProp, 'root')
    await focusBlock(uiStateBlock, 'a')

    const action = findEditModeAction(env.repo, 'merge_next_block_cm')
    const trigger = {preventDefault: vi.fn()} as unknown as ActionTrigger

    await action.handler({
      block: env.repo.block('a'),
      editorView: editorViewAt('a', 'a'.length),
      uiStateBlock,
      scopeRootId: 'root',
    } satisfies CodeMirrorEditModeDependencies, trigger)

    expect(trigger.preventDefault).not.toHaveBeenCalled()
    expect(env.repo.block('a').peek()?.content).toBe('a')
    expect(env.repo.block('b').peek()?.deleted).toBe(false)
    expect(await childIds('a')).toEqual(['ac'])
    expect(await childIds('b')).toEqual(['bc'])
  })

  it('stands aside (no merge) when pressing delete at the end of the last visible block', async () => {
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'current', content: 'current'})

    const uiStateBlock = env.repo.block('ui')
    await uiStateBlock.set(topLevelBlockIdProp, 'root')
    await focusBlock(uiStateBlock, 'current')

    const action = findEditModeAction(env.repo, 'merge_next_block_cm')
    const trigger = {preventDefault: vi.fn()} as unknown as ActionTrigger

    await action.handler({
      block: env.repo.block('current'),
      editorView: editorViewAt('current', 'current'.length),
      uiStateBlock,
      scopeRootId: 'root',
    } satisfies CodeMirrorEditModeDependencies, trigger)

    expect(trigger.preventDefault).not.toHaveBeenCalled()
    expect(env.repo.block('current').peek()?.content).toBe('current')
    expect(env.repo.block('current').peek()?.deleted).toBe(false)
  })

  it('stands aside (no merge) when the caret is not at the block end', async () => {
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'current', content: 'current'})
    await env.repo.mutate.createChild({parentId: 'root', id: 'next', content: 'next'})

    const uiStateBlock = env.repo.block('ui')
    await uiStateBlock.set(topLevelBlockIdProp, 'root')
    await focusBlock(uiStateBlock, 'current')

    const action = findEditModeAction(env.repo, 'merge_next_block_cm')
    const trigger = {preventDefault: vi.fn()} as unknown as ActionTrigger

    await action.handler({
      block: env.repo.block('current'),
      // Caret mid-block, not at the end — CodeMirror's own forward-delete owns
      // this; the merge must stand aside or it would fire on every Delete.
      editorView: editorViewAt('current', 3),
      uiStateBlock,
      scopeRootId: 'root',
    } satisfies CodeMirrorEditModeDependencies, trigger)

    expect(trigger.preventDefault).not.toHaveBeenCalled()
    expect(env.repo.block('current').peek()?.content).toBe('current')
    expect(env.repo.block('next').peek()?.deleted).toBe(false)
  })

  it('stands aside (no merge) when there is a non-empty selection', async () => {
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'current', content: 'current'})
    await env.repo.mutate.createChild({parentId: 'root', id: 'next', content: 'next'})

    const uiStateBlock = env.repo.block('ui')
    await uiStateBlock.set(topLevelBlockIdProp, 'root')
    await focusBlock(uiStateBlock, 'current')

    const action = findEditModeAction(env.repo, 'merge_next_block_cm')
    const trigger = {preventDefault: vi.fn()} as unknown as ActionTrigger

    const editorView = editorViewAt('current', 'current'.length)
    // A selection that reaches the block end but is NOT empty — CodeMirror's
    // delete removes the selected range, so the merge must stand aside even
    // though `sel.to === doc.length`.
    editorView.dispatch({selection: {anchor: 2, head: 'current'.length}})

    await action.handler({
      block: env.repo.block('current'),
      editorView,
      uiStateBlock,
      scopeRootId: 'root',
    } satisfies CodeMirrorEditModeDependencies, trigger)

    expect(trigger.preventDefault).not.toHaveBeenCalled()
    expect(env.repo.block('current').peek()?.content).toBe('current')
    expect(env.repo.block('next').peek()?.deleted).toBe(false)
  })

  it('stands aside (no merge) when pressing delete at the end of the scope root', async () => {
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'child', content: 'child'})

    const uiStateBlock = env.repo.block('ui')
    await uiStateBlock.set(topLevelBlockIdProp, 'root')
    await focusBlock(uiStateBlock, 'root')

    const action = findEditModeAction(env.repo, 'merge_next_block_cm')
    const trigger = {preventDefault: vi.fn()} as unknown as ActionTrigger

    await action.handler({
      // The next visible block from the scope root is its own first child;
      // absorbing it up into the page/view header is refused (mirror of
      // Backspace refusing to merge the scope root upward).
      block: env.repo.block('root'),
      editorView: editorViewAt('', 0),
      uiStateBlock,
      scopeRootId: 'root',
    } satisfies CodeMirrorEditModeDependencies, trigger)

    expect(trigger.preventDefault).not.toHaveBeenCalled()
    expect(await childIds('root')).toEqual(['child'])
    expect(env.repo.block('child').peek()?.deleted).toBe(false)
  })

  it('absorbs the next block into an empty current block on delete at block end', async () => {
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'current', content: ''})
    await env.repo.mutate.createChild({parentId: 'root', id: 'next', content: 'next'})

    const uiStateBlock = env.repo.block('ui')
    await uiStateBlock.set(topLevelBlockIdProp, 'root')
    await focusBlock(uiStateBlock, 'current')

    const action = findEditModeAction(env.repo, 'merge_next_block_cm')
    const trigger = {preventDefault: vi.fn()} as unknown as ActionTrigger

    await action.handler({
      // Forward-delete on an empty block pulls the next block's text up into
      // it (a text editor's Delete on an empty line) — unlike Backspace-on-
      // empty, which deletes the empty block and moves focus up.
      block: env.repo.block('current'),
      editorView: editorViewAt('', 0),
      uiStateBlock,
      scopeRootId: 'root',
    } satisfies CodeMirrorEditModeDependencies, trigger)

    expect(trigger.preventDefault).toHaveBeenCalledTimes(1)
    expect(env.repo.block('current').peek()?.content).toBe('next')
    expect(env.repo.block('next').peek()).toBeNull()
    expect(env.repo.block('next').peekRaw()?.deleted).toBe(true)
  })

  it("re-homes a folded-up child's own children in order when delete merges an only child", async () => {
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'parent', content: 'parent '})
    await env.repo.mutate.createChild({parentId: 'parent', id: 'current', content: 'current'})
    await env.repo.mutate.createChild({parentId: 'current', id: 'c1', content: 'c1'})
    await env.repo.mutate.createChild({parentId: 'current', id: 'c2', content: 'c2'})

    const uiStateBlock = env.repo.block('ui')
    await uiStateBlock.set(topLevelBlockIdProp, 'root')
    await focusBlock(uiStateBlock, 'parent')

    const action = findEditModeAction(env.repo, 'merge_next_block_cm')
    const trigger = {preventDefault: vi.fn()} as unknown as ActionTrigger

    await action.handler({
      block: env.repo.block('parent'),
      editorView: editorViewAt('parent ', 'parent '.length),
      uiStateBlock,
      scopeRootId: 'root',
    } satisfies CodeMirrorEditModeDependencies, trigger)

    expect(trigger.preventDefault).toHaveBeenCalledTimes(1)
    expect(env.repo.block('parent').peek()?.content).toBe('parent current')
    expect(env.repo.block('current').peek()).toBeNull()
    // `current` was parent's only child, so its grandchildren take its slot —
    // re-homed under parent with their relative order preserved.
    expect(await childIds('parent')).toEqual(['c1', 'c2'])
  })

  it('splits a middle block into a prefix sibling above and keeps focus on the suffix block', async () => {
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'current', content: 'left right'})
    await env.repo.mutate.createChild({parentId: 'current', id: 'child', content: 'child'})

    const uiStateBlock = env.repo.block('ui')
    await uiStateBlock.set(topLevelBlockIdProp, 'root')
    await focusBlock(uiStateBlock, 'current')

    const editorView = editorViewAt('left right', 'left '.length)
    const action = findEditModeAction(env.repo, 'split_block_cm')

    await action.handler({
      block: env.repo.block('current'),
      editorView,
      uiStateBlock,
      scopeRootId: 'root',
    } satisfies CodeMirrorEditModeDependencies, {preventDefault: vi.fn()} as unknown as ActionTrigger)

    const rootChildren = await childIds('root')
    const prefixId = rootChildren[0]

    expect(rootChildren).toEqual([prefixId, 'current'])
    expect(env.repo.block(prefixId).peek()?.content).toBe('left ')
    expect(env.repo.block('current').peek()?.content).toBe('right')
    expect(await childIds(prefixId)).toEqual([])
    expect(await childIds('current')).toEqual(['child'])
    expect(editorView.state.doc.toString()).toBe('right')
    expect(editorView.state.selection.main.head).toBe(0)
    expect(peekFocusedBlockLocation(uiStateBlock)?.blockId).toBe('current')
    expect(uiStateBlock.peekProperty(editorSelection)).toEqual({
      blockId: 'current',
      start: 0,
    })
  })

  it.each(['anchor moves', 'caret moves on', 'caret moves back', 'editor text changes'] as const)('keeps the editor whole if the %s while a split resolves', async change => {
    const {repo} = env
    await repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0'})
      await tx.create({id: 'other', workspaceId: WS, parentId: 'root', orderKey: 'a1'})
      await tx.create({id: 'source', workspaceId: WS, parentId: 'root', orderKey: 'a2', content: 'left right'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    let announce!: () => void
    let release!: () => void
    const ready = new Promise<void>(resolve => { announce = resolve })
    const resolveInsert = new Promise<void>(resolve => { release = resolve })
    repo.setRuntimeContributions(childrenViewFacet, 'test.delayed-insert', [({parent}) => parent.id === 'root' && {
      id: 'test.delayed-insert',
      read: () => ({load: async () => ['other', 'source']}),
      insert: async () => {
        announce()
        await resolveInsert
        return undefined
      },
    }])
    const uiStateBlock = repo.block('ui')
    await focusBlock(uiStateBlock, 'source')
    const view = editorViewAt('left right', 5)
    const action = findEditModeAction(repo, 'split_block_cm')
    const pending = action.handler({block: repo.block('source'), editorView: view, uiStateBlock, scopeRootId: 'root'},
      {preventDefault: vi.fn()} as unknown as ActionTrigger)
    await ready
    if (change === 'anchor moves') await repo.mutate.move({id: 'source', parentId: 'other', position: {kind: 'first'}})
    const movedTo = {'caret moves on': 7, 'caret moves back': 3}[change as string]
    if (movedTo !== undefined) view.dispatch({selection: {anchor: movedTo}})
    if (change === 'editor text changes') view.dispatch({changes: {from: 10, to: 10, insert: '!'}})
    release()
    await pending

    expect(view.state.doc.toString()).toBe(change === 'editor text changes' ? 'left right!' : 'left right')
    expect(view.state.selection.main.head).toBe(movedTo ?? 5)
    expect(await childIds('root')).toEqual(change === 'anchor moves' ? ['other'] : ['other', 'source'])
    expect(await childIds('other')).toEqual(change === 'anchor moves' ? ['source'] : [])
  })

  it.each([
    {gesture: 'Enter at the end', content: 'a'},
    {gesture: 'empty Enter', content: ''},
  ])('creates a sibling when typing follows $gesture before its write', async ({content}) => {
    const {repo} = env
    await repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0'})
      await tx.create({id: 'source', workspaceId: WS, parentId: 'root', orderKey: 'a0', content})
      await tx.create({id: 'next', workspaceId: WS, parentId: 'root', orderKey: 'a1', content: 'next'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})

    const uiStateBlock = repo.block('ui')
    const editorView = editorViewAt(content, content.length)
    try {
      const pending = findEditModeAction(repo, 'split_block_cm').handler({
        block: repo.block('source'), editorView, uiStateBlock, scopeRootId: 'root',
      }, {preventDefault: vi.fn()} as unknown as ActionTrigger)
      editorView.dispatch({changes: {from: content.length, insert: 'x'}, selection: {anchor: content.length + 1}})
      await pending

      const children = await childIds('root')
      const insertedId = children[1]
      expect(children).toEqual(['source', insertedId, 'next'])
      expect(await repo.load(insertedId)).toMatchObject({parentId: 'root', content: ''})
      expect((await repo.load('source'))?.content).toBe(content)
      expect(editorView.state.doc.toString()).toBe(content + 'x')
      expect(editorView.state.selection.main.head).toBe(content.length + 1)
      expect(peekFocusedBlockLocation(uiStateBlock)?.blockId).toBe(insertedId)
    } finally {
      editorView.destroy()
    }
  })

  // Scope-root behaviour: when the focused block is the root of the
  // surface's visible subtree (e.g. a backlink entry's shown block,
  // where scopeRootId === the block's own id) a "new block below" must
  // land as a first child so it stays visible — a sibling would be
  // created outside the surface. These mirror what happens for a
  // panel's top-level block but now key off scopeRootId, so any nested
  // surface gets the same behaviour.
  it('creates a first child (not a sibling) when Enter is pressed at the end of a scope-root block', async () => {
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'shown', content: 'shown'})

    const uiStateBlock = env.repo.block('ui')
    await focusBlock(uiStateBlock, 'shown')

    const action = findEditModeAction(env.repo, 'split_block_cm')
    await action.handler({
      block: env.repo.block('shown'),
      editorView: editorViewAt('shown', 'shown'.length),
      uiStateBlock,
      // The shown block is its own scope root (no children yet).
      scopeRootId: 'shown',
    } satisfies CodeMirrorEditModeDependencies, {preventDefault: vi.fn()} as unknown as ActionTrigger)

    // New block lands as a child of the scope root, not a sibling under root.
    expect(await childIds('root')).toEqual(['shown'])
    expect(await childIds('shown')).toHaveLength(1)
  })

  it('reveals a COLLAPSED scope-root block when Enter creates its first child', async () => {
    // A nested scope root (backlink/embed) isn't isTopLevel, so a
    // collapsed root would hide the new child inside a closed
    // Collapsible. Enter must reveal the root so the inserted+focused
    // block is visible.
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'shown', content: 'shown'})
    await env.repo.mutate.createChild({parentId: 'shown', id: 'existing', content: 'existing'})
    await env.repo.mutate.setProperty({id: 'shown', schema: isCollapsedProp, value: true})

    const uiStateBlock = env.repo.block('ui')
    await focusBlock(uiStateBlock, 'shown')

    const action = findEditModeAction(env.repo, 'split_block_cm')
    await action.handler({
      block: env.repo.block('shown'),
      editorView: editorViewAt('shown', 'shown'.length),
      uiStateBlock,
      scopeRootId: 'shown',
    } satisfies CodeMirrorEditModeDependencies, {preventDefault: vi.fn()} as unknown as ActionTrigger)

    // Root revealed, and the new block is its first child (above 'existing').
    expect(env.repo.block('shown').peek()?.properties[isCollapsedProp.name]).toBe(false)
    const children = await childIds('shown')
    expect(children).toHaveLength(2)
    expect(children[1]).toBe('existing')
  })

  it('keeps the before-text in a scope-root block and pushes the suffix into a new first child on mid-text split', async () => {
    // A normal mid-text split makes the before-text a preceding sibling;
    // at the scope root that sibling is outside the surface, so the root
    // keeps the before-text and the continuation becomes its first child.
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'shown', content: 'left right'})
    await env.repo.mutate.createChild({parentId: 'shown', id: 'existing', content: 'existing'})

    const uiStateBlock = env.repo.block('ui')
    await focusBlock(uiStateBlock, 'shown')

    const editorView = editorViewAt('left right', 'left '.length)
    const action = findEditModeAction(env.repo, 'split_block_cm')
    await action.handler({
      block: env.repo.block('shown'),
      editorView,
      uiStateBlock,
      scopeRootId: 'shown',
    } satisfies CodeMirrorEditModeDependencies, {preventDefault: vi.fn()} as unknown as ActionTrigger)

    // Root unchanged in the parent's children; before-text stays in it.
    expect(await childIds('root')).toEqual(['shown'])
    expect(env.repo.block('shown').peek()?.content).toBe('left ')

    // Suffix lands as the new first child, ahead of the existing child.
    const children = await childIds('shown')
    const suffixId = children[0]
    expect(children).toEqual([suffixId, 'existing'])
    expect(env.repo.block(suffixId).peek()?.content).toBe('right')

    // Editor and focus follow the suffix block.
    expect(editorView.state.doc.toString()).toBe('left ')
    expect(peekFocusedBlockLocation(uiStateBlock)?.blockId).toBe(suffixId)
    expect(uiStateBlock.peekProperty(editorSelection)).toEqual({blockId: suffixId, start: 0})
  })

  it.each([
    {what: 'text before the caret was replaced', from: 0, to: 2, insert: 'bbb'},
    // The same letters read as unchanged text on both sides of the caret.
    {what: 'text before the caret was deleted', from: 1, to: 2, insert: ''},
  ])('Enter does nothing if $what since it was pressed', async ({from, to, insert}) => {
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0'})
      await tx.create({id: 'current', workspaceId: WS, parentId: 'root', orderKey: 'a0', content: 'aaa'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    const editorView = editorViewAt('aaa', 2)
    const pending = findEditModeAction(env.repo, 'split_block_cm').handler({
      block: env.repo.block('current'), editorView, uiStateBlock: env.repo.block('ui'), scopeRootId: 'root',
    }, {preventDefault: vi.fn()} as unknown as ActionTrigger)
    editorView.dispatch({changes: {from, to, insert}, selection: {anchor: from + insert.length}})
    await pending

    expect(editorView.state.doc.toString()).toBe(`${insert}${from === 0 ? '' : 'a'}a`)
    expect(await childIds('root')).toEqual(['current'])
    expect((await env.repo.load('current'))?.content).toBe('aaa')
  })

  it('tells a view that inserts on its own that the caret has left the split point', async () => {
    const {repo} = env
    await repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0'})
      await tx.create({id: 'source', workspaceId: WS, parentId: 'root', orderKey: 'a0', content: 'left right'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    const editorView = editorViewAt('left right', 5)
    const answers: boolean[] = []
    repo.setRuntimeContributions(childrenViewFacet, 'test.own-insert', [({parent}) => parent.id === 'root' && {
      id: 'test.own-insert',
      read: () => ({load: async () => ['source']}),
      insert: async (_ctx, request) => {
        const ask = async () => { answers.push(await repo.tx(tx => request.stillCurrent(tx), {scope: ChangeScope.BlockDefault})) }
        await ask()
        editorView.dispatch({selection: {anchor: 7}})
        await ask()
        return null
      },
    }])
    await findEditModeAction(repo, 'split_block_cm').handler({
      block: repo.block('source'), editorView, uiStateBlock: repo.block('ui'), scopeRootId: 'root',
    }, {preventDefault: vi.fn()} as unknown as ActionTrigger)

    expect(answers).toEqual([true, false])
  })

  it('carries text typed right after Enter into the child a scope-root split makes', async () => {
    await env.repo.tx(async tx => {
      await tx.create({id: 'shown', workspaceId: WS, parentId: null, orderKey: 'a0', content: 'left right'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    const uiStateBlock = env.repo.block('ui')
    const editorView = editorViewAt('left right', 'left '.length)
    const pending = findEditModeAction(env.repo, 'split_block_cm').handler({
      block: env.repo.block('shown'), editorView, uiStateBlock, scopeRootId: 'shown',
    }, {preventDefault: vi.fn()} as unknown as ActionTrigger)
    editorView.dispatch(editorView.state.replaceSelection('new '))
    await pending

    const [child] = await childIds('shown')
    expect((await env.repo.load('shown'))?.content).toBe('left ')
    expect((await env.repo.load(child))?.content).toBe('new right')
    expect(editorView.state.doc.toString()).toBe('left ')
    expect(uiStateBlock.peekProperty(editorSelection)).toEqual({blockId: child, start: 'new '.length})
  })

  // A split takes one half out of the editor in its transaction, so one that
  // fails after that must put it back, or the editor's next flush would save
  // only the other half.
  it.each([
    ['a mid-text split', 'root'],
    ['a scope-root split', 'current'],
  ])('puts the whole text back in the editor when %s is refused', async (_shape, scopeRootId) => {
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'current', content: 'left right'})
    env.repo.setRuntimeContributions(sameTxProcessorsFacet, 'test-refuse-split', [defineSameTxProcessor({
      name: 'test.refuseSplit',
      watches: {kind: 'event', events: [CORE_BLOCK_SPLIT_EVENT]},
      apply: async () => { throw new ProcessorRejection('refused', 'test.refused') },
    })])

    const uiStateBlock = env.repo.block('ui')
    await focusBlock(uiStateBlock, 'current')
    const editorView = editorViewAt('left right', 'left '.length)
    const action = findEditModeAction(env.repo, 'split_block_cm')
    await expect(action.handler({
      block: env.repo.block('current'),
      editorView,
      uiStateBlock,
      scopeRootId,
    } satisfies CodeMirrorEditModeDependencies, {preventDefault: vi.fn()} as unknown as ActionTrigger))
      .rejects.toBeInstanceOf(ProcessorRejection)

    expect(editorView.state.doc.toString()).toBe('left right')
    expect(editorView.state.selection.main.head).toBe('left '.length)
    expect(env.repo.block('current').peek()?.content).toBe('left right')
    expect(await childIds('root')).toEqual(['current'])
  })

  // The editor stays editable while a split's or merge's transaction runs, so
  // one that an alias collision refuses must keep what was typed meanwhile, and
  // nothing else: the editor's next flush saves whatever it is left showing.
  // Each gesture renames an aliased block to the name `taken` holds.
  it.each([
    {
      shape: 'a scope-root split, typed into', actionId: 'split_block_cm', blockId: 'page', taken: 'Alpha',
      text: 'Alpha Beta', caret: 'Alpha'.length, rewritten: 'Alpha', typedAt: 'Alpha'.length, typed: '!',
      restored: 'Alpha! Beta', restoredCaret: 'Alpha!'.length,
    },
    {
      shape: 'a mid-text split, typed into', actionId: 'split_block_cm', blockId: 'current', taken: 'Beta',
      text: 'Alpha Beta', caret: 'Alpha '.length, rewritten: 'Beta', typedAt: 0, typed: '!',
      restored: 'Alpha !Beta', restoredCaret: 'Alpha !'.length,
    },
    {
      shape: 'a Delete merge, typed into at the join', actionId: 'merge_next_block_cm', blockId: 'current', taken: 'Alpha Beta',
      text: 'Alpha', caret: 'Alpha'.length, rewritten: 'Alpha Beta', typedAt: 'Alpha'.length, typed: '!',
      restored: 'Alpha!', restoredCaret: 'Alpha!'.length,
    },
    // The next block still holds what the merge pulled in: only `!` is new.
    {
      shape: 'a Delete merge, typed into past the join', actionId: 'merge_next_block_cm', blockId: 'current', taken: 'Alpha Beta',
      text: 'Alpha', caret: 'Alpha'.length, rewritten: 'Alpha Beta', typedAt: 'Alpha B'.length, typed: '!',
      restored: 'Alpha!', restoredCaret: 'Alpha!'.length,
    },
    {
      shape: 'a Delete merge, caret moved past the join', actionId: 'merge_next_block_cm', blockId: 'current', taken: 'Alpha Beta',
      text: 'Alpha', caret: 'Alpha'.length, rewritten: 'Alpha Beta', typedAt: 'Alpha B'.length, typed: '',
      restored: 'Alpha', restoredCaret: 'Alpha'.length,
    },
  ])('keeps what the user did while $shape runs, when an alias collision refuses it', async ({
    actionId, blockId, taken, text, caret, rewritten, typedAt, typed, restored, restoredCaret,
  }) => {
    const meanwhile = vi.fn()
    env.repo.setRuntimeContributions(sameTxProcessorsFacet, 'test-alias-sync', [
      defineSameTxProcessor({
        name: 'test.typeMeanwhile',
        watches: {kind: 'event', events: [CORE_BLOCK_SPLIT_EVENT, CORE_BLOCK_MERGED_EVENT]},
        apply: async () => { meanwhile() },
      }),
      ...aliasSameTxProcessors,
    ])
    const aliased = async (id: string, title: string, parentId: string | null, orderKey: string) => {
      await env.repo.tx(async tx => {
        await tx.create({id, workspaceId: WS, parentId, orderKey, content: title})
        await tx.setProperty(id, aliasesProp, [title])
      }, {scope: ChangeScope.BlockDefault})
    }
    await aliased('taken', taken, null, 'z1')
    await aliased('page', blockId === 'page' ? text : 'Page', null, 'a0')
    if (blockId === 'current') await aliased('current', text, 'page', 'a0')
    await env.repo.mutate.createChild({parentId: 'page', id: 'next', content: ' Beta'})
    await env.repo.tx(tx => tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'}), {scope: ChangeScope.BlockDefault})
    const uiStateBlock = env.repo.block('ui')
    await uiStateBlock.set(topLevelBlockIdProp, 'page')
    await focusBlock(uiStateBlock, blockId)

    const editorView = editorViewAt(text, caret)
    meanwhile.mockImplementation(() => {
      expect(editorView.state.doc.toString()).toBe(rewritten)
      editorView.dispatch({changes: {from: typedAt, insert: typed}, selection: {anchor: typedAt + typed.length}})
    })
    const gesture = findEditModeAction(env.repo, actionId).handler({
      block: env.repo.block(blockId),
      editorView,
      uiStateBlock,
      scopeRootId: 'page',
    } satisfies CodeMirrorEditModeDependencies, {preventDefault: vi.fn()} as unknown as ActionTrigger)
    await expect(gesture).rejects.toMatchObject({code: 'alias.collision'})
    expect(meanwhile).toHaveBeenCalledOnce()

    expect(editorView.state.doc.toString()).toBe(restored)
    expect(editorView.state.selection.main.head).toBe(restoredCaret)
    expect(env.repo.block(blockId).peek()?.content).toBe(text)
    expect(await isBlockDeleted(env.repo, 'next')).toBe(false)
    editorView.destroy()
  })

  it('makes Tab a no-op on a scope-root block', async () => {
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'first', content: 'first'})
    await env.repo.mutate.createChild({parentId: 'root', id: 'shown', content: 'shown'})

    const uiStateBlock = env.repo.block('ui')
    const action = findEditModeAction(env.repo, 'edit.cm.indent_block')
    await action.handler({
      block: env.repo.block('shown'),
      editorView: editorViewAt('shown', 0),
      uiStateBlock,
      // 'shown' is the scope root even though it has a previous sibling
      // ('first') in the real tree — indenting would escape the surface.
      scopeRootId: 'shown',
    } satisfies CodeMirrorEditModeDependencies, {preventDefault: vi.fn()} as unknown as ActionTrigger)

    // Unchanged: still a direct child of root, not reparented under 'first'.
    expect(await childIds('root')).toEqual(['first', 'shown'])
    expect(await childIds('first')).toEqual([])
  })

  it('deletes a block even without a scopeRootId (non-React action runners)', async () => {
    // scopeRootId only locates the post-delete focus target; imperative
    // runners (agent-runtime bridge) may not supply one, but the delete
    // itself must still happen.
    await env.repo.tx(async tx => {
      await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'root', id: 'victim', content: 'x'})

    const {deleteBlock} = createSharedBlockActions({repo: env.repo})
    await deleteBlock.handler(
      {block: env.repo.block('victim'), uiStateBlock: env.repo.block('ui')},
      {preventDefault: vi.fn()} as unknown as ActionTrigger,
    )

    expect(env.repo.block('victim').peek()).toBeNull()
    expect(env.repo.block('victim').peekRaw()?.deleted).toBe(true)
  })

  it('deletes the focal page when the pane is a real panel surface', async () => {
    // Delete on the panel's own page. The handler just deletes it (and its
    // subtree) — a real panel row carries a mounted PanelContentRecovery
    // watcher that navigates the pane off the tombstone separately, so the
    // handler no longer steers navigation itself.
    await env.repo.tx(async tx => {
      await tx.create({id: 'page', workspaceId: WS, parentId: null, orderKey: 'a0', content: 'page'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'page', id: 'child', content: 'child'})

    const rootUiState = await getUIStateBlock(env.repo, WS, USER, {})
    const layoutSession = await getLayoutSessionBlock(rootUiState, env.repo.activeLayoutSessionId)
    const panelId = await insertPanelRow(env.repo, layoutSession, 'page')
    const uiStateBlock = env.repo.block(panelId)

    const {deleteBlock} = createSharedBlockActions({repo: env.repo})
    await deleteBlock.handler(
      {block: env.repo.block('page'), uiStateBlock, scopeRootId: 'page'},
      {preventDefault: vi.fn()} as unknown as ActionTrigger,
    )

    expect(await isBlockDeleted(env.repo, 'page')).toBe(true)
    expect(await isBlockDeleted(env.repo, 'child')).toBe(true)
  })

  it('deletes the focal page headlessly too (no panel surface required)', async () => {
    // A bare UI-state block (agent bridge, fuzz harness) has no panel row and no
    // recovery watcher. The delete still goes through: deletion is not a
    // scope-relative decision, and the handler deliberately doesn't inspect the
    // surface — recovery is the surface's job, and a headless caller has no
    // surface to recover.
    await env.repo.tx(async tx => {
      await tx.create({id: 'page', workspaceId: WS, parentId: null, orderKey: 'a0', content: 'page'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})

    const uiStateBlock = env.repo.block('ui')
    await uiStateBlock.set(topLevelBlockIdProp, 'page')

    const {deleteBlock} = createSharedBlockActions({repo: env.repo})
    await deleteBlock.handler(
      {block: env.repo.block('page'), uiStateBlock, scopeRootId: 'page'},
      {preventDefault: vi.fn()} as unknown as ActionTrigger,
    )

    expect(await isBlockDeleted(env.repo, 'page')).toBe(true)
  })

  it('Shift+Up from the first bullet selects the whole page, and Delete then removes it', async () => {
    // Records ACCEPTED behaviour, deliberately, so it isn't left living only in
    // a fuzz-harness exclusion. `previousVisibleBlock` returns the parent even
    // when it is the scope root, and `validateSelectionHierarchy` keeps an
    // ancestor while dropping its descendants — so a second extend-up from a
    // page's first bullet COLLAPSES the selection onto the page rather than
    // growing it. Deleting then takes the page and its subtree.
    //
    // This is intended: the page renders highlighted while selected (the
    // selection background wraps `<Children/>`, so the whole subtree is
    // visibly shaded), and deleting a selected block has always taken its
    // subtree. If the collapse is ever made to stop at the scope root instead,
    // this test should fail and be rewritten — that's the point of it.
    await env.repo.tx(async tx => {
      await tx.create({id: 'page', workspaceId: WS, parentId: null, orderKey: 'a0', content: 'page'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'page', id: 'c1', content: 'first'})
    await env.repo.mutate.createChild({parentId: 'page', id: 'c2', content: 'second'})

    const uiStateBlock = env.repo.block('ui')
    await uiStateBlock.set(topLevelBlockIdProp, 'page')
    await focusBlock(uiStateBlock, 'c1')

    const {extendSelectionUp, deleteBlock} = createSharedBlockActions({repo: env.repo})
    const deps = {uiStateBlock, block: env.repo.block('c1'), scopeRootId: 'page'}
    const trigger = {preventDefault: vi.fn()} as unknown as ActionTrigger

    await extendSelectionUp.handler(deps, trigger)
    expect(uiStateBlock.peekProperty(selectionStateProp)?.selectedBlockIds).toEqual(['c1'])

    // Second press: collapses onto the page rather than extending.
    await extendSelectionUp.handler(deps, trigger)
    expect(uiStateBlock.peekProperty(selectionStateProp)?.selectedBlockIds).toEqual(['page'])

    await deleteBlock.handler(
      {uiStateBlock, block: env.repo.block('page'), scopeRootId: 'page'},
      trigger,
    )

    expect(await isBlockDeleted(env.repo, 'page')).toBe(true)
    expect(await isBlockDeleted(env.repo, 'c1')).toBe(true)
  })

  it('refuses when a registered deletion guard vetoes the block', async () => {
    // The guard facet is how daily-notes protects its get-or-create pages.
    // Multi-select delete fans out through this same handler, so it's covered
    // by the same check.
    await env.repo.tx(async tx => {
      await tx.create({id: 'protected', workspaceId: WS, parentId: null, orderKey: 'a0', content: 'p'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    env.repo.setFacetRuntime(resolveFacetRuntimeSync([
      // setFacetRuntime REPLACES the registries, so the kernel data
      // contribution has to be re-included or `childIds` stops resolving.
      kernelDataExtension,
      blockDeletionGuardsFacet.of(
        block => (block.id === 'protected' ? 'Nope.' : null),
        {source: 'test'},
      ),
    ]))

    const {deleteBlock} = createSharedBlockActions({repo: env.repo})
    await deleteBlock.handler(
      {block: env.repo.block('protected'), uiStateBlock: env.repo.block('ui'), scopeRootId: 'protected'},
      {preventDefault: vi.fn()} as unknown as ActionTrigger,
    )

    expect(await isBlockDeleted(env.repo, 'protected')).toBe(false)
  })

  it('deletes a non-focal scope root (a backlink/embed of another block)', async () => {
    // A block rendered as the scope root of a NESTED surface (an embed / backlink
    // entry of a different block than the pane's page) is an ordinary deletable
    // block — the nested surface just re-queries. It is NOT the focal page, so
    // it takes the normal delete path (no page-delete gating).
    await env.repo.tx(async tx => {
      await tx.create({id: 'page', workspaceId: WS, parentId: null, orderKey: 'a0', content: 'page'})
      await tx.create({id: 'ui', workspaceId: WS, parentId: null, orderKey: 'z0'})
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.createChild({parentId: 'page', id: 'embedded', content: 'embedded'})

    const uiStateBlock = env.repo.block('ui')
    // Panel shows 'page'; 'embedded' is the scope root of a nested embed surface.
    await uiStateBlock.set(topLevelBlockIdProp, 'page')

    const {deleteBlock} = createSharedBlockActions({repo: env.repo})
    await deleteBlock.handler(
      {block: env.repo.block('embedded'), uiStateBlock, scopeRootId: 'embedded'},
      {preventDefault: vi.fn()} as unknown as ActionTrigger,
    )

    expect(await isBlockDeleted(env.repo, 'embedded')).toBe(true)
  })
})

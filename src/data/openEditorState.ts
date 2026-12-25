/** What a block editor holds that the database does not have yet, kept per tab
 *  so an editor that is remounted (its row moved to another parent) carries on
 *  where the outgoing one stopped, and the request that brings DOM focus back.
 *
 *  Both the text and the caret are stored on a debounce, so the stored values
 *  lag the keys. */

import type { Block } from './block'
import type { EditorSelectionState } from './properties'
import { CallbackSet } from '@/utils/callbackSet'

/** Text typed in an editor, from the keystroke until its own write is stored,
 *  which a failed write leaves open. */
export interface TypedEdit {
  readonly text: string
  /** Set by {@link storeTypedEdit} alone. */
  stored: boolean
  /** Why its last write failed. Set by {@link storeTypedEdit} alone. */
  failure?: unknown
}

const unstoredEdits = new WeakMap<Block, TypedEdit>()
const editStoredListeners = new CallbackSet('editor-edit-stored')

/** What was last typed in an editor of `block`, while the store lacks it. */
export const unstoredEdit = (block: Block): TypedEdit | undefined => unstoredEdits.get(block)

export const typeEdit = (block: Block, text: string): TypedEdit => {
  const edit = {text, stored: false}
  unstoredEdits.set(block, edit)
  return edit
}

/** Rejects when the write fails, and the edit then stays the block's unstored
 *  one: dropping it would lose the text with the editor that shows it. */
export const storeTypedEdit = async (block: Block, edit: TypedEdit): Promise<void> => {
  edit.failure = undefined
  try {
    await block.setContent(edit.text)
  } catch (error) {
    edit.failure = error
    throw error
  }
  edit.stored = true
  // Every editor of the block shares the entry: a newer edit in it, whoever
  // typed it, waits for a write of its own.
  if (unstoredEdits.get(block) === edit) unstoredEdits.delete(block)
  editStoredListeners.notify()
}

/** Runs `listener` after a typed edit of any block has been stored. */
export const subscribeEditStored = (listener: () => void): (() => void) => editStoredListeners.add(listener)

/** Per ui-state block, where its last editor left the caret. */
const liveCarets = new WeakMap<Block, EditorSelectionState>()

export const liveEditorCaret = (uiStateBlock: Block): EditorSelectionState | undefined =>
  liveCarets.get(uiStateBlock)

export const recordLiveEditorCaret = (uiStateBlock: Block, caret: EditorSelectionState): void => {
  liveCarets.set(uiStateBlock, caret)
}

/** For `focusBlock`, the one way to place the caret: an editor reads the live
 *  caret before the stored one, so one left behind would hide the placement. */
export const dropLiveEditorCaret = (uiStateBlock: Block): void => {
  liveCarets.delete(uiStateBlock)
}

const focusRequests = new WeakMap<Block, number>()
const focusRequestListeners = new CallbackSet('editor-focus-request')

/** Give DOM focus to the editor of the block being edited on `uiStateBlock`'s
 *  surface. An editor that mounts takes focus by itself; this is for one that
 *  is already mounted and may have lost it. */
export const requestEditorFocus = (uiStateBlock: Block): void => {
  focusRequests.set(uiStateBlock, editorFocusRequests(uiStateBlock) + 1)
  focusRequestListeners.notify()
}

/** How many requests `uiStateBlock` has had: a snapshot that changes with each. */
export const editorFocusRequests = (uiStateBlock: Block): number => focusRequests.get(uiStateBlock) ?? 0

export const subscribeEditorFocusRequests = (listener: () => void): (() => void) =>
  focusRequestListeners.add(listener)

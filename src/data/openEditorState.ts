/** What a block editor holds that the database does not have yet, kept per tab
 *  so an editor that is remounted (its row moved to another parent) carries on
 *  where the outgoing one stopped, and the request that brings DOM focus back.
 *
 *  Both the text and the caret are stored on a debounce, so the stored values
 *  lag the keys. */

import type { Block } from './block'
import type { EditorSelectionState } from './properties'
import { CallbackSet } from '@/utils/callbackSet'

const unsavedText = new WeakMap<Block, string>()

/** What was last typed in an editor of `block` and is not saved yet. */
export const unsavedEditorText = (block: Block): string | undefined => unsavedText.get(block)

export const holdUnsavedEditorText = (block: Block, text: string): void => {
  unsavedText.set(block, text)
}

/** `text` needs no carrying over any more. Named, because every editor of the
 *  block shares the entry, and newer text in it waits for a save of its own. */
export const releaseUnsavedEditorText = (block: Block, text: string): void => {
  if (unsavedText.get(block) === text) unsavedText.delete(block)
}

export const saveEditorText = async (block: Block, text: string): Promise<void> => {
  try {
    await block.setContent(text)
  } finally {
    releaseUnsavedEditorText(block, text)
  }
}

/** Per ui-state block, where its last editor left the caret. */
const liveCarets = new WeakMap<Block, EditorSelectionState>()

export const liveEditorCaret = (uiStateBlock: Block): EditorSelectionState | undefined =>
  liveCarets.get(uiStateBlock)

export const recordLiveEditorCaret = (uiStateBlock: Block, caret: EditorSelectionState): void => {
  liveCarets.set(uiStateBlock, caret)
}

/** Whoever stores a caret placement calls this first: an editor reads the live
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

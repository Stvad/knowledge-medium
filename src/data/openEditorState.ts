/** What a block editor holds that the database does not have yet, kept per tab
 *  so an editor that is remounted (its row moved to another parent) carries on
 *  where the outgoing one stopped, and the request that brings DOM focus back.
 *
 *  Both the text and the caret are stored on a debounce, so the stored values
 *  lag the keys. */

import { ChangeScope } from './api'
import type { Block } from './block'
import type { EditorSelectionState } from './properties'
import { setContent } from './mutators'
import { CallbackSet } from '@/utils/callbackSet'

/** The edits one editor made since its text was last stored: each holds what the
 *  ones before it typed. */
export interface TypingRun {
  /** The stored content the run was typed over. */
  readonly over: string | undefined
  /** The run's text last handed to a write, which can be stored by now. */
  handed?: string
}

/** Text typed in an editor, from the keystroke until its own write is stored. */
export interface TypedEdit {
  readonly text: string
  readonly run: TypingRun
  /** Set by {@link storeTypedEdit} alone. */
  stored: boolean
}

const unstoredEdits = new WeakMap<Block, TypedEdit>()
const editStoredListeners = new CallbackSet('editor-edit-stored')

/** What was last typed in an editor of `block`, while the store lacks it. */
export const unstoredEdit = (block: Block): TypedEdit | undefined => unstoredEdits.get(block)

/** `previous` is the same editor's last edit, if any. */
export const typeEdit = (block: Block, text: string, previous: TypedEdit | null = null): TypedEdit => {
  const run = previous && !previous.stored ? previous.run : {over: block.peek()?.content}
  const edit = {text, run, stored: false}
  unstoredEdits.set(block, edit)
  return edit
}

export class ContentChangedError extends Error {
  constructor() {
    super('The block has changed since, so saving would replace the newer text.')
    this.name = 'ContentChangedError'
  }
}

/** Compared inside the write's own transaction: a write queued ahead of it is
 *  not in the cache yet. */
const setContentOver = (block: Block, text: string, over: string): Promise<void> =>
  block.repo.tx(async tx => {
    const stored = await tx.get(block.id)
    if (!stored || stored.deleted || stored.content !== over) throw new ContentChangedError()
    await tx.run(setContent, {id: block.id, content: text})
  }, {scope: ChangeScope.BlockDefault, description: `save typed text again on ${block.id}`})

/** Rejects when the write fails, and no later editor then starts from the edit:
 *  the stored content can have moved on, and one more key would save over it.
 *  With `over`, rejects with {@link ContentChangedError} unless that is the
 *  stored content. */
export const storeTypedEdit = async (block: Block, edit: TypedEdit, over?: string): Promise<void> => {
  try {
    await (over === undefined ? block.setContent(edit.text) : setContentOver(block, edit.text, over))
    edit.stored = true
  } finally {
    // Every editor of the block shares the entry: a newer edit in it, whoever
    // typed it, waits for a write of its own.
    if (unstoredEdits.get(block) === edit) unstoredEdits.delete(block)
  }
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

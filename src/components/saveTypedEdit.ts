/** Storing what was typed in a block editor, and saying so when that fails.
 *
 *  Each write is journaled before it starts (`@/data/pendingEditorJournal`),
 *  and the entry goes once its text is stored, held by a newer edit, reverted by
 *  a processor, or let go by the user, who copies it or closes the message. */
import { DeletedConflictError, ProcessorRejection } from '@/data/api'
import type { Block } from '@/data/block'
import {
  ContentChangedError,
  storeTypedEdit,
  unstoredEdit,
  type TypedEdit,
  type TypingRun,
} from '@/data/openEditorState.js'
import {
  dropJournaledEditorText,
  journalEditorText,
  type JournaledEditorText,
} from '@/data/pendingEditorJournal.js'
import { gestureFailureMessage } from '@/data/workspaceBinding.js'
import { writeTextToClipboard } from '@/utils/copy.js'
import { dismissToast, showError } from '@/utils/toast.js'

type Journaled = JournaledEditorText | null

/** Per block, the typing whose unsaved text a message is showing. */
const reports = new WeakMap<Block, {run: TypingRun; journaled: Journaled}>()
const toastId = (block: Block): string => `unsaved-text:${block.id}`

/** `bases` are the contents that can be stored when `content` is written. */
const journalTypedText = (block: Block, content: string, bases: ReadonlyArray<string | undefined>): Journaled => {
  const workspaceId = block.peek()?.workspaceId ?? block.repo.activeWorkspaceId
  if (workspaceId === null) return null
  return journalEditorText({
    blockId: block.id,
    workspaceId,
    userId: block.repo.user.id,
    content,
    bases: [...new Set(bases.filter(base => base !== undefined))],
  })
}

const dropJournaled = (journaled: Journaled): void => {
  if (journaled) dropJournaledEditorText(journaled)
}

const failureReason = (error: unknown): string =>
  error instanceof DeletedConflictError ? 'The block was deleted in the meantime.' : gestureFailureMessage(error)

/** Hold `edit`'s text in a message until it is stored or the user dismisses it.
 *  Trying again is offered only over the content that was stored when the write
 *  failed: anything else there by now is somebody's newer text. */
const reportUnsavedText = (
  block: Block,
  edit: TypedEdit,
  journaled: Journaled,
  why: string,
  retryOver?: string,
): void => {
  // This message replaces the one shown. Only text of the same run is held by
  // this one; any other stays journaled, to be shown on the next load.
  const shown = reports.get(block)
  if (shown?.run === edit.run && shown.journaled !== journaled) dropJournaled(shown.journaled)
  reports.set(block, {run: edit.run, journaled})
  const copy = {
    label: 'Copy text',
    onClick: () => {
      writeTextToClipboard(edit.text).then(() => dropJournaled(journaled), error => {
        console.error('[block-editor] copying unsaved text failed', error)
        reportUnsavedText(block, edit, journaled, why, retryOver)
      })
    },
  }
  const retry = {
    label: 'Try again',
    onClick: () => {
      // Typing whose own save is still to come would land on top of this write and drop its text.
      if (unstoredEdit(block)) reportUnsavedText(block, edit, journaled, new ContentChangedError().message)
      else void saveTypedEdit(block, edit, retryOver)
    },
  }
  showError(`Your text was not saved. ${why}`, {
    id: toastId(block),
    duration: Number.POSITIVE_INFINITY,
    action: retryOver === undefined ? copy : retry,
    cancel: retryOver === undefined ? undefined : copy,
    onDismiss: () => dropJournaled(journaled),
  })
}

/** Store `edit`, with `over` only if that is still the stored content. Never
 *  rejects: a failure is reported, with the text. Journals and starts the write
 *  synchronously: a page that is going away runs nothing later. */
export const saveTypedEdit = async (block: Block, edit: TypedEdit, over?: string): Promise<void> => {
  const {run} = edit
  const journaled = journalTypedText(block, edit.text, over === undefined ? [run.over, run.handed] : [over])
  run.handed = edit.text
  try {
    await storeTypedEdit(block, edit, over)
    dropJournaled(journaled)
    // Text typed after the failed edit in the same editor holds it too.
    const shown = reports.get(block)
    if (shown?.run === edit.run) {
      reports.delete(block)
      dropJournaled(shown.journaled)
      dismissToast(toastId(block))
    }
  } catch (error) {
    console.error('[block-editor] saving typed text failed', error)
    // A newer edit holds this text too, and reports its own write.
    const heldByNewerEdit = unstoredEdit(block)?.run === edit.run
    // The processor that rejected the write shows a toast of its own.
    if (heldByNewerEdit || error instanceof ProcessorRejection) {
      dropJournaled(journaled)
      return
    }
    const retryOver = error instanceof ContentChangedError ? undefined : block.peek()?.content
    reportUnsavedText(block, edit, journaled, failureReason(error), retryOver)
  }
}

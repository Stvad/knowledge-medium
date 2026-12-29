/** Storing what was typed in a block editor, and saying so when that fails. */
import { DeletedConflictError, ProcessorRejection } from '@/data/api'
import type { Block } from '@/data/block'
import { ContentChangedError, storeTypedEdit, unstoredEdit, type TypedEdit } from '@/data/openEditorState.js'
import { gestureFailureMessage } from '@/data/workspaceBinding.js'
import { writeTextToClipboard } from '@/utils/copy.js'
import { dismissToast, showError } from '@/utils/toast.js'

/** Per block, the typing whose unsaved text a message is showing. */
const reportedRuns = new WeakMap<Block, object>()
const toastId = (block: Block): string => `unsaved-text:${block.id}`

const failureReason = (error: unknown): string =>
  error instanceof DeletedConflictError ? 'The block was deleted in the meantime.' : gestureFailureMessage(error)

/** Hold `edit`'s text in a message until it is stored or the user dismisses it.
 *  Trying again is offered only over the content that was stored when the write
 *  failed: anything else there by now is somebody's newer text. */
const reportUnsavedText = (block: Block, edit: TypedEdit, why: string, retryOver?: string): void => {
  reportedRuns.set(block, edit.run)
  const copy = {
    label: 'Copy text',
    onClick: () => {
      writeTextToClipboard(edit.text).catch(error => {
        console.error('[block-editor] copying unsaved text failed', error)
        reportUnsavedText(block, edit, why, retryOver)
      })
    },
  }
  const retry = {
    label: 'Try again',
    onClick: () => {
      // Typing whose own save is still to come would land on top of this write and drop its text.
      if (unstoredEdit(block)) reportUnsavedText(block, edit, new ContentChangedError().message)
      else void saveTypedEdit(block, edit, retryOver)
    },
  }
  showError(`Your text was not saved. ${why}`, {
    id: toastId(block),
    duration: Number.POSITIVE_INFINITY,
    action: retryOver === undefined ? copy : retry,
    cancel: retryOver === undefined ? undefined : copy,
  })
}

/** Store `edit`, with `over` only if that is still the stored content. Never
 *  rejects: a failure is reported, with the text. */
export const saveTypedEdit = async (block: Block, edit: TypedEdit, over?: string): Promise<void> => {
  try {
    await storeTypedEdit(block, edit, over)
    // Text typed after the failed edit in the same editor holds it too.
    if (reportedRuns.get(block) === edit.run) {
      reportedRuns.delete(block)
      dismissToast(toastId(block))
    }
  } catch (error) {
    console.error('[block-editor] saving typed text failed', error)
    // A newer edit holds this text too, and reports its own write.
    if (unstoredEdit(block)?.run === edit.run) return
    // The processor that rejected the write shows a toast of its own.
    if (error instanceof ProcessorRejection) return
    const cannotRetry = error instanceof ContentChangedError || error instanceof DeletedConflictError
    const retryOver = cannotRetry ? undefined : block.peek()?.content
    reportUnsavedText(block, edit, failureReason(error), retryOver)
  }
}

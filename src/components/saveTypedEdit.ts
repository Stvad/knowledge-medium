/** Storing what was typed in a block editor, and saying so when that fails. */
import { ProcessorRejection } from '@/data/api'
import type { Block } from '@/data/block'
import { storeTypedEdit, unstoredEdit, type TypedEdit } from '@/data/openEditorState.js'
import { gestureFailureMessage } from '@/data/workspaceBinding.js'
import { writeTextToClipboard } from '@/utils/copy.js'
import { dismissToast, showError } from '@/utils/toast.js'

/** Per block, the typing whose unsaved text a message is showing. */
const reportedRuns = new WeakMap<Block, object>()
const toastId = (block: Block): string => `unsaved-text:${block.id}`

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
      // Typing whose own save is still to come is newer too: this write would land behind it.
      if (!unstoredEdit(block) && block.peek()?.content === retryOver) void saveTypedEdit(block, edit)
      else reportUnsavedText(block, edit, 'The block has changed since, so saving would replace the newer text.')
    },
  }
  showError(`Your text was not saved. ${why}`, {
    id: toastId(block),
    duration: Number.POSITIVE_INFINITY,
    action: retryOver === undefined ? copy : retry,
    cancel: retryOver === undefined ? undefined : copy,
  })
}

/** Store `edit`. Never rejects: a failure is reported, with the text. */
export const saveTypedEdit = async (block: Block, edit: TypedEdit): Promise<void> => {
  try {
    await storeTypedEdit(block, edit)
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
    reportUnsavedText(block, edit, gestureFailureMessage(error), block.peek()?.content)
  }
}

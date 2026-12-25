/** Storing what was typed in a block editor, and saying so when that fails. */
import { ProcessorRejection } from '@/data/api'
import type { Block } from '@/data/block'
import { storeTypedEdit, unstoredEdit, type TypedEdit } from '@/data/openEditorState.js'
import { gestureFailureMessage } from '@/data/workspaceBinding.js'
import { writeTextToClipboard } from '@/utils/copy.js'
import { dismissToast, showError } from '@/utils/toast.js'

/** Blocks whose unsaved text is being reported. */
const reported = new WeakSet<Block>()
const toastId = (block: Block): string => `unsaved-text:${block.id}`

/** Say that `edit` is not stored, until it is or the user dismisses it. */
export const reportUnsavedText = (block: Block, edit: TypedEdit): void => {
  reported.add(block)
  showError(`Your text was not saved. ${gestureFailureMessage(edit.failure)}`, {
    id: toastId(block),
    duration: Number.POSITIVE_INFINITY,
    action: {label: 'Try again', onClick: () => { void saveTypedEdit(block, edit) }},
    cancel: {
      label: 'Copy text',
      onClick: () => {
        writeTextToClipboard(edit.text).catch(error => {
          console.error('[block-editor] copying unsaved text failed', error)
          reportUnsavedText(block, edit)
        })
      },
    },
  })
}

/** Store `edit`. Never rejects: a failed edit stays in `unstoredEdit` and is reported. */
export const saveTypedEdit = async (block: Block, edit: TypedEdit): Promise<void> => {
  try {
    await storeTypedEdit(block, edit)
    if (reported.delete(block)) dismissToast(toastId(block))
  } catch (error) {
    console.error('[block-editor] saving typed text failed', error)
    // A newer edit holds this text too, and reports its own write.
    if (unstoredEdit(block) !== edit) return
    // The processor that rejected the write shows a toast of its own.
    if (error instanceof ProcessorRejection) return
    reportUnsavedText(block, edit)
  }
}

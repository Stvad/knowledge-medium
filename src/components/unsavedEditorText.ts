/** Showing the user editor text that could not be stored, so they can keep it
 *  by hand: text a page that went away left behind. A save that fails in an
 *  open editor has a message of its own (`saveTypedEdit`).
 *  `onHandled` runs once the user copied the text or closed the toast. */
import { dismissToast, showError, showSuccess } from '@/utils/toast'
import { writeTextToClipboard } from '@/utils/copy'
import { firstLine, truncate } from '@/utils/string'

export const showUnsavedEditorText = (text: string, reason: string, onHandled: () => void): void => {
  const id = showError(`${reason} Your text: “${truncate(firstLine(text.trim()), 61)}”`, {
    duration: Number.POSITIVE_INFINITY,
    onDismiss: onHandled,
    action: {
      label: 'Copy text',
      onClick: event => {
        event?.preventDefault()
        writeTextToClipboard(text).then(
          () => {
            showSuccess('Copied')
            dismissToast(id)
          },
          () => showError('Could not copy to the clipboard'),
        )
      },
    },
  })
}

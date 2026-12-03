/** Showing the user editor text that could not be stored, so they can keep it
 *  by hand. The callers have already refused to write it where nobody would
 *  see it: into a deleted block, or over a block that changed meanwhile. */
import { showError, showSuccess } from '@/utils/toast'
import { writeTextToClipboard } from '@/utils/copy'

const preview = (text: string): string => {
  const line = text.trim().split('\n', 1)[0] ?? ''
  return line.length > 60 ? `${line.slice(0, 60)}…` : line
}

export const showUnsavedEditorText = (text: string, reason: string): void => {
  showError(`${reason} Your text: “${preview(text)}”`, {
    duration: Number.POSITIVE_INFINITY,
    action: {
      label: 'Copy text',
      onClick: event => {
        event?.preventDefault()
        writeTextToClipboard(text).then(
          () => showSuccess('Copied'),
          () => showError('Could not copy to the clipboard'),
        )
      },
    },
  })
}

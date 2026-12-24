import {ConsentDialog, textReview} from '@/components/ConsentDialog.js'
import {openDialog, type DialogContextProps} from '@/utils/dialogs.js'
import type {ConfirmSharedContent} from './appIntents.ts'

const ConfirmSharedContentDialog = ({resolve, cancel, content}: DialogContextProps<true> & {content: string}) => (
  <ConsentDialog
    contentClassName="max-w-md"
    title="Add shared content to today's note?"
    description="This page was opened with content to add. Add it only if you shared it yourself."
    review={textReview(content)}
    confirmLabel="Add to today"
    onConfirm={() => resolve(true)}
    onCancel={cancel}
  />
)

export const confirmSharedContent: ConfirmSharedContent = async content =>
  await openDialog(ConfirmSharedContentDialog, {content}) === true

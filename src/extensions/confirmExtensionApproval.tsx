import {ConsentDialog} from '@/components/ConsentDialog.js'
import {openDialog, type DialogContextProps} from '@/utils/dialogs.js'
import {markUnderReview} from './extensionsUnderReview.js'

interface ApprovalReview {
  blockId: string
  name: string
  source: string
  /** The source this device approved before, if any. */
  approvedSource: string | undefined
}

const ConfirmExtensionApprovalDialog = ({resolve, cancel, name, source, approvedSource}: DialogContextProps<true> & ApprovalReview) => {
  const isUpdate = approvedSource !== undefined && approvedSource !== source
  return (
    <ConsentDialog
      contentClassName="max-w-3xl"
      title={isUpdate ? `Run the new version of “${name}”?` : `Run “${name}” on this device?`}
      description={<>
        This code runs with full access to your notes on this device. Anyone who can edit this workspace can change it,
        so approve it only if you wrote it or trust whoever did.
        {isUpdate && ' Below is what changed since you approved it here.'}
      </>}
      reviewed={isUpdate ? {code: source, original: approvedSource} : {code: source}}
      optionalReview={!isUpdate}
      confirmLabel={isUpdate ? 'Approve update' : 'Approve'}
      onConfirm={() => resolve(true)}
      onCancel={cancel}
    />
  )
}

/** The source is synced, so the click that asked for approval is not consent to run
 *  it. A change to code approved here must be read: the user approves only after being
 *  shown all of it, as a diff. Code never approved here is the user's call on what it
 *  is, so its source is one click away but not required reading. */
export const confirmExtensionApproval = async (review: ApprovalReview): Promise<boolean> => {
  const release = markUnderReview(review.blockId)
  try {
    return await openDialog(ConfirmExtensionApprovalDialog, review) === true
  } finally {
    release()
  }
}

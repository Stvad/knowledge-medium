import {ConsentDialog} from '@/components/ConsentDialog.js'
import {openDialog, type DialogContextProps} from '@/utils/dialogs.js'
import type {ExtensionApprovalStatus} from './dynamicExtensions.js'

interface ApprovalReview {
  name: string
  kind: ExtensionApprovalStatus['kind']
  source: string
}

const ConfirmExtensionApprovalDialog = ({resolve, cancel, name, kind, source}: DialogContextProps<true> & ApprovalReview) => {
  const isUpdate = kind === 'update-available'
  return (
    <ConsentDialog
      contentClassName="max-w-3xl"
      title={isUpdate ? `Run the new version of “${name}”?` : `Run “${name}” on this device?`}
      description={<>
        This code runs with full access to your notes on this device. Anyone who can edit this workspace can change it,
        so approve it only if you wrote it or have read it.
      </>}
      reviewed={source}
      confirmLabel={isUpdate ? 'Approve update' : 'Approve'}
      onConfirm={() => resolve(true)}
      onCancel={cancel}
    />
  )
}

/** The source is synced, so the click that asked for approval is not consent to
 *  run it: the user approves only after being shown the exact code. */
export const confirmExtensionApproval = async (review: ApprovalReview): Promise<boolean> =>
  await openDialog(ConfirmExtensionApprovalDialog, review) === true

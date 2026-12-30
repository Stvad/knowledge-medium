import {useMemo} from 'react'
import {ConsentDialog, type Review} from '@/components/ConsentDialog.js'
import {changeCount, SourceReview} from '@/components/SourceReview.js'
import {openDialog, type DialogContextProps} from '@/utils/dialogs.js'

interface ApprovalReview {
  name: string
  source: string
  /** The source this device approved before, if any. */
  approvedSource: string | undefined
}

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? '' : 's'}`

/** The user decides on what the extension is and who can edit it, so its code, or the diff
 *  from the version approved here, is one click away and never required reading. */
const approvalReview = (source: string, approvedSource: string | undefined): Review =>
  approvedSource !== undefined
    ? {
      content: <SourceReview code={source} original={approvedSource}/>,
      summary: `${plural(changeCount(approvedSource, source), 'change')} since your approval`,
      showLabel: 'Show diff',
    }
    : {
      content: <SourceReview code={source}/>,
      summary: `${plural(source.split('\n').length, 'line')} · ${source.length} characters`,
      showLabel: 'Show code',
    }

const ConfirmExtensionApprovalDialog = ({resolve, cancel, name, source, approvedSource}: DialogContextProps<true> & ApprovalReview) => {
  const isUpdate = approvedSource !== undefined && approvedSource !== source
  const review = useMemo(
    () => approvalReview(source, isUpdate ? approvedSource : undefined),
    [source, approvedSource, isUpdate],
  )
  return (
    <ConsentDialog
      contentClassName="max-w-3xl"
      title={isUpdate ? `Run the new version of “${name}”?` : `Run “${name}” on this device?`}
      description="This code runs with full access to your notes on this device. Anyone who can edit this workspace can change it, so approve it only if you wrote it or trust whoever did."
      review={review}
      confirmLabel={isUpdate ? 'Approve update' : 'Approve'}
      onConfirm={() => resolve(true)}
      onCancel={cancel}
    />
  )
}

/** The source is synced, so the click that asked for approval is not consent to run it. */
export const confirmExtensionApproval = async (review: ApprovalReview): Promise<boolean> =>
  await openDialog(ConfirmExtensionApprovalDialog, review) === true

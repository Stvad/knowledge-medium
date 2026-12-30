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

/** Optional reading: the user decides on what the extension is and who can edit it.
 *  Given `original`, the version approved here, the review is the diff from it. */
const approvalReview = (source: string, original: string | undefined): Review =>
  original !== undefined
    ? {
      content: <SourceReview code={source} original={original}/>,
      summary: `${plural(changeCount(original, source), 'change')} since your approval`,
      showLabel: 'Show diff',
    }
    : {
      content: <SourceReview code={source}/>,
      summary: `${plural(source.split('\n').length, 'line')} · ${source.length} characters`,
      showLabel: 'Show code',
    }

const ConfirmExtensionApprovalDialog = ({resolve, cancel, name, source, approvedSource}: DialogContextProps<true> & ApprovalReview) => {
  // Approving the same source again (to pin its imports) has no change to show.
  const original = approvedSource === source ? undefined : approvedSource
  const isUpdate = original !== undefined
  const review = useMemo(() => approvalReview(source, original), [source, original])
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

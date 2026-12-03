import {Button} from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {useArmedAfterDelay} from '@/hooks/useArmedAfterDelay.js'
import {openDialog, type DialogContextProps} from '@/utils/dialogs.js'
import type {ExtensionApprovalStatus} from './dynamicExtensions.js'

interface ApprovalReview {
  name: string
  kind: ExtensionApprovalStatus['kind']
  source: string
}

const ConfirmExtensionApprovalDialog = ({resolve, cancel, name, kind, source}: DialogContextProps<true> & ApprovalReview) => {
  const armed = useArmedAfterDelay()
  const isUpdate = kind === 'update-available'
  return (
    <Dialog open onOpenChange={next => { if (!next) cancel() }}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>{isUpdate ? `Run the new version of “${name}”?` : `Run “${name}” on this device?`}</DialogTitle>
        </DialogHeader>
        <DialogDescription>
          This code runs with full access to your notes on this device. Anyone who can edit this workspace can change it,
          so approve it only if you wrote it or have read it.
        </DialogDescription>
        {/* All of it, scrolling: what is approved must be exactly what was shown. */}
        <pre className="max-h-[50vh] overflow-auto rounded border p-2 text-xs">{source}</pre>
        <DialogFooter>
          <Button variant="outline" onClick={cancel}>Cancel</Button>
          <Button disabled={!armed} onClick={() => resolve(true)}>{isUpdate ? 'Approve update' : 'Approve'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** The source is synced, so the click that asked for approval is not consent to
 *  run it: the user approves only after being shown the exact code. */
export const confirmExtensionApproval = async (review: ApprovalReview): Promise<boolean> =>
  await openDialog(ConfirmExtensionApprovalDialog, review) === true

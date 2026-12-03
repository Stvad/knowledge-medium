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
import type {ConfirmSharedContent} from './appIntents.ts'

const ConfirmSharedContentDialog = ({resolve, cancel, content}: DialogContextProps<true> & {content: string}) => {
  const armed = useArmedAfterDelay()
  return (
    <Dialog open onOpenChange={next => { if (!next) cancel() }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Add shared content to today's note?</DialogTitle>
        </DialogHeader>
        <DialogDescription>
          This page was opened with content to add. Add it only if you shared it yourself.
        </DialogDescription>
        {/* All of it, scrolling: what is added must be exactly what was shown. */}
        <div className="max-h-60 overflow-auto whitespace-pre-wrap break-words rounded border p-2 text-sm">
          {content}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={cancel}>Discard</Button>
          <Button disabled={!armed} onClick={() => resolve(true)}>Add to today</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export const confirmSharedContent: ConfirmSharedContent = async content =>
  await openDialog(ConfirmSharedContentDialog, {content}) === true

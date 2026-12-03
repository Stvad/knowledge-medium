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

/** Long enough to judge what is being added, short enough to keep the dialog on screen. */
const PREVIEW_CHARS = 600

const ConfirmSharedContentDialog = ({resolve, cancel, content}: DialogContextProps<true> & {content: string}) => {
  const armed = useArmedAfterDelay()
  const preview = content.length > PREVIEW_CHARS ? `${content.slice(0, PREVIEW_CHARS)}…` : content
  return (
    <Dialog open onOpenChange={next => { if (!next) cancel() }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Add shared content to today's note?</DialogTitle>
        </DialogHeader>
        <DialogDescription>
          This page was opened with content to add. Add it only if you shared it yourself.
        </DialogDescription>
        <div className="max-h-60 overflow-auto whitespace-pre-wrap break-words rounded border p-2 text-sm">
          {preview}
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

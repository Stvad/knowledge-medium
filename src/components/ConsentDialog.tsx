import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { revealHiddenCharacters } from './hiddenCharacters.js'
import { changeSummary, SourceReview, type ReviewedCode } from './SourceReview.js'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

/** Past the next click of a double click, or of a click aimed at where the dialog opens. */
const ARM_DELAY_MS = 500

/** Slack for subpixel rounding when deciding the reviewed box is scrolled to its end. */
const END_SLACK_PX = 2

export type Reviewed = string | ReviewedCode

const sizeSummary = (reviewed: Reviewed): string => {
  if (typeof reviewed !== 'string' && reviewed.original !== undefined) return changeSummary(reviewed.original, reviewed.code)
  const text = typeof reviewed === 'string' ? reviewed : reviewed.code
  const lines = text.split('\n').length
  return `${lines} ${lines === 1 ? 'line' : 'lines'} · ${text.length} characters`
}

interface ConsentDialogProps {
  title: ReactNode
  description: ReactNode
  confirmLabel: string
  onConfirm: () => void
  onCancel: () => void
  /** What the user is consenting to: text (shared content) or code, shown whole with
   *  hidden characters made visible, or as a diff from code approved before. Confirm
   *  stays disarmed until it has been scrolled to its end, so nothing in it goes unseen. */
  reviewed?: Reviewed
  /** Offer `reviewed` behind a toggle and arm without it: for a grant the user decides
   *  on what it is, not on reading it (enabling a new extension). */
  optionalReview?: boolean
  /** Context that is not itself consented to (e.g. the endpoint being paired). */
  children?: ReactNode
  contentClassName?: string
  hideOverlay?: boolean
}

/** The one shape for a prompt whose confirm grants something: the confirm is armed
 *  only after a delay (a click already in flight can't land on it) and, when there
 *  is reviewed text the review is not optional for, only once all of it has been on screen. */
export const ConsentDialog = ({
  title,
  description,
  confirmLabel,
  onConfirm,
  onCancel,
  reviewed,
  optionalReview = false,
  children,
  contentClassName,
  hideOverlay,
}: ConsentDialogProps) => {
  const [delayPassed, setDelayPassed] = useState(false)
  const [reviewedToEnd, setReviewedToEnd] = useState(reviewed === undefined || optionalReview)
  const [reviewShown, setReviewShown] = useState(!optionalReview)

  useEffect(() => {
    const timer = setTimeout(() => setDelayPassed(true), ARM_DELAY_MS)
    return () => clearTimeout(timer)
  }, [])

  const checkReviewedToEnd = useCallback((box: HTMLElement | null) => {
    if (box && box.scrollTop + box.clientHeight >= box.scrollHeight - END_SLACK_PX) setReviewedToEnd(true)
  }, [])

  return (
    <Dialog open onOpenChange={next => { if (!next) onCancel() }}>
      {/* An outside tap is no choice: only Cancel, Escape or the corner close decline.
          The dialog fits the viewport and scrolls, so the confirm is reachable on a short screen. */}
      <DialogContent
        hideOverlay={hideOverlay}
        className={cn('max-h-[calc(100dvh-2rem)] overflow-y-auto', contentClassName)}
        onInteractOutside={event => event.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <DialogDescription>{description}</DialogDescription>
        {children}
        {reviewed !== undefined && !reviewShown && (
          <Button type="button" variant="link" className="h-auto self-start p-0" onClick={() => setReviewShown(true)}>
            Show code ({sizeSummary(reviewed)})
          </Button>
        )}
        {reviewed !== undefined && reviewShown && (
          <div className="min-w-0 space-y-1">
            <div
              // Checked as the box attaches (the dialog portal mounts after this component's
              // effects): a text short enough to fit has been seen whole without scrolling.
              ref={checkReviewedToEnd}
              data-testid="consent-reviewed"
              onScroll={event => checkReviewedToEnd(event.currentTarget)}
              className={cn(
                'max-h-[50vh] overflow-auto rounded border text-xs',
                typeof reviewed === 'string' && 'whitespace-pre-wrap break-all p-2 font-mono',
              )}
            >
              {typeof reviewed === 'string' ? revealHiddenCharacters(reviewed) : <SourceReview {...reviewed}/>}
            </div>
            <p className="text-xs text-muted-foreground">
              {sizeSummary(reviewed)}{reviewedToEnd ? '' : ' · scroll to the end to continue'}
            </p>
          </div>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onCancel}>Cancel</Button>
          <Button type="button" disabled={!delayPassed || !reviewedToEnd} onClick={onConfirm}>{confirmLabel}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

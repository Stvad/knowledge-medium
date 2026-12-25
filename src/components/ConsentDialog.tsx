import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { revealHiddenCharacters } from './hiddenCharacters.js'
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

/** Past the second click of a double click, and past a click aimed at what was on screen
 *  before the prompt, whether the prompt opened there or another window uncovered it. */
const ARM_DELAY_MS = 500

/** Slack for subpixel rounding when deciding the reviewed box is scrolled to its end. */
const END_SLACK_PX = 2

/** What the user is consenting to, shown in a scroll box under the description. */
export interface Review {
  content: ReactNode
  /** Its size, e.g. "120 lines · 4000 characters". */
  summary: string
  /** Offer the review behind a button with this label and arm without it: for a grant
   *  the user decides on what it is, not on reading it. */
  showLabel?: string
}

/** Text shown whole and wrapped, with hidden characters made visible. */
export const textReview = (text: string): Review => {
  const lines = text.split('\n').length
  return {
    content: <div className="whitespace-pre-wrap break-all p-2 font-mono">{revealHiddenCharacters(text)}</div>,
    summary: `${lines} ${lines === 1 ? 'line' : 'lines'} · ${text.length} characters`,
  }
}

const atEnd = (box: HTMLElement): boolean => box.scrollTop + box.clientHeight >= box.scrollHeight - END_SLACK_PX

/** Whether the review has been on screen whole. Scrolling to the end latches; fitting
 *  without scrolling does not, because content that lays itself out late (an editor
 *  that measures after mounting) can fit at first and grow past the box. So fit is
 *  judged on every size change, never as the box attaches. */
const useSeenToEnd = (required: boolean) => {
  const [scrolledToEnd, setScrolledToEnd] = useState(false)
  const [fits, setFits] = useState(false)
  const observer = useRef<ResizeObserver | null>(null)

  const attach = useCallback((box: HTMLDivElement | null) => {
    observer.current?.disconnect()
    observer.current = null
    if (!box) return
    const judge = () => setFits(box.scrollHeight <= box.clientHeight + END_SLACK_PX)
    observer.current = new ResizeObserver(judge)
    observer.current.observe(box)
    if (box.firstElementChild) observer.current.observe(box.firstElementChild)
  }, [])

  useEffect(() => () => observer.current?.disconnect(), [])

  return {
    seen: !required || scrolledToEnd || fits,
    attach,
    onScroll: (box: HTMLElement) => { if (atEnd(box)) setScrolledToEnd(true) },
  }
}

/** Whether the user has been on this window for {@link ARM_DELAY_MS} without a break.
 *  A prompt can open behind another window, whose closing hands this one the focus and
 *  the next click together, before React can draw the button disabled. So `isArmed`
 *  answers from the listener's own record, and a click must ask it. */
const useArmDelay = () => {
  const [armed, setArmed] = useState(false)
  const onWindowSince = useRef<number | null>(null)

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const restart = () => {
      clearTimeout(timer)
      setArmed(false)
      const onWindow = document.visibilityState === 'visible' && document.hasFocus()
      onWindowSince.current = onWindow ? performance.now() : null
      if (onWindow) timer = setTimeout(() => setArmed(true), ARM_DELAY_MS)
    }
    restart()
    window.addEventListener('focus', restart)
    window.addEventListener('blur', restart)
    document.addEventListener('visibilitychange', restart)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('focus', restart)
      window.removeEventListener('blur', restart)
      document.removeEventListener('visibilitychange', restart)
    }
  }, [])

  const isArmed = () => onWindowSince.current !== null && performance.now() - onWindowSince.current >= ARM_DELAY_MS
  return {armed, isArmed}
}

interface ConsentDialogProps {
  title: ReactNode
  description: ReactNode
  confirmLabel: string
  onConfirm: () => void
  onCancel: () => void
  /** Unless it has a `showLabel`, confirm stays disarmed until all of it has been on
   *  screen, so nothing in it goes unseen. */
  review?: Review
  /** Context that is not itself consented to (e.g. the endpoint being paired). */
  children?: ReactNode
  contentClassName?: string
  hideOverlay?: boolean
}

/** The one shape for a prompt whose confirm grants something: the confirm is armed
 *  only after a delay on this window (a click already in flight can't land on it)
 *  and, when there is a required review, only once all of it has been on screen. */
export const ConsentDialog = ({
  title,
  description,
  confirmLabel,
  onConfirm,
  onCancel,
  review,
  children,
  contentClassName,
  hideOverlay,
}: ConsentDialogProps) => {
  const {armed, isArmed} = useArmDelay()
  const [reviewShown, setReviewShown] = useState(review?.showLabel === undefined)
  const {seen, attach, onScroll} = useSeenToEnd(review !== undefined && review.showLabel === undefined)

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
        {review && !reviewShown && (
          <Button type="button" variant="link" className="h-auto self-start p-0" onClick={() => setReviewShown(true)}>
            {review.showLabel} ({review.summary})
          </Button>
        )}
        {review && reviewShown && (
          <div className="min-w-0 space-y-1">
            <div
              ref={attach}
              data-testid="consent-reviewed"
              onScroll={event => onScroll(event.currentTarget)}
              className="max-h-[50vh] overflow-auto rounded border text-xs"
            >
              {/* One child, so its size changes are what the fit judgement observes. */}
              <div>{review.content}</div>
            </div>
            <p className="text-xs text-muted-foreground">
              {review.summary}{seen ? '' : ' · scroll to the end to continue'}
            </p>
          </div>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onCancel}>Cancel</Button>
          <Button type="button" disabled={!armed || !seen} onClick={() => { if (isArmed()) onConfirm() }}>{confirmLabel}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

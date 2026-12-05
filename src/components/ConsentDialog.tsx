import { useCallback, useEffect, useState, type ReactNode } from 'react'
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

/** Characters that hide or reorder what a reader sees: controls (newline and tab are
 *  kept by the replacer), format characters (bidi controls, zero-width, tags), surrogates,
 *  private-use and unassigned code points, line/paragraph separators, and the invisible
 *  fillers and variation selectors that no general category covers. */
// eslint-disable-next-line no-misleading-character-class -- variation selectors are matched on their own, deliberately
const HIDDEN_CHARACTERS = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\u034F\u115F\u1160\u3164\uFFA0\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/gu

export const revealHiddenCharacters = (text: string): string =>
  text.replace(HIDDEN_CHARACTERS, char => char === '\n' || char === '\t'
    ? char
    : `⟨U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}⟩`)

const sizeSummary = (text: string): string => {
  const lines = text.split('\n').length
  return `${lines} ${lines === 1 ? 'line' : 'lines'} · ${text.length} characters`
}

interface ConsentDialogProps {
  title: ReactNode
  description: ReactNode
  confirmLabel: string
  onConfirm: () => void
  onCancel: () => void
  /** Text the user is consenting to (code, shared content). Shown whole, wrapped,
   *  with hidden characters made visible; confirm stays disarmed until it has been
   *  scrolled to its end, so nothing in it goes unseen. */
  reviewed?: string
  /** Context that is not itself consented to (e.g. the endpoint being paired). */
  children?: ReactNode
  contentClassName?: string
  hideOverlay?: boolean
}

/** The one shape for a prompt whose confirm grants something: the confirm is armed
 *  only after a delay (a click already in flight can't land on it) and, when there
 *  is reviewed text, only once all of it has been on screen. */
export const ConsentDialog = ({
  title,
  description,
  confirmLabel,
  onConfirm,
  onCancel,
  reviewed,
  children,
  contentClassName,
  hideOverlay,
}: ConsentDialogProps) => {
  const [delayPassed, setDelayPassed] = useState(false)
  const [reviewedToEnd, setReviewedToEnd] = useState(reviewed === undefined)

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
        {reviewed !== undefined && (
          <div className="min-w-0 space-y-1">
            <div
              // Checked as the box attaches (the dialog portal mounts after this component's
              // effects): a text short enough to fit has been seen whole without scrolling.
              ref={checkReviewedToEnd}
              data-testid="consent-reviewed"
              onScroll={event => checkReviewedToEnd(event.currentTarget)}
              className="max-h-[50vh] overflow-auto whitespace-pre-wrap break-all rounded border p-2 font-mono text-xs"
            >
              {revealHiddenCharacters(reviewed)}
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

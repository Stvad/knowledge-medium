import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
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

/** Characters that change or hide what a reader sees: C0/C1 controls (newline and tab
 *  excepted), bidi embeddings/overrides/isolates, zero-width and other format characters. */
const HIDDEN_CHARACTERS = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F­؜᠎​-‏‪-‮⁠-⁤⁦-⁯﻿]/g

export const revealHiddenCharacters = (text: string): string =>
  text.replace(HIDDEN_CHARACTERS, char =>
    `⟨U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}⟩`)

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
  const reviewedBox = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const timer = setTimeout(() => setDelayPassed(true), ARM_DELAY_MS)
    return () => clearTimeout(timer)
  }, [])

  const checkReviewedToEnd = () => {
    const box = reviewedBox.current
    if (box && box.scrollTop + box.clientHeight >= box.scrollHeight - END_SLACK_PX) setReviewedToEnd(true)
  }
  // A text short enough to fit has been seen whole without scrolling.
  useEffect(checkReviewedToEnd, [])

  return (
    <Dialog open onOpenChange={next => { if (!next) onCancel() }}>
      <DialogContent hideOverlay={hideOverlay} className={contentClassName}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <DialogDescription>{description}</DialogDescription>
        {children}
        {reviewed !== undefined && (
          <div className="min-w-0 space-y-1">
            <div
              ref={reviewedBox}
              data-testid="consent-reviewed"
              onScroll={checkReviewedToEnd}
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

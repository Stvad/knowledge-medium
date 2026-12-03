/** Saving what open block editors hold before focus leaves them.
 *
 *  `BlockEditor` debounces its content write, so the stored row lags the view.
 *  A writer of focus or the edit flag calls `flushPendingEditorContent()`
 *  synchronously, immediately before its own `repo.tx`. The content write then
 *  takes the FIFO write lock first, and the upload queue keeps that order, so
 *  whoever reads "not being edited" also finds the text. A structural edit
 *  that writes the live text in its own tx (split, merge) calls it too: the
 *  text then lands as its own undo step, so undoing the edit keeps it.
 *
 *  The order rests on `Block.setContent` and `repo.tx` reaching the lock in call
 *  order: an `await` ahead of the lock on only one of those paths breaks it.
 *
 *  Writers don't ask whether they really leave an editor, and it flushes every
 *  mounted one: an early save costs what a pause in typing costs, one undo
 *  boundary. A writer that skips this still saves, through the editor's unmount
 *  flush, just after its focus write.
 *
 *  Accepted: when the pending text equals what this editor last stored (typed,
 *  then deleted back), a flush overwrites a write from elsewhere still in flight,
 *  as blur and unmount flushes already do; `row_events` keeps the earlier
 *  value. Skipping a flush that matches the last committed text instead would
 *  drop a revert typed over an in-flight commit of this editor's own.
 *
 *  The page going away gives no blur and no unmount, so hiding it flushes too.
 *  That write cannot finish before a reload or tab close tears the page down,
 *  which is why an editor write is journaled (`@/data/pendingEditorJournal`)
 *  and the next load settles it.
 *
 *  `flushEditorContent` (`@/editor/contentFlush`) is the per-view flush for
 *  commit points inside an editor, which keep focus where it is. */

import { CallbackSet } from '@/utils/callbackSet'

const contentFlushes = new CallbackSet<[]>('pending-editor-content')

export const flushPendingEditorContent = (): void => contentFlushes.notify()

const flushIfHidden = (): void => {
  if (document.visibilityState === 'hidden') flushPendingEditorContent()
}

/** A backgrounded app is killed without another event, so hiding is the last
 *  moment the page reliably runs; `pagehide` covers unloads that skip it. */
const listenForPageHide = (): (() => void) => {
  if (typeof window === 'undefined') return () => {}
  window.addEventListener('pagehide', flushPendingEditorContent)
  document.addEventListener('visibilitychange', flushIfHidden)
  return () => {
    window.removeEventListener('pagehide', flushPendingEditorContent)
    document.removeEventListener('visibilitychange', flushIfHidden)
  }
}

let stopListening: (() => void) | null = null

/** Register an editor's content flush for as long as it is mounted. */
export const registerPendingContentFlush = (flush: () => void): (() => void) => {
  const remove = contentFlushes.add(flush)
  stopListening ??= listenForPageHide()
  return () => {
    remove()
    if (contentFlushes.size > 0) return
    // Hygiene: with no editor left, a page hide flushes nothing anyway.
    stopListening?.()
    stopListening = null
  }
}

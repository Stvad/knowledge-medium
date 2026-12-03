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
 *  The page going away gives no blur and no unmount, and its write cannot
 *  finish before teardown: a reload or tab close kills the transaction it
 *  starts. So hiding also journals the pending text synchronously
 *  (`@/data/pendingEditorJournal`), and the next load writes it. A page that
 *  lives on (a backgrounded app that is not killed) stores the text, and the
 *  entry goes with it; text the write refuses keeps its entry.
 *
 *  `flushEditorContent` (`@/editor/contentFlush`) is the per-view flush for
 *  commit points inside an editor, which keep focus where it is. */

import {
  dropJournaledEditorText,
  journalEditorText,
  type PendingEditorText,
} from './pendingEditorJournal'

export type { PendingEditorText }

export interface PendingEditorContentSource {
  /** Start the pending write now; resolves `true` once the text is stored. */
  flush: () => Promise<boolean> | void
  pending: () => PendingEditorText | null
}

const sources = new Set<PendingEditorContentSource>()

const each = (run: (source: PendingEditorContentSource) => void): void => {
  for (const source of [...sources]) {
    try { run(source) } catch (err) {
      console.warn('[pending-editor-content] editor threw:', err)
    }
  }
}

export const flushPendingEditorContent = (): void => each(source => { void source.flush() })

const journalAndFlush = (): void => each(source => {
  const pending = source.pending()
  if (!pending) return
  journalEditorText(pending)
  void Promise.resolve(source.flush()).then(stored => {
    if (stored === true) dropJournaledEditorText(pending)
  }, () => {})
})

const journalIfHidden = (): void => {
  if (document.visibilityState === 'hidden') journalAndFlush()
}

/** A backgrounded app is killed without another event, so hiding is the last
 *  moment the page reliably runs; `pagehide` covers unloads that skip it. */
const listenForPageHide = (): (() => void) => {
  if (typeof window === 'undefined') return () => {}
  window.addEventListener('pagehide', journalAndFlush)
  document.addEventListener('visibilitychange', journalIfHidden)
  return () => {
    window.removeEventListener('pagehide', journalAndFlush)
    document.removeEventListener('visibilitychange', journalIfHidden)
  }
}

let stopListening: (() => void) | null = null

/** Register a mounted editor's pending content for as long as it is mounted. */
export const registerPendingEditorContent = (source: PendingEditorContentSource): (() => void) => {
  sources.add(source)
  stopListening ??= listenForPageHide()
  return () => {
    sources.delete(source)
    if (sources.size > 0) return
    // Hygiene: with no editor left, a page hide journals nothing anyway.
    stopListening?.()
    stopListening = null
  }
}

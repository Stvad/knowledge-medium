/**
 * Pauses a tab the user has left hidden while they work in another one.
 *
 * Every open tab has its own connection to the one local database, and the
 * sync worker writes through whichever tab's connection it picked. Two
 * connections taking turns to write drop each other's page cache, so each
 * write re-reads from disk while holding the lock the user's edits wait for.
 *
 * To pause, the tab reloads into a page that never opens the database
 * (`tabBootsPaused`, read by main.tsx), and it reloads again once shown. A
 * reload releases the connection, its locks and the sync worker's port exactly
 * as closing the tab does. Closing the database under a running app would
 * instead leave every live query and timer to fail against it.
 *
 * Accepted: a paused tab does nothing in the background. If the visible tab is
 * then closed, nothing syncs or answers agents until a tab is looked at. Two
 * tabs that are both visible never pause.
 */

import { flushPendingEditorContent } from '@/data/pendingEditorContent'
import { isTabHeld } from '@/utils/tabHold'

export const HIDDEN_BEFORE_PAUSE_MS = 5 * 60_000
const CHECK_EVERY_MS = 60_000

const PAUSED_KEY = 'km.tabPaused'

const isHidden = (): boolean => document.visibilityState === 'hidden'

/** False when the flag did not stick: a reload would then boot the whole app
 *  again, and again at every later pause. */
const markPaused = (): boolean => {
  try {
    sessionStorage.setItem(PAUSED_KEY, '1')
    return sessionStorage.getItem(PAUSED_KEY) === '1'
  } catch {
    return false
  }
}

/** Whether this page load is a paused one. A tab that is visible is never
 *  paused, and forgets that it was. */
export const tabBootsPaused = (): boolean => {
  try {
    if (sessionStorage.getItem(PAUSED_KEY) === null) return false
    if (isHidden()) return true
    sessionStorage.removeItem(PAUSED_KEY)
  } catch {
    // Without storage no tab was ever paused.
  }
  return false
}

/** Text typed into a plain field that nothing here knows how to store, such as
 *  an extension's message box. The outline's editors are contenteditable and
 *  flush themselves. A hidden tab keeps its focused element. */
const focusedFieldHasText = (): boolean => {
  const focused = document.activeElement
  if (focused instanceof HTMLTextAreaElement) return focused.value !== ''
  // A checkbox or button has a `value` too, but no selection.
  return focused instanceof HTMLInputElement && focused.selectionStart !== null && focused.value !== ''
}

const isPlayingMedia = (): boolean =>
  [...document.querySelectorAll<HTMLMediaElement>('video, audio')].some(media => !media.paused)

export interface HiddenTabPauseOptions {
  dbFilename: string
  repo: {readonly hasWriteInFlight: boolean}
  locks?: Pick<LockManager, 'request' | 'query'>
  reload?: () => void
}

/** Watches this tab until the returned stop is called. Does nothing where Web
 *  Locks are missing, since a tab then cannot tell whether another is in use. */
export const startHiddenTabPause = ({
  dbFilename,
  repo,
  locks = navigator.locks,
  reload = () => window.location.reload(),
}: HiddenTabPauseOptions): (() => void) => {
  if (!locks) return () => {}

  // Held, shared, by every visible tab of this database. The browser drops it
  // with the tab, so a crashed tab never reads as in use.
  const visibleLock = `km-visible-tab:${dbFilename}`
  const announceVisible = (): (() => void) => {
    let release!: () => void
    const released = new Promise<void>(resolve => { release = resolve })
    void locks.request(visibleLock, {mode: 'shared'}, () => released).catch(() => {})
    return release
  }
  const anotherTabIsVisible = async (): Promise<boolean> =>
    ((await locks.query()).held ?? []).some(lock => lock.name === visibleLock)

  const pauseWhenIdle = async (hiddenSince: number, isCurrent: () => boolean): Promise<void> => {
    if (Date.now() - hiddenSince < HIDDEN_BEFORE_PAUSE_MS) return
    if (!await anotherTabIsVisible()) return
    // Everything from here to the reload is one synchronous step, so nothing
    // can start between a check and the reload.
    if (!isCurrent()) return
    flushPendingEditorContent()
    if (repo.hasWriteInFlight || isTabHeld() || focusedFieldHasText() || isPlayingMedia()) return
    if (markPaused()) reload()
  }

  const watchHidden = (): (() => void) => {
    const hiddenSince = Date.now()
    let current = true
    const timer = setInterval(() => {
      void pauseWhenIdle(hiddenSince, () => current).catch(error => {
        console.warn('[hidden-tab-pause] check failed:', error)
      })
    }, CHECK_EVERY_MS)
    return () => {
      current = false
      clearInterval(timer)
    }
  }

  const enter = () => isHidden() ? watchHidden() : announceVisible()
  let leave = enter()
  const onVisibilityChange = () => {
    leave()
    leave = enter()
  }
  document.addEventListener('visibilitychange', onVisibilityChange)
  return () => {
    document.removeEventListener('visibilitychange', onVisibilityChange)
    leave()
  }
}

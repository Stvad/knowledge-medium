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
 * The user did not ask for the reload, so it waits while anything would be
 * lost: a write in flight, an open dialog, an edited field still on the page, media
 * part-way through, or a hold (`@/utils/tabHold`), which is how a job or an
 * unsaved draft says it is there.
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

/** Every modal surface, whichever way it was opened. Several hold what exists
 *  nowhere else, such as a new workspace's key. */
const isDialogOpen = (): boolean =>
  document.querySelector('[role="dialog"], [role="alertdialog"]') !== null

const NOT_TYPED_INTO = ['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color']

/** Remembers the plain fields the user has typed into, for as long as they are
 *  on the page. Whether a field's text was stored since can't be told from
 *  outside: some commit on blur, some on a button, an extension's as it likes.
 *  So every edited one counts, committed or not, and a cleared one too. The
 *  outline's editors are contenteditable and flush themselves. */
const trackEditedFields = () => {
  const edited = new Set<Element>()
  const dropRemoved = () => {
    for (const field of edited) if (!field.isConnected) edited.delete(field)
  }
  const onInput = (event: Event) => {
    // Not `target`, which names the host for a field in a shadow tree.
    const field = event.composedPath()[0]
    dropRemoved()
    if (field instanceof HTMLTextAreaElement
      || (field instanceof HTMLInputElement && !NOT_TYPED_INTO.includes(field.type))) edited.add(field)
  }
  document.addEventListener('input', onInput, true)
  return {
    any: () => {
      dropRemoved()
      return edited.size > 0
    },
    stop: () => document.removeEventListener('input', onInput, true),
  }
}

/** The user was last inside a frame, where typing can't be seen from here. */
const isFrameFocused = (): boolean => document.activeElement instanceof HTMLIFrameElement

/** Playing, or paused part-way: the position is stored nowhere. */
const isMidwayThroughMedia = (): boolean =>
  [...document.querySelectorAll<HTMLMediaElement>('video, audio')]
    .some(media => !media.paused || (media.currentTime > 0 && !media.ended))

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

  const watchHidden = (): (() => void) => {
    const hiddenSince = Date.now()
    let current = true
    const pauseIfIdle = async (): Promise<void> => {
      if (Date.now() - hiddenSince < HIDDEN_BEFORE_PAUSE_MS) return
      if (!await anotherTabIsVisible()) return
      // From here to the reload is one synchronous step, so nothing can start
      // between the checks and it. The page does run on until the new one
      // answers (accepted: that is a moment, from the service worker's cache).
      if (!current) return
      flushPendingEditorContent()
      if (repo.hasWriteInFlight || isTabHeld() || isDialogOpen() || editedFields.any() || isFrameFocused() || isMidwayThroughMedia()) return
      if (markPaused()) reload()
    }
    const timer = setInterval(() => {
      void pauseIfIdle().catch(error => {
        console.warn('[hidden-tab-pause] check failed:', error)
      })
    }, CHECK_EVERY_MS)
    return () => {
      current = false
      clearInterval(timer)
    }
  }

  const editedFields = trackEditedFields()
  const enter = () => isHidden() ? watchHidden() : announceVisible()
  let leave = enter()
  const onVisibilityChange = () => {
    leave()
    leave = enter()
  }
  document.addEventListener('visibilitychange', onVisibilityChange)
  return () => {
    document.removeEventListener('visibilitychange', onVisibilityChange)
    editedFields.stop()
    leave()
  }
}

// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerPendingContentFlush } from '@/data/pendingEditorContent'
import { HIDDEN_BEFORE_PAUSE_MS, startHiddenTabPause, tabBootsPaused } from '../hiddenTabPause'
import { holdTab } from '../tabHold'

const DB = 'notes.db'
/** Long enough for the wait and for one more check after it. */
const WELL_PAST = HIDDEN_BEFORE_PAUSE_MS + 60_000

/** Web Locks as far as the pause uses them: shared requests, granted at once
 *  and held until the callback's promise settles. */
const createLocks = () => {
  const held: {name: string}[] = []
  return {
    held,
    request: vi.fn(async (name: string, _options: LockOptions, work: () => Promise<void>) => {
      const lock = {name}
      held.push(lock)
      await work()
      held.splice(held.indexOf(lock), 1)
    }),
    query: async () => ({held: [...held]}),
  }
}

let visibility: DocumentVisibilityState
let locks: ReturnType<typeof createLocks>
let repo: {hasWriteInFlight: boolean}
let cleanups: (() => void)[]
const reload = vi.fn()

const show = (next: DocumentVisibilityState) => {
  visibility = next
  document.dispatchEvent(new Event('visibilitychange'))
}

const start = (dbFilename = DB) => {
  const stop = startHiddenTabPause({
    dbFilename, repo, reload, locks: locks as unknown as Pick<LockManager, 'request' | 'query'>,
  })
  cleanups.push(stop)
  return stop
}

const otherTabVisible = (dbFilename = DB) => { locks.held.push({name: `km-visible-tab:${dbFilename}`}) }
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)

beforeEach(() => {
  vi.useFakeTimers()
  visibility = 'visible'
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
  locks = createLocks()
  repo = {hasWriteInFlight: false}
  cleanups = []
  reload.mockReset()
  sessionStorage.clear()
})

afterEach(() => {
  for (const cleanup of cleanups) cleanup()
  document.body.replaceChildren()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('startHiddenTabPause', () => {
  it('reloads into the paused page once hidden long enough while another tab is visible', async () => {
    start()
    otherTabVisible()
    show('hidden')

    await pass(HIDDEN_BEFORE_PAUSE_MS - 1)
    expect(reload).not.toHaveBeenCalled()

    await pass(1)
    expect(reload).toHaveBeenCalledTimes(1)
    expect(tabBootsPaused()).toBe(true)
  })

  it('pauses only the tab of the pair that is hidden', async () => {
    const reloadVisible = vi.fn()
    start()
    show('hidden')
    // A second tab sharing the lock manager, whose own document is visible.
    visibility = 'visible'
    cleanups.push(startHiddenTabPause({
      dbFilename: DB, repo, reload: reloadVisible, locks: locks as unknown as Pick<LockManager, 'request' | 'query'>,
    }))
    visibility = 'hidden'

    await pass(WELL_PAST)

    expect(reload).toHaveBeenCalled()
    expect(reloadVisible).not.toHaveBeenCalled()
  })

  it('stays running while no other tab is visible, and stops counting itself as one', async () => {
    start()
    await pass(0)
    expect(locks.held).toHaveLength(1)
    show('hidden')

    await pass(WELL_PAST)

    expect(locks.held).toHaveLength(0)
    expect(reload).not.toHaveBeenCalled()
  })

  it('ignores a visible tab of another database', async () => {
    start()
    otherTabVisible('someone-else.db')
    show('hidden')

    await pass(WELL_PAST)

    expect(reload).not.toHaveBeenCalled()
  })

  it('starts the wait over when the tab is shown in between', async () => {
    start()
    otherTabVisible()
    show('hidden')
    await pass(HIDDEN_BEFORE_PAUSE_MS - 1)
    show('visible')
    show('hidden')

    await pass(HIDDEN_BEFORE_PAUSE_MS - 1)
    expect(reload).not.toHaveBeenCalled()
  })

  it('does not reload a tab shown while it was asking about the others', async () => {
    start()
    otherTabVisible()
    let answer: (snapshot: {held: {name: string}[]}) => void = () => {}
    locks.query = () => new Promise(resolve => { answer = resolve })
    show('hidden')
    await pass(HIDDEN_BEFORE_PAUSE_MS)
    show('visible')

    answer({held: [{name: `km-visible-tab:${DB}`}]})
    await pass(0)

    expect(reload).not.toHaveBeenCalled()
  })

  it('stops watching once stopped', async () => {
    const added = vi.spyOn(document, 'addEventListener')
    const removed = vi.spyOn(document, 'removeEventListener')
    const stop = start()
    otherTabVisible()
    show('hidden')
    expect(vi.getTimerCount()).toBe(1)
    stop()
    expect(vi.getTimerCount()).toBe(0)
    expect(removed.mock.calls).toEqual(expect.arrayContaining(added.mock.calls))

    await pass(WELL_PAST)

    expect(reload).not.toHaveBeenCalled()
  })

  /** Puts `html` on the page and edits it the way a user does, leaving it
   *  without focus. */
  const editField = (html: string) => {
    document.body.innerHTML = html
    const element = document.body.firstElementChild!
    element.dispatchEvent(new Event('input', {bubbles: true, composed: true}))
    return element
  }

  it.each<[string, () => () => void]>([
    ['a write is in flight', () => {
      repo.hasWriteInFlight = true
      return () => { repo.hasWriteInFlight = false }
    }],
    ['a job or draft holds the tab', () => holdTab()],
    ['a frame has the focus, whatever was typed in it', () => {
      const focused = vi.spyOn(document, 'activeElement', 'get').mockReturnValue(document.createElement('iframe'))
      return () => { focused.mockReturnValue(document.body) }
    }],
    ['a dialog is open', () => {
      document.body.innerHTML = '<div role="dialog"></div>'
      return () => { document.body.replaceChildren() }
    }],
    ['an alert dialog is open', () => {
      document.body.innerHTML = '<div role="alertdialog"></div>'
      return () => { document.body.replaceChildren() }
    }],
    ['media is playing', () => {
      const audio = document.body.appendChild(document.createElement('audio'))
      const paused = vi.spyOn(audio, 'paused', 'get').mockReturnValue(false)
      return () => { paused.mockReturnValue(true) }
    }],
    ['media is paused part-way through', () => {
      const video = document.body.appendChild(document.createElement('video'))
      vi.spyOn(video, 'paused', 'get').mockReturnValue(true)
      vi.spyOn(video, 'currentTime', 'get').mockReturnValue(42)
      const ended = vi.spyOn(video, 'ended', 'get').mockReturnValue(false)
      return () => { ended.mockReturnValue(true) }
    }],
  ])('waits while %s, then pauses', async (_, begin) => {
    const end = begin()
    start()
    otherTabVisible()
    show('hidden')
    await pass(WELL_PAST)
    expect(reload).not.toHaveBeenCalled()

    end()
    await pass(60_000)

    expect(reload).toHaveBeenCalled()
  })

  it.each([
    ['text', '<input type="text" value="half a message">'],
    ['email', '<input type="email">'],
    ['a text area', '<textarea></textarea>'],
  ])('waits while an edited field is on the page, whatever became of its focus or text (%s)', async (_, html) => {
    start()
    otherTabVisible()
    const field = editField(html)
    show('hidden')
    await pass(WELL_PAST)
    expect(reload).not.toHaveBeenCalled()

    field.remove()
    await pass(60_000)

    expect(reload).toHaveBeenCalled()
  })

  it('sees an edited field inside a shadow tree', async () => {
    start()
    otherTabVisible()
    // happy-dom doesn't retarget, so the event is shaped the way a browser
    // hands it over: targeted at the host, with the field first on its path.
    const host = document.body.appendChild(document.createElement('div'))
    const field = document.body.appendChild(document.createElement('input'))
    const event = new Event('input', {bubbles: true})
    vi.spyOn(event, 'composedPath').mockReturnValue([field, host, document.body, document, window])
    host.dispatchEvent(event)
    show('hidden')

    await pass(WELL_PAST)

    expect(reload).not.toHaveBeenCalled()
  })

  it.each([
    ['a ticked checkbox', '<input type="checkbox">'],
    ['an outline editor, which stores its own text', '<div contenteditable="true">text</div>'],
  ])('is not kept running by %s', async (_, html) => {
    start()
    otherTabVisible()
    editField(html)
    show('hidden')

    await pass(HIDDEN_BEFORE_PAUSE_MS)

    expect(reload).toHaveBeenCalled()
  })

  it('stores unsaved editor text first, and waits for that write', async () => {
    cleanups.push(registerPendingContentFlush(() => { repo.hasWriteInFlight = true }))
    start()
    otherTabVisible()
    show('hidden')

    await pass(HIDDEN_BEFORE_PAUSE_MS)

    expect(repo.hasWriteInFlight).toBe(true)
    expect(reload).not.toHaveBeenCalled()
  })

  it('does not reload when the browser refuses to remember the pause', async () => {
    vi.stubGlobal('sessionStorage', {getItem: () => null, setItem: () => { throw new Error('quota') }})
    start()
    otherTabVisible()
    show('hidden')

    await pass(WELL_PAST)

    expect(reload).not.toHaveBeenCalled()
  })
})

describe('tabBootsPaused', () => {
  const pauseThisTab = async () => {
    start()
    otherTabVisible()
    show('hidden')
    await pass(HIDDEN_BEFORE_PAUSE_MS)
  }

  it('is false for a hidden tab that was never paused', () => {
    visibility = 'hidden'
    expect(tabBootsPaused()).toBe(false)
  })

  it('forgets the pause once the tab boots visible', async () => {
    await pauseThisTab()
    visibility = 'visible'
    expect(tabBootsPaused()).toBe(false)

    visibility = 'hidden'
    expect(tabBootsPaused()).toBe(false)
  })
})

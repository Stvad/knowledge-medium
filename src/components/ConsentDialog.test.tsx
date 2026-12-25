// @vitest-environment happy-dom
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ConsentDialog, textReview } from './ConsentDialog.tsx'
import { revealHiddenCharacters } from './hiddenCharacters.ts'

const confirmButton = () => screen.getByRole('button', {name: 'Approve'})

const onConfirm = vi.fn()
const renderDialog = (text?: string, {showLabel}: {showLabel?: string} = {}) => render(
  <ConsentDialog
    title="Approve?"
    description="Read it first."
    confirmLabel="Approve"
    review={text === undefined ? undefined : {...textReview(text), showLabel}}
    onConfirm={onConfirm}
    onCancel={vi.fn()}
  />,
)

/** Whether this window is the one the user is on, as the document reports it. */
let looking = {focused: true, visible: true}
const setLooking = (next: typeof looking) => { looking = next }

/** happy-dom does no layout: the box's geometry is whatever this says, and a size
 *  change reaches the dialog only through `resize()`, as a browser's ResizeObserver would. */
let geometry = {scrollHeight: 0, clientHeight: 0}
const observers = new Set<() => void>()
const resize = (next: typeof geometry) => {
  geometry = next
  act(() => { for (const notify of observers) notify() })
}

describe('ConsentDialog', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    onConfirm.mockClear()
    setLooking({focused: true, visible: true})
    vi.spyOn(document, 'hasFocus').mockImplementation(() => looking.focused)
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => looking.visible ? 'visible' : 'hidden')
    geometry = {scrollHeight: 0, clientHeight: 0}
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => geometry.scrollHeight)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => geometry.clientHeight)
    vi.stubGlobal('ResizeObserver', class {
      private readonly notify: () => void
      constructor(callback: () => void) { this.notify = () => callback() }
      observe() { observers.add(this.notify) }
      disconnect() { observers.delete(this.notify) }
    })
  })
  afterEach(() => {
    observers.clear()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('arms the confirm only after a delay, so a click already in flight cannot land on it', () => {
    renderDialog()
    expect(confirmButton()).toBeDisabled()
    act(() => { vi.advanceTimersByTime(600) })
    expect(confirmButton()).toBeEnabled()
  })

  // A page can open the prompt in a window behind its own, then get out of the way
  // between the two clicks of a double click.
  it.each([
    ['unfocused', {focused: false, visible: true}, () => window.dispatchEvent(new Event('focus'))],
    ['hidden', {focused: true, visible: false}, () => document.dispatchEvent(new Event('visibilitychange'))],
  ])('starts the delay only once a window opened %s is looked at', (_name, away, arrive) => {
    setLooking(away)
    renderDialog()
    act(() => { vi.advanceTimersByTime(5_000) })
    expect(confirmButton()).toBeDisabled()

    setLooking({focused: true, visible: true})
    act(() => { arrive() })
    act(() => { vi.advanceTimersByTime(400) })
    expect(confirmButton()).toBeDisabled()
    act(() => { vi.advanceTimersByTime(200) })
    expect(confirmButton()).toBeEnabled()
  })

  it('disarms when the user leaves for another window', () => {
    renderDialog()
    act(() => { vi.advanceTimersByTime(600) })
    setLooking({focused: false, visible: true})
    act(() => {
      window.dispatchEvent(new Event('blur'))
      confirmButton().click()
    })
    expect(onConfirm).not.toHaveBeenCalled()
    act(() => { vi.advanceTimersByTime(5_000) })
    expect(confirmButton()).toBeDisabled()
  })

  it('ignores a click that arrives with the focus, before the button could be drawn disabled', () => {
    renderDialog()
    act(() => { vi.advanceTimersByTime(600) })

    // Outside act: nothing has rendered between the focus and the click.
    window.dispatchEvent(new Event('focus'))
    expect(confirmButton()).toBeEnabled()
    confirmButton().click()
    expect(onConfirm).not.toHaveBeenCalled()

    act(() => { vi.advanceTimersByTime(600) })
    fireEvent.click(confirmButton())
    expect(onConfirm).toHaveBeenCalledOnce()
  })

  it('arms the confirm only once the reviewed text has been scrolled to its end', () => {
    renderDialog('line\n'.repeat(500))
    resize({scrollHeight: 5000, clientHeight: 200})
    act(() => { vi.advanceTimersByTime(600) })
    expect(confirmButton()).toBeDisabled()

    const box = screen.getByTestId('consent-reviewed')
    box.scrollTop = 4800
    fireEvent.scroll(box)
    expect(confirmButton()).toBeEnabled()
  })

  it('shows the reviewed text whole, with a size summary', () => {
    renderDialog('a\nb\nc')
    const box = screen.getByTestId('consent-reviewed')
    expect(box.textContent).toBe('a\nb\nc')
    expect(screen.getByText(/3 lines/)).toBeTruthy()
  })

  it('arms for a reviewed text that fits without scrolling', () => {
    renderDialog('short')
    resize({scrollHeight: 40, clientHeight: 200})
    act(() => { vi.advanceTimersByTime(600) })
    expect(confirmButton()).toBeEnabled()
  })

  it('judges fit only once laid out, and again when the review grows past the box', () => {
    geometry = {scrollHeight: 40, clientHeight: 200}
    renderDialog('short')
    act(() => { vi.advanceTimersByTime(600) })
    expect(confirmButton()).toBeDisabled()

    resize({scrollHeight: 40, clientHeight: 200})
    expect(confirmButton()).toBeEnabled()
    resize({scrollHeight: 2400, clientHeight: 200})
    expect(confirmButton()).toBeDisabled()
  })

  it('arms without reading an optional review, which stays one click away', () => {
    renderDialog('line\n'.repeat(500), {showLabel: 'Show code'})
    resize({scrollHeight: 5000, clientHeight: 200})
    act(() => { vi.advanceTimersByTime(600) })
    expect(confirmButton()).toBeEnabled()
    expect(screen.queryByTestId('consent-reviewed')).toBeNull()

    fireEvent.click(screen.getByRole('button', {name: /Show code/}))
    resize({scrollHeight: 5000, clientHeight: 200})
    expect(screen.getByTestId('consent-reviewed')).toBeTruthy()
    expect(confirmButton()).toBeEnabled()
  })
})

describe('revealHiddenCharacters', () => {
  it('makes bidi controls, zero-width and control characters visible', () => {
    const sample = ['a', 0x202E, 'b', 0x200B, 'c', 0x2066, 'd', 0x07, 'e'].map(part =>
      typeof part === 'number' ? String.fromCodePoint(part) : part).join('')
    expect(revealHiddenCharacters(sample))
      .toBe('a⟨U+202E⟩b⟨U+200B⟩c⟨U+2066⟩d⟨U+0007⟩e')
  })

  it('makes variation selectors, tag characters and invisible fillers visible', () => {
    const sample = ['x', 0xFE0F, 'y', 0xE0041, 'z', 0x3164, 'w', 0x2028, 'v'].map(part =>
      typeof part === 'number' ? String.fromCodePoint(part) : part).join('')
    expect(revealHiddenCharacters(sample)).toBe('x⟨U+FE0F⟩y⟨U+E0041⟩z⟨U+3164⟩w⟨U+2028⟩v')
  })

  it('leaves ordinary text, newlines and tabs alone', () => {
    expect(revealHiddenCharacters('const x = 1\n\tdone — ok')).toBe('const x = 1\n\tdone — ok')
  })
})

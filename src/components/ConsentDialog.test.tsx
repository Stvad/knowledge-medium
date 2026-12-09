// @vitest-environment happy-dom
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ConsentDialog, type Reviewed } from './ConsentDialog.tsx'
import { revealHiddenCharacters } from './hiddenCharacters.ts'

const confirmButton = () => screen.getByRole('button', {name: 'Approve'})

const renderDialog = (reviewed?: Reviewed, {optionalReview = false} = {}) => render(
  <ConsentDialog
    title="Approve?"
    description="Read it first."
    confirmLabel="Approve"
    reviewed={reviewed}
    optionalReview={optionalReview}
    onConfirm={vi.fn()}
    onCancel={vi.fn()}
  />,
)

/** happy-dom does no layout, and the fit is judged as the box attaches, so the
 *  geometry of a long or short text has to exist before render. */
const withGeometry = (geometry: {scrollHeight: number, clientHeight: number}, run: () => void) => {
  const scrollHeight = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(geometry.scrollHeight)
  const clientHeight = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(geometry.clientHeight)
  try {
    run()
  } finally {
    scrollHeight.mockRestore()
    clientHeight.mockRestore()
  }
}

describe('ConsentDialog', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('arms the confirm only after a delay, so a click already in flight cannot land on it', () => {
    renderDialog()
    expect(confirmButton()).toBeDisabled()
    act(() => { vi.advanceTimersByTime(600) })
    expect(confirmButton()).toBeEnabled()
  })

  it('arms the confirm only once the reviewed text has been scrolled to its end', () => {
    withGeometry({scrollHeight: 5000, clientHeight: 200}, () => {
      renderDialog('line\n'.repeat(500))
      act(() => { vi.advanceTimersByTime(600) })
      expect(confirmButton()).toBeDisabled()

      const box = screen.getByTestId('consent-reviewed')
      box.scrollTop = 4800
      fireEvent.scroll(box)
      expect(confirmButton()).toBeEnabled()
    })
  })

  it('shows the reviewed text whole, with a size summary', () => {
    renderDialog('a\nb\nc')
    const box = screen.getByTestId('consent-reviewed')
    expect(box.textContent).toBe('a\nb\nc')
    expect(screen.getByText(/3 lines/)).toBeTruthy()
  })

  it('arms for a reviewed text that fits without scrolling', () => {
    withGeometry({scrollHeight: 40, clientHeight: 200}, () => {
      renderDialog('short')
      act(() => { vi.advanceTimersByTime(600) })
      expect(confirmButton()).toBeEnabled()
    })
  })

  it('arms without reading an optional review, which stays one click away', () => {
    withGeometry({scrollHeight: 5000, clientHeight: 200}, () => {
      renderDialog('line\n'.repeat(500), {optionalReview: true})
      act(() => { vi.advanceTimersByTime(600) })
      expect(confirmButton()).toBeEnabled()
      expect(screen.queryByTestId('consent-reviewed')).toBeNull()

      fireEvent.click(screen.getByRole('button', {name: /Show/}))
      expect(screen.getByTestId('consent-reviewed')).toBeTruthy()
      expect(confirmButton()).toBeEnabled()
    })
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

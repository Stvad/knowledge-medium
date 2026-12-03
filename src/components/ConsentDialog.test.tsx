// @vitest-environment happy-dom
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ConsentDialog, revealHiddenCharacters } from './ConsentDialog.tsx'

const confirmButton = () => screen.getByRole('button', {name: 'Approve'})

const renderDialog = (reviewed?: string) => render(
  <ConsentDialog
    title="Approve?"
    description="Read it first."
    confirmLabel="Approve"
    reviewed={reviewed}
    onConfirm={vi.fn()}
    onCancel={vi.fn()}
  />,
)

/** happy-dom does no layout; give the reviewed box the geometry of a long text. */
const giveScrollGeometry = (box: HTMLElement, {scrollHeight, clientHeight}: {scrollHeight: number, clientHeight: number}) => {
  Object.defineProperty(box, 'scrollHeight', {configurable: true, value: scrollHeight})
  Object.defineProperty(box, 'clientHeight', {configurable: true, value: clientHeight})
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
    renderDialog('line\n'.repeat(500))
    const box = screen.getByTestId('consent-reviewed')
    giveScrollGeometry(box, {scrollHeight: 5000, clientHeight: 200})
    fireEvent.scroll(box, {target: {scrollTop: 0}})
    act(() => { vi.advanceTimersByTime(600) })
    expect(confirmButton()).toBeDisabled()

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
})

describe('revealHiddenCharacters', () => {
  it('makes bidi controls, zero-width and control characters visible', () => {
    expect(revealHiddenCharacters('a‮b​c⁦d\u0007e'))
      .toBe('a⟨U+202E⟩b⟨U+200B⟩c⟨U+2066⟩d⟨U+0007⟩e')
  })

  it('leaves ordinary text, newlines and tabs alone', () => {
    expect(revealHiddenCharacters('const x = 1\n\tdone — ok')).toBe('const x = 1\n\tdone — ok')
  })
})

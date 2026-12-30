// @vitest-environment happy-dom
import { act, fireEvent, render, screen } from '@testing-library/react'
import type { ComponentType } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { confirmExtensionApproval } from '@/extensions/confirmExtensionApproval.js'

const openDialog = vi.hoisted(() => vi.fn())
vi.mock('@/utils/dialogs.js', () => ({openDialog}))

/** Opens the review and renders the dialog it asked for. */
const openReview = (approvedSource: string | undefined) => {
  openDialog.mockImplementation((Component: ComponentType<{resolve: () => void, cancel: () => void}>, props: object) => {
    render(<Component {...props} resolve={vi.fn()} cancel={vi.fn()}/>)
    return new Promise(() => {})
  })
  void confirmExtensionApproval({name: 'Ext', source: 'const b = 2', approvedSource})
  act(() => { vi.advanceTimersByTime(600) })
}

describe('confirmExtensionApproval', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('leaves the diff of an update one click away, not required', () => {
    openReview('const a = 1')
    expect(screen.queryByTestId('consent-reviewed')).toBeNull()
    expect(screen.getByRole('button', {name: 'Approve update'})).toBeEnabled()

    fireEvent.click(screen.getByRole('button', {name: /Show diff/}))
    const diff = screen.getByTestId('consent-reviewed').textContent
    expect(diff).toContain('const a = 1')
    expect(diff).toContain('const b = 2')
    expect(screen.getByRole('button', {name: 'Approve update'})).toBeEnabled()
  })

  it('leaves the source of a first approval one click away, not required', () => {
    openReview(undefined)
    expect(screen.getByRole('button', {name: /Show code/})).toBeTruthy()
    expect(screen.queryByTestId('consent-reviewed')).toBeNull()
    expect(screen.getByRole('button', {name: 'Approve'})).toBeEnabled()
  })

  it('shows the source, not an empty diff, when the same source is approved again', () => {
    openReview('const b = 2')
    expect(screen.getByRole('button', {name: /Show code/})).toBeTruthy()
    expect(screen.getByRole('button', {name: 'Approve'})).toBeTruthy()
  })
})

// @vitest-environment happy-dom
import { act, render, screen } from '@testing-library/react'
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

  it('requires reading the changes to an extension approved here before', () => {
    openReview('const a = 1')
    expect(screen.queryByRole('button', {name: /Show code/})).toBeNull()
    expect(screen.getByTestId('consent-reviewed')).toBeTruthy()
    expect(screen.getByRole('button', {name: 'Approve update'})).toBeDisabled()
  })

  it('leaves the source of a first approval one click away, not required', () => {
    openReview(undefined)
    expect(screen.getByRole('button', {name: /Show code/})).toBeTruthy()
    expect(screen.queryByTestId('consent-reviewed')).toBeNull()
    expect(screen.getByRole('button', {name: 'Approve'})).toBeEnabled()
  })
})

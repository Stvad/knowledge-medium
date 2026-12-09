// @vitest-environment happy-dom
import { act, render, renderHook, screen } from '@testing-library/react'
import type { ComponentType } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { confirmExtensionApproval } from '@/extensions/confirmExtensionApproval.js'
import { useExtensionsUnderReview } from '@/extensions/extensionsUnderReview.js'

const openDialog = vi.hoisted(() => vi.fn())
vi.mock('@/utils/dialogs.js', () => ({openDialog}))

/** Opens the review and renders the dialog it asked for; `answer` settles it. */
const openReview = (approvedSource: string | undefined) => {
  let answer!: (value: true | undefined) => void
  openDialog.mockImplementation((Component: ComponentType<{resolve: () => void, cancel: () => void}>, props: object) => {
    render(<Component {...props} resolve={vi.fn()} cancel={vi.fn()}/>)
    return new Promise(resolve => { answer = resolve })
  })
  const result = confirmExtensionApproval({blockId: 'ext', name: 'Ext', source: 'const b = 2', approvedSource})
  return {result, answer: (value: true | undefined) => answer(value)}
}

describe('confirmExtensionApproval', () => {
  beforeEach(() => { vi.clearAllMocks() })

  it('requires reading the changes to an extension approved here before', async () => {
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(5000)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(200)
    try {
      openReview('const a = 1')
      expect(screen.queryByRole('button', {name: /Show code/})).toBeNull()
      expect(screen.getByTestId('consent-reviewed')).toBeTruthy()
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 600)) })
      expect(screen.getByRole('button', {name: 'Approve update'})).toBeDisabled()
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('leaves the source of a first approval one click away, not required', () => {
    openReview(undefined)
    expect(screen.getByRole('button', {name: /Show code/})).toBeTruthy()
    expect(screen.queryByTestId('consent-reviewed')).toBeNull()
  })

  it('marks the extension under review until the dialog settles', async () => {
    const underReview = renderHook(() => useExtensionsUnderReview())
    const {result, answer} = openReview(undefined)
    expect(underReview.result.current.has('ext')).toBe(true)

    await act(async () => { answer(true); await result })
    expect(await result).toBe(true)
    expect(underReview.result.current.has('ext')).toBe(false)
  })
})

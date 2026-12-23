// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { PausedTab } from './PausedTab'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const renderWhile = (state: DocumentVisibilityState) => {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state)
  const reload = vi.fn()
  render(<PausedTab reload={reload}/>)
  return {visibility, reload}
}

describe('PausedTab', () => {
  it('reopens the app when the tab is shown', () => {
    const {visibility, reload} = renderWhile('hidden')
    expect(reload).not.toHaveBeenCalled()

    visibility.mockReturnValue('visible')
    document.dispatchEvent(new Event('visibilitychange'))

    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('reopens at once when the tab was shown before it mounted', () => {
    expect(renderWhile('visible').reload).toHaveBeenCalledTimes(1)
  })
})

// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { useIsMobile } from '@/utils/react'

const stubViewport = (initial: boolean) => {
  let matches = initial
  const listeners = new Set<() => void>()
  vi.stubGlobal('matchMedia', (media: string) => ({
    media,
    get matches() { return matches },
    addEventListener: (_type: string, listener: () => void) => { listeners.add(listener) },
    removeEventListener: (_type: string, listener: () => void) => { listeners.delete(listener) },
  }))
  return {
    resize: (next: boolean) => {
      matches = next
      for (const listener of [...listeners]) listener()
    },
    listenerCount: () => listeners.size,
  }
}

describe('useIsMobile', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  const renderProbe = () => {
    const seen: boolean[] = []
    const Probe = () => {
      seen.push(useIsMobile())
      return null
    }
    return {seen, ...render(<Probe/>)}
  }

  it('answers from the media query on the first render', () => {
    stubViewport(true)
    const {seen} = renderProbe()
    expect(seen[0]).toBe(true)
  })

  it('follows the viewport after mount and stops listening on unmount', () => {
    const viewport = stubViewport(true)
    const {seen, unmount} = renderProbe()

    act(() => viewport.resize(false))
    expect(seen.at(-1)).toBe(false)

    unmount()
    expect(viewport.listenerCount()).toBe(0)
  })
})

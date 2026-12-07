import { useCallback, useSyncExternalStore } from 'react'
import { MOBILE_BREAKPOINT_QUERY, POINTER_COARSE_QUERY } from './viewport.js'

const mediaQueryList = (query: string): MediaQueryList | null =>
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(query)
    : null

/** A media query's current answer, correct on the FIRST render and on every
 *  later one.
 *
 *  A component must read a media query through this hook, never by calling
 *  `matchMedia` (or `isMobileViewport`) in its render body: React Compiler
 *  sees such a call as a pure expression with no inputs and caches its result
 *  for the life of the component instance, so the component keeps the answer
 *  it mounted with whatever the viewport does afterwards. */
const useMediaQuery = (query: string): boolean => {
  const subscribe = useCallback((onChange: () => void) => {
    const list = mediaQueryList(query)
    list?.addEventListener('change', onChange)
    return () => list?.removeEventListener('change', onChange)
  }, [query])
  return useSyncExternalStore(
    subscribe,
    () => mediaQueryList(query)?.matches ?? false,
    () => false,
  )
}

export const useIsMobile = () => useMediaQuery(MOBILE_BREAKPOINT_QUERY)

/** Whether the PRIMARY pointing device is coarse (touch/stylus) — i.e. a
 *  phone, tablet, or a convertible in tablet mode. Reads `false` on desktops,
 *  laptops, and touch laptops / convertibles in laptop mode, where the primary
 *  pointer is a mouse/trackpad (`fine`) even if a touchscreen is also present.
 *  Reactive: attaching a mouse can flip the primary pointer to fine. */
export const usePointerCoarse = () => useMediaQuery(POINTER_COARSE_QUERY)

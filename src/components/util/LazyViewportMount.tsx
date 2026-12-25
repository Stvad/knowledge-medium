import { BLOCK_SHELL_ATTRIBUTE } from '@/extensions/blockInteraction.js'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { nearestScrollableAncestor } from '@/utils/dom.js'
import { registerPendingLazyMount } from './lazyMountRegistry.js'

/** Session-scoped cache of measured lazy-rendered heights, keyed by the
 *  caller's stable cache key. It lets remounted placeholders reserve the
 *  last known size for the same item, reducing layout shuffle. */
const measuredHeights = new Map<string, number>()

/** The items whose content was on screen when it last unmounted. Those start
 *  mounted, so coming back to a page shows the same view in its first frame and
 *  the scroll restore finds its anchor row there. Only those: an item that
 *  merely mounted at some point goes through the observer again, or a page read
 *  to its end would mount whole on every later visit. */
const onScreenWhenLeft = new Set<string>()

const isOnScreen = (el: HTMLElement): boolean => {
  const {top, bottom} = el.getBoundingClientRect()
  return bottom > 0 && top < window.innerHeight
}

/**
 * Cap on how far ABOVE the scrollport we pre-mount, regardless of the
 * caller's `overscanPx`.
 *
 * Overscan exists so scrolling (and keyboard navigation) doesn't run into
 * placeholders, and both of those overwhelmingly move DOWN — upward rows are
 * usually mounted already, since mounting is sticky. (Not after a scroll
 * restore, where nothing above the landing point has mounted yet — and the
 * boundary fall-through does NOT rescue that direction, because the panel's
 * top-level row is always mounted, so the upward walker always finds *a*
 * neighbour. Moving up across an unmounted region jumps to that row.
 * Pre-existing, and the reason to keep some upward overscan rather than
 * none.) Pre-mounting far above
 * costs on both sides: it roughly doubles the mounted set at rest, and each
 * row that mounts above the fold swaps its height estimate for its real
 * height, pushing visible content down on engines without scroll anchoring
 * (WebKit doesn't support `overflow-anchor`, so iOS/Safari take the jump).
 *
 * Callers' `overscanPx` therefore sets the downward distance, which is the
 * one that has to cover a keystroke; upward is clamped to this.
 */
const UPWARD_OVERSCAN_CAP_PX = 200

export interface LazyViewportPlaceholderProps {
  reservedHeight: number
}

interface LazyViewportMountProps {
  cacheKey: string
  estimatedHeightPx: number
  overscanPx: number
  children: ReactNode
  renderPlaceholder: (props: LazyViewportPlaceholderProps) => ReactNode
  /** The block this row renders. REQUIRED, even when `cacheKey` already is
   *  `lazyBlockCacheKey(blockId)`: it is what keeps a row reachable by block
   *  id whatever key its surface chose, and a surface that forgets it goes
   *  silently unreachable to keyboard navigation and to scroll restore — see
   *  `lazyMountRegistry`. Optional was tried and immediately drifted: the
   *  recents rows shipped without it. */
  blockId: string
  /** For content that holds many rows: every block in it, `blockId` the first.
   *  Wanting any of them mounts this, and its own wrapper mounts the row. Keep
   *  the array's identity while its ids are the same. */
  groupBlockIds?: readonly string[]
  /** The render scope the row WILL have once it mounts. Optional, and only
   *  worth passing when the wrapper renders the row in the scope it already
   *  sits in — `LazyBlockComponent` does; a surface that mints a new scope
   *  inside the wrapper (a backlink entry, a recents embed) must NOT, because
   *  the scope it would have to name isn't decided out here. Supplying it
   *  publishes this placeholder as that row's reserved place in document
   *  order (see `rowSlotIn` in the spatial-navigation walker); omitting it
   *  leaves the placeholder anonymous, which costs only that a keyboard move
   *  can't reason about the row until it mounts. */
  renderScopeId?: string
}

/**
 * Defers mounting expensive content until its placeholder approaches the
 * viewport. Once mounted, content stays mounted; teardown churn is more
 * expensive than keeping a few idle subscriptions alive.
 *
 * Test/SSR fallback: if IntersectionObserver is unavailable, mounts
 * immediately so callers behave like their non-lazy equivalents.
 */
export function LazyViewportMount({
  cacheKey,
  estimatedHeightPx,
  overscanPx,
  children,
  renderPlaceholder,
  blockId,
  groupBlockIds,
  renderScopeId,
}: LazyViewportMountProps) {
  const [mounted, setMounted] = useState(
    () => typeof IntersectionObserver === 'undefined' || onScreenWhenLeft.has(cacheKey),
  )
  const containerRef = useRef<HTMLDivElement | null>(null)

  // A layout effect: its cleanup still finds the element in the document. Only
  // for mounted content: the same page in another panel leaves placeholders,
  // which say nothing of what this one showed.
  useLayoutEffect(() => {
    if (!mounted) return
    const el = containerRef.current
    if (!el) return
    return () => {
      if (isOnScreen(el)) onScreenWhenLeft.add(cacheKey)
      else onScreenWhenLeft.delete(cacheKey)
    }
  }, [mounted, cacheKey])

  useEffect(() => {
    if (mounted) return
    const el = containerRef.current
    if (!el) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) setMounted(true)
      },
      // Root at the scrolling ancestor, not the viewport: `rootMargin`
      // expands only the ROOT's rect, while the clip rect of every scrolling
      // ancestor in between is applied unexpanded. Rooted at the viewport
      // (the default) our overscan was therefore worth nothing inside a
      // scrolling panel — rows mounted only once they were literally on
      // screen, so "the next row" was routinely absent from the DOM.
      //
      // Accepted cost of rooting here: clips ABOVE the root no longer apply
      // either, so rows in a panel that is itself scrolled out of view
      // horizontally (≥4 open columns in `.layout`) mount anyway. Bounded by
      // that panel's own scrollport, and mounting is sticky, so it's a
      // one-off per column. Don't "fix" it by AND-ing a viewport-rooted
      // observer: that reimposes the unexpanded panel clip and takes the
      // overscan back to zero.
      {
        root: nearestScrollableAncestor(el),
        rootMargin: `${Math.min(overscanPx, UPWARD_OVERSCAN_CAP_PX)}px 0px ${overscanPx}px 0px`,
      },
    )
    observer.observe(el)
    return () => observer.disconnect()
  }, [mounted, overscanPx])

  // While showing a placeholder, stay reachable by key so a focus write can
  // pull this row into existence — rationale in `lazyMountRegistry`.
  useEffect(() => {
    if (mounted) return
    return registerPendingLazyMount(cacheKey, () => setMounted(true), groupBlockIds ?? [blockId])
  }, [mounted, cacheKey, blockId, groupBlockIds])

  useEffect(() => {
    if (!mounted) return
    const el = containerRef.current
    if (!el) return
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      const h = el.offsetHeight
      if (h > 0) measuredHeights.set(cacheKey, h)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [mounted, cacheKey])

  if (mounted) {
    return (
      <div ref={containerRef}>
        {children}
      </div>
    )
  }

  const measuredHeight = measuredHeights.get(cacheKey)
  return (
    // These mark WHERE this row is reserved while it waits. Same reason the
    // `blockId` prop is required at all: a deferred row must stay findable.
    // Mounting it needs the registry above; deciding whether a keyboard move
    // would jump OVER it needs its position, which only the DOM has (see
    // `rowSlotIn` in the spatial-navigation walker). Set on the placeholder
    // branch only, so they mean "deferred", not "a row lives somewhere here".
    //
    // The scope is what makes the slot USABLE for that: one block renders under
    // many scopes, and a wrapper that mints its own inside itself (a backlink
    // entry, a recents embed) reserves a place for a row that will NOT belong
    // to the scope surrounding it. Such a wrapper passes no scope, and a
    // consumer must then ignore the slot rather than guess from its neighbours.
    <div
      ref={containerRef}
      // Fixed here, because a placeholder's own parts (a skeleton line, padding)
      // may add up to more than the row did. An estimate is not worth enforcing.
      style={{height: measuredHeight}}
      data-lazy-block-id={blockId}
      data-lazy-render-scope-id={renderScopeId}
      // …and that a pointer landing anywhere in the reserved area belongs to
      // the row waiting there, not to the surface showing it. Here rather than
      // inside the placeholder because callers wrap their own chrome around one
      // — padding, a header skeleton, a whole group's height — and only this
      // element spans all of it.
      {...{[BLOCK_SHELL_ATTRIBUTE]: 'true'}}
    >
      {renderPlaceholder({
        reservedHeight: measuredHeight ?? estimatedHeightPx,
      })}
    </div>
  )
}

/** Test-only: drop the session caches. Without this, an item that was on screen
 *  in an earlier test starts the next one already mounted. */
export const __resetLazyMountCachesForTesting = (): void => {
  onScreenWhenLeft.clear()
  measuredHeights.clear()
}

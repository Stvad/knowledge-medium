// What this session remembers of lazily mounted items, by their cache key.

/** Measured heights. They let a remounted placeholder reserve the last known
 *  size for the same item, reducing layout shuffle. */
export const measuredHeights = new Map<string, number>()

/** The items whose content was on screen when it last unmounted. Those start
 *  mounted, so coming back to a page shows the same view in its first frame and
 *  the scroll restore finds its anchor row there. Only those: an item that
 *  merely mounted at some point goes through the observer again, or a page read
 *  to its end would mount whole on every later visit. */
export const onScreenWhenLeft = new Set<string>()

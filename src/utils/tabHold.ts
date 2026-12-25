/**
 * "Do not unload this tab": held while the tab has something a reload would
 * destroy, such as a running job or text that is not stored yet. Read by the
 * hidden-tab pause (`@/utils/hiddenTabPause`), which reloads a tab without
 * asking. Its header lists what blocks a pause without a hold.
 */

// eslint-disable-next-line callback-set/prefer-callback-set -- predicates that are asked, not listeners that are notified
const holds = new Set<() => boolean>()

/** Holds the tab whenever `isNeeded` says so, for state its owner already
 *  keeps. Returns an idempotent release. */
export const holdTabWhen = (isNeeded: () => boolean): (() => void) => {
  const hold = () => isNeeded()
  holds.add(hold)
  return () => { holds.delete(hold) }
}

/** Holds the tab until the returned, idempotent release is called. */
export const holdTab = (): (() => void) => holdTabWhen(() => true)

export const holdTabWhile = async <T>(work: () => Promise<T>): Promise<T> => {
  const release = holdTab()
  try {
    return await work()
  } finally {
    release()
  }
}

export const isTabHeld = (): boolean => [...holds].some(isNeeded => isNeeded())

/**
 * "Do not unload this tab": held while the tab has something a reload would
 * destroy, such as a running job or text that is not stored yet. Read by the
 * hidden-tab pause (`@/utils/hiddenTabPause`), which reloads a tab without
 * asking. A write in flight needs no hold; the pause checks the repo for that.
 */

const holds = new Set<symbol>()

/** Returns an idempotent release. */
export const holdTab = (): (() => void) => {
  const hold = Symbol('tab-hold')
  holds.add(hold)
  return () => { holds.delete(hold) }
}

export const holdTabWhile = async <T>(work: () => Promise<T>): Promise<T> => {
  const release = holdTab()
  try {
    return await work()
  } finally {
    release()
  }
}

export const isTabHeld = (): boolean => holds.size > 0

import {useSyncExternalStore} from 'react'
import {CallbackSet} from '@/utils/callbackSet.js'

/** Extensions whose approval dialog is open (or queued). Surfaces that nag about a
 *  pending approval step aside while the user is already reviewing it. */
let underReview: ReadonlySet<string> = new Set()
const subscribers = new CallbackSet('extensionsUnderReview')

const replace = (next: Set<string>): void => {
  underReview = next
  subscribers.notify()
}

/** Marks `blockId` as under review; call the returned release once its dialog closes. */
export const markUnderReview = (blockId: string): (() => void) => {
  replace(new Set(underReview).add(blockId))
  let released = false
  return () => {
    if (released) return
    released = true
    const next = new Set(underReview)
    next.delete(blockId)
    replace(next)
  }
}

const subscribe = (callback: () => void): (() => void) => subscribers.add(callback)
const getSnapshot = (): ReadonlySet<string> => underReview

export const useExtensionsUnderReview = (): ReadonlySet<string> =>
  useSyncExternalStore(subscribe, getSnapshot)

import { useCallback, useEffect, useRef, useState } from 'react'
import type { Handle } from '@/data/api'
import type { GroupedBacklinksResult } from './query.ts'
import { stabilizeGroupedResult, type StickyGroupsState } from './stickyGroups.ts'

const MAX_POST_SETTLE_DRAIN_ATTEMPTS = 20

type GroupedHandle<R> = Pick<Handle<R>, 'key' | 'load' | 'subscribe'>

interface Snapshot<R> {
  /** Null when the first load for this baseline failed. */
  result: R | null
  sticky: StickyGroupsState | null
  baselineKey: string
  epoch: number
}

const waitForPostSettleReload = (): Promise<void> =>
  new Promise(resolve => queueMicrotask(resolve))

const loadSettled = async <R>(handle: GroupedHandle<R>): Promise<R> => {
  let result = await handle.load()
  // A LoaderHandle load invalidated mid-flight resolves with its dirty
  // read, then schedules a clean rerun in a microtask. Drain that rerun
  // before using the result as a new display-order baseline.
  for (let attempt = 0; attempt < MAX_POST_SETTLE_DRAIN_ATTEMPTS; attempt += 1) {
    await waitForPostSettleReload()
    const next = await handle.load()
    if (Object.is(next, result)) return next
    result = next
  }
  throw new Error('Grouped backlinks load did not settle after repeated post-settle reloads')
}

const loadSettledWithRetry = async <R>(handle: GroupedHandle<R>): Promise<R> => {
  try {
    return await loadSettled(handle)
  } catch (error) {
    await waitForPostSettleReload()
    try {
      return await loadSettled(handle)
    } catch {
      throw error
    }
  }
}

/** A grouped query's result with every item kept in the group it was first
 *  shown in, for a list someone is working through (`stickyGroups.ts`).
 *
 *  - `live: false` keeps the last result on screen, unsubscribed; turning it
 *    back on refreshes once.
 *  - The arrangement starts over when `baselineKey` changes. It defaults to the
 *    handle's key; pass one that leaves out an argument whose change should
 *    add items without rearranging the rest.
 *
 *  `result` is null until the first load for the baseline settles, and stays
 *  null with `failed` set if that load fails. */
export const useStickyGroupedResult = <R extends GroupedBacklinksResult>(
  handle: GroupedHandle<R>,
  {live = true, baselineKey = handle.key}: {live?: boolean; baselineKey?: string} = {},
): {result: R | null; failed: boolean} => {
  const [snapshot, setSnapshot] = useState<Snapshot<R> | null>(null)
  // Counts baselines, so returning to an earlier key starts over too.
  const [epochState, setEpochState] = useState(() => ({key: baselineKey, epoch: 0}))
  let epoch = epochState.epoch
  if (epochState.key !== baselineKey) {
    epoch += 1
    setEpochState({key: baselineKey, epoch})
  }

  const isCurrent = useCallback(
    (candidate: Snapshot<R> | null): candidate is Snapshot<R> =>
      candidate?.baselineKey === baselineKey && candidate.epoch === epoch,
    [baselineKey, epoch],
  )
  const accept = useCallback((fresh: R) => {
    setSnapshot(previous => ({
      ...stabilizeGroupedResult(fresh, isCurrent(previous) ? previous.sticky : null),
      baselineKey,
      epoch,
    }))
  }, [baselineKey, epoch, isCurrent])

  useEffect(() => live ? handle.subscribe(accept) : undefined, [live, handle, accept])

  // A new baseline comes from an explicit fresh load. `useHandle` may
  // synchronously expose a cached stale `peek()` before its own load settles;
  // accepting that would preserve the old order after switching back to a
  // previously used filter/config key.
  useEffect(() => {
    let cancelled = false
    loadSettledWithRetry(handle).then(
      fresh => { if (!cancelled) accept(fresh) },
      () => {
        if (cancelled) return
        setSnapshot(previous => isCurrent(previous) ? previous : {result: null, sticky: null, baselineKey, epoch})
      },
    )
    return () => { cancelled = true }
  }, [handle, accept, isCurrent, baselineKey, epoch])

  const wasLive = useRef(live)
  useEffect(() => {
    const resumed = !wasLive.current && live
    wasLive.current = live
    if (!resumed) return undefined
    let cancelled = false
    loadSettledWithRetry(handle).then(
      fresh => { if (!cancelled) accept(fresh) },
      () => {/* keep the paused snapshot until a later live refresh succeeds */},
    )
    return () => { cancelled = true }
  }, [live, handle, accept])

  if (!isCurrent(snapshot)) return {result: null, failed: false}
  return {result: snapshot.result, failed: snapshot.result === null}
}

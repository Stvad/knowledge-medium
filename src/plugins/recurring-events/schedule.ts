/** Keeps every recurring event's next occurrence written while the app is open. */
import { appEffectsFacet, type AppEffect } from '@/extensions/core.js'
import type { Repo } from '@/data/repo'
import { todayIso } from '@/plugins/daily-notes/dailyNotes.js'
import { cadencedIdleJob } from '@/utils/cadencedIdleJob.js'
import { safeDecodeRowProperty } from '@/data/rowProperty'
import { reconcileEvent } from './reconcile.ts'
import { noticeDaysProp, RECURRING_EVENT_TYPE, ruleProp } from './schema.ts'

const FIRST_RUN_MS = 5_000
const AFTER_CHANGE_MS = 500
/** How long a new day, or a device that is still syncing, can go unnoticed. */
const REPEAT_MS = 10 * 60_000
const SYNC_RETRY_MS = 15_000

const job = cadencedIdleJob({firstDelayMs: FIRST_RUN_MS, repeatDelayMs: REPEAT_MS, label: 'recurring-events'})

/** One run over a workspace's events, skipping those `settled` already has at
 *  their present rule, notice and day. Resolves to the delay before the next
 *  run when it isn't the usual one. */
export const reconcileWorkspace = async (
  repo: Repo, workspaceId: string, today: string, settled: Map<string, string>, signal?: AbortSignal,
): Promise<number | void> => {
  if (repo.isReadOnly) return
  // A device that is behind may hold an old rule, and would write its day.
  const gap = await repo.workspaceViewGap(workspaceId)
  if (gap) return gap.transient ? SYNC_RETRY_MS : undefined

  for (const event of await repo.queryBlocks({workspaceId, types: [RECURRING_EVENT_TYPE]})) {
    if (signal?.aborted) return
    const state = JSON.stringify([
      today, safeDecodeRowProperty(event, ruleProp), safeDecodeRowProperty(event, noticeDaysProp),
    ])
    if (settled.get(event.id) === state) continue
    try {
      await reconcileEvent(repo, event.id, today)
      settled.set(event.id, state)
    } catch (error) {
      // One bad event must not stop the rest; the next run tries it again.
      console.error('[recurring-events] could not write the next occurrence', error)
    }
  }
}

export const recurringEventsEffect: AppEffect = {
  id: 'recurring-events.reconcile',
  start: ({repo, workspaceId}) => {
    if (!workspaceId) return
    const controller = new AbortController()
    const settled = new Map<string, string>()
    const loop = job.start(() => reconcileWorkspace(repo, workspaceId, todayIso(), settled, controller.signal))
    const unsubscribe = repo.subscribeBlocks(
      {workspaceId, types: [RECURRING_EVENT_TYPE]},
      () => loop.rearmIn(AFTER_CHANGE_MS),
    )
    return () => {
      controller.abort()
      unsubscribe()
      loop.stop()
    }
  },
}

export const recurringEventsEffectContribution = appEffectsFacet.of(recurringEventsEffect, {source: 'recurring-events'})

/**
 * Push loop — the daemon's consumer side of the in-tab watch-events
 * facility. Registers the config's watchers with the tab (detection
 * runs where the data layer is reactive), long-polls the bridge events
 * channel, and turns every settle event into an immediate engine tick.
 *
 * Events are ACCELERATORS, not truth: the tick re-derives everything
 * from graph state (status props, baselines, cursors), so duplicate,
 * missed, or spurious events cost at most one cheap tick — the polling
 * sweep in daemon.ts remains the correctness backstop. That's what
 * keeps this loop allowed to fail: any error just degrades to sweep
 * latency, never to missed work.
 */
import { errorMessage, type BridgeClient } from '@knowledge-medium/agent-cli/client'
import { TAB_CONNECTED_EVENT_TYPE, type WatchEventsWatcher } from '@knowledge-medium/agent-cli/protocol'
import type { DaemonConfig, Watcher } from './config.js'
import type { Graph } from './graph.js'
import { instanceName } from './instance.js'

/** Tab-side registrations expire without a refresh (a dead daemon must
 *  not leave watchers running forever); refresh at half the TTL so one
 *  missed cycle doesn't lapse the registration. */
export const REGISTRATION_TTL_MS = 10 * 60_000
export const REGISTRATION_REFRESH_MS = REGISTRATION_TTL_MS / 2
export const CLEAR_REGISTRATION_TIMEOUT_MS = 5_000

/** Settle window for query watchers: no user-typing semantics to wait
 *  out (rows appear atomically), just burst-coalescing. */
const QUERY_SETTLE_MS = 1_000

const EVENTS_TIMEOUT_MS = 25_000
const ERROR_BACKOFF_MS = 15_000
/** An old tab bundle rejects the watch-events command outright, and a
 *  read-only-scoped token can never register — retrying fast can't fix
 *  either; retry slowly (a reload/re-pair may). */
const UNSUPPORTED_BACKOFF_MS = 5 * 60_000

export interface PushDeps {
  client: Pick<BridgeClient, 'runCommand' | 'nextEvents'>
  config: DaemonConfig
  graph: Pick<Graph, 'resolvePageId'>
  /** Ask the main loop for an immediate tick (coalesced there). */
  requestTick: () => void
  log: (message: string) => void
  isStopping: () => boolean
  /** Interruptible sleep (resolves early on shutdown). */
  nap: (ms: number) => Promise<void>
  /** Aborts in-flight long-polls on shutdown. */
  stopSignal?: AbortSignal
  now?: () => number
}

const isPermanentRejection = (error: unknown): boolean => {
  const message = errorMessage(error)
  return message.includes('Unknown agent runtime command') // old tab bundle
    || message.includes('Invalid command body') // schema mismatch (old bundle / bad config)
    || message.includes('Token scope') // read-only token can't register watchers
}

export const buildRegistrationWatchers = async (
  watchers: readonly Watcher[],
  graph: Pick<Graph, 'resolvePageId'>,
): Promise<WatchEventsWatcher[]> =>
  Promise.all(watchers.map(async (watcher): Promise<WatchEventsWatcher> =>
    watcher.kind === 'backlinks'
      ? {
          kind: 'backlinks',
          name: watcher.name,
          targetId: await graph.resolvePageId(watcher.target),
          // The tab measures the settle at the source, so by the time the
          // event lands the engine's own settle gate passes. A device clock
          // ahead by more than the settle misses it and waits for the sweep.
          settleMs: watcher.settleMs,
        }
      : {
          kind: 'sql',
          name: watcher.name,
          sql: watcher.sql,
          params: watcher.params,
          tables: watcher.tables,
          settleMs: watcher.rowTasks ? watcher.settleMs : QUERY_SETTLE_MS,
      },
  ))

/** A tab keeps one registration per consumer, so each daemon instance
 *  registers as its own: two under one name would replace each other's. */
const sendWatchEventsRegistration = (
  client: Pick<BridgeClient, 'runCommand'>,
  consumer: string,
  watchers: readonly WatchEventsWatcher[],
  options: {timeoutMs?: number} = {},
): Promise<unknown> =>
  client.runCommand({
    type: 'watch-events',
    consumer,
    watchers: [...watchers],
    ttlMs: REGISTRATION_TTL_MS,
  }, options)

export const startPushLoop = async (deps: PushDeps): Promise<void> => {
  const {client, config, graph, requestTick, log, isStopping, nap, stopSignal} = deps
  const now = deps.now ?? Date.now
  const consumer = instanceName(config.instance)

  let cursor: number | null = null
  // null = not registered (never, or invalidated by an error/reset) —
  // NOT epoch 0, which would make first registration depend on the size
  // of the clock value.
  let registeredAt: number | null = null
  let announced = false

  while (!isStopping()) {
    try {
      if (registeredAt === null || now() - registeredAt >= REGISTRATION_REFRESH_MS) {
        const watchers = await buildRegistrationWatchers(config.watchers, graph)
        await sendWatchEventsRegistration(client, consumer, watchers)
        registeredAt = now()
        if (!announced) {
          announced = true
          log(`push: watch-events registered (${watchers.map(watcher => watcher.name).join(', ')}) — events beat the ${config.pollIntervalMs}ms sweep`)
        }
      }

      const response = await client.nextEvents({
        afterSeq: cursor,
        timeoutMs: EVENTS_TIMEOUT_MS,
        signal: stopSignal,
      })
      cursor = response.nextSeq
      if (response.reset) {
        // Bridge restarted: registration state is gone too, and unknown
        // events may have been dropped — re-register and sweep once.
        registeredAt = null
        log('push: bridge restarted — re-registering and sweeping')
        requestTick()
        continue
      }
      const relevant = response.events.filter(entry =>
        entry.event['type'] === 'watcher-settled' && entry.event['consumer'] === consumer)
      const tabConnected = response.events.some(entry => entry.event['type'] === TAB_CONNECTED_EVENT_TYPE)
      if (tabConnected) {
        // A new tab has no watchers: register with it now, and sweep for
        // anything written while none were registered.
        registeredAt = null
        log('push: a tab connected — re-registering and sweeping')
      }
      if (tabConnected || relevant.length > 0) requestTick()
    } catch (error) {
      if (isStopping()) return
      registeredAt = null // whatever broke, re-register once it heals
      if (isPermanentRejection(error)) {
        log(`push: tab/bridge rejected watch-events (${errorMessage(error)}) — polling only; retrying in ${UNSUPPORTED_BACKOFF_MS / 60_000}min`)
        await nap(UNSUPPORTED_BACKOFF_MS)
      } else {
        log(`push: ${errorMessage(error)} — retrying in ${ERROR_BACKOFF_MS / 1000}s`)
        await nap(ERROR_BACKOFF_MS)
      }
    }
  }
}

export const clearPushRegistration = async (
  client: Pick<BridgeClient, 'runCommand'>, instance: string | undefined,
): Promise<void> => {
  await sendWatchEventsRegistration(client, instanceName(instance), [], {timeoutMs: CLEAR_REGISTRATION_TIMEOUT_MS})
}

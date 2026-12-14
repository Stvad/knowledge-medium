import {describe, expect, it, vi} from 'vitest'
import {TAB_CONNECTED_EVENT_TYPE, type EventsNextResponse} from '@knowledge-medium/agent-cli/protocol'
import {parseConfig} from '../src/config'
import {
  buildRegistrationWatchers,
  CLEAR_REGISTRATION_TIMEOUT_MS,
  clearPushRegistration,
  REGISTRATION_REFRESH_MS,
  REGISTRATION_TTL_MS,
  startPushLoop,
} from '../src/push'

const PUSH_CONSUMER = 'agent-dispatch'

const config = parseConfig({
    workspaceId: 'ws-test',
  watchers: [
    {kind: 'backlinks', name: 'claude-mentions', target: 'claude', settleMs: 5_000},
    {kind: 'query', name: 'inbox', sql: 'SELECT id FROM blocks', tables: ['blocks', 'block_references']},
  ],
})

const graph = {resolvePageId: vi.fn(async (alias: string) => `page:${alias}`)}

const settled = (consumer: string, watcher: string, seq: number) => ({
  seq,
  receivedAt: 0,
  clientId: 'tab',
  event: {type: 'watcher-settled', consumer, watcher},
})

/** Drive the loop through a script of nextEvents outcomes, then stop it.
 *  Each entry is either a response or an error to throw; when the script
 *  is exhausted the loop sees isStopping() === true. */
const runLoop = async (
  script: Array<EventsNextResponse | Error>,
  overrides: {nowStep?: number, config?: typeof config} = {},
) => {
  const responses = [...script]
  let clock = 0
  const runCommands: Array<Record<string, unknown>> = []
  const naps: number[] = []
  const requestTick = vi.fn()
  const log = vi.fn()

  await startPushLoop({
    client: {
      runCommand: vi.fn(async command => {
        runCommands.push(command as unknown as Record<string, unknown>)
        return {}
      }),
      nextEvents: vi.fn(async () => {
        clock += overrides.nowStep ?? 0
        const next = responses.shift()
        if (next === undefined) throw new Error('script exhausted')
        if (next instanceof Error) throw next
        return next
      }),
    },
    config: overrides.config ?? config,
    graph,
    requestTick,
    log,
    isStopping: () => responses.length === 0,
    nap: async ms => { naps.push(ms) },
    now: () => clock,
  })

  return {runCommands, naps, requestTick, log}
}

describe('buildRegistrationWatchers', () => {
  it('maps config watchers to tab-side registrations', async () => {
    const watchers = await buildRegistrationWatchers(config.watchers, graph)
    expect(watchers).toEqual([
      {kind: 'backlinks', name: 'claude-mentions', targetId: 'page:claude', settleMs: 5_000},
      {kind: 'sql', name: 'inbox', sql: 'SELECT id FROM blocks', params: [], tables: ['blocks', 'block_references'], settleMs: 1_000},
    ])
  })

  it('uses query settleMs for row tasks while plain queries keep burst coalescing', async () => {
    const watchers = await buildRegistrationWatchers(parseConfig({
      workspaceId: 'ws-test',
      watchers: [
        {kind: 'query', name: 'plain', sql: 'SELECT id FROM blocks'},
        {kind: 'query', name: 'rows', sql: 'SELECT id FROM blocks', rowTasks: true, settleMs: 7_000},
      ],
    }).watchers, graph)
    expect(watchers.map(watcher => watcher.settleMs)).toEqual([1_000, 7_000])
  })

  it('clears the daemon consumer with an empty registration', async () => {
    const client = {runCommand: vi.fn(async () => ({}))}

    await clearPushRegistration(client, undefined)

    expect(client.runCommand).toHaveBeenCalledWith({
      type: 'watch-events',
      consumer: PUSH_CONSUMER,
      watchers: [],
      ttlMs: REGISTRATION_TTL_MS,
    }, {timeoutMs: CLEAR_REGISTRATION_TIMEOUT_MS})
  })
})

describe('startPushLoop', () => {
  it('registers a named instance as its own consumer and ticks only on its events', async () => {
    const hostConfig = parseConfig({
      workspaceId: 'ws-test',
      instance: 'host',
      watchers: [{kind: 'backlinks', name: 'host-mentions', target: 'Assistant (host)'}],
    })
    const {runCommands, requestTick} = await runLoop([
      {events: [settled(PUSH_CONSUMER, 'claude-mentions', 1)], nextSeq: 1},
      {events: [settled('agent-dispatch-host', 'host-mentions', 2)], nextSeq: 2},
    ], {config: hostConfig})

    expect(runCommands[0]).toMatchObject({type: 'watch-events', consumer: 'agent-dispatch-host'})
    expect(requestTick).toHaveBeenCalledTimes(1)
  })

  it('registers once, then ticks on events for its consumer', async () => {
    const {runCommands, requestTick} = await runLoop([
      {events: [], nextSeq: 0},
      {events: [settled(PUSH_CONSUMER, 'claude-mentions', 1)], nextSeq: 1},
    ])

    expect(runCommands).toHaveLength(1)
    expect(runCommands[0]).toMatchObject({type: 'watch-events', consumer: PUSH_CONSUMER, ttlMs: REGISTRATION_TTL_MS})
    expect(requestTick).toHaveBeenCalledTimes(1)
  })

  it('ignores events for other consumers', async () => {
    const {requestTick} = await runLoop([
      {events: [], nextSeq: 0},
      {events: [settled('someone-else', 'their-watcher', 1)], nextSeq: 1},
    ])
    expect(requestTick).not.toHaveBeenCalled()
  })

  it('a reset cursor re-registers and sweeps once', async () => {
    const {runCommands, requestTick} = await runLoop([
      {events: [], nextSeq: 0},
      {events: [], nextSeq: 0, reset: true},
      {events: [], nextSeq: 0},
    ])
    expect(requestTick).toHaveBeenCalledTimes(1)
    expect(runCommands).toHaveLength(2) // initial + post-reset
  })

  it('re-registers and sweeps at once when a tab connects, since a new tab starts with no watchers', async () => {
    const {runCommands, requestTick, log} = await runLoop([
      {events: [], nextSeq: 0},
      {events: [{seq: 1, receivedAt: 0, clientId: 'reloaded-tab', event: {type: TAB_CONNECTED_EVENT_TYPE}}], nextSeq: 1},
      {events: [], nextSeq: 1},
    ])
    expect(runCommands.filter(command => command.type === 'watch-events')).toHaveLength(2) // initial + after the tab connected
    expect(requestTick).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith(expect.stringContaining('a tab connected'))
  })

  it('refreshes the registration once the refresh interval elapses', async () => {
    const {runCommands} = await runLoop(
      [
        {events: [], nextSeq: 0},
        {events: [], nextSeq: 0},
        {events: [], nextSeq: 0},
      ],
      // Each poll advances the clock past the refresh threshold.
      {nowStep: REGISTRATION_REFRESH_MS + 1},
    )
    expect(runCommands.length).toBeGreaterThanOrEqual(2)
  })

  it('errors back off and re-register, without killing the loop', async () => {
    const {runCommands, naps, requestTick} = await runLoop([
      {events: [], nextSeq: 0},
      new Error('bridge poll failed: 503'),
      {events: [settled(PUSH_CONSUMER, 'inbox', 1)], nextSeq: 1},
    ])
    expect(naps).toEqual([15_000])
    expect(runCommands).toHaveLength(2) // re-registered after the error
    expect(requestTick).toHaveBeenCalledTimes(1)
  })

  it('an unsupported tab backs off long instead of hot-looping', async () => {
    const {naps} = await runLoop([
      {events: [], nextSeq: 0},
      new Error('Unknown agent runtime command: watch-events'),
      {events: [], nextSeq: 0},
    ])
    expect(naps).toEqual([5 * 60_000])
  })

  it('a read-only token scope rejection also backs off long — retrying cannot fix it', async () => {
    const {naps} = await runLoop([
      new Error('Token scope read-only does not permit command watch-events'),
      {events: [], nextSeq: 0},
    ])
    expect(naps).toEqual([5 * 60_000])
  })
})

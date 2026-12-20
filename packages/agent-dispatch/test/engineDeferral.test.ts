/** A run that could not start (expired login, no credits, network) defers
 *  its task instead of failing it. */
import {describe, expect, it, vi} from 'vitest'
import {parseConfig, PROPS} from '../src/config'
import type {AgentRunResult, RunEvent} from '../src/runner'
import type {ChannelEvent} from '../src/engine'
import {RETRY_BACKOFF_MS, withRunFailure} from '../src/runFailure'
import {MAX_ATTEMPTS} from '../src/watchers'
import {engineWith, fakeGraph, memoryState, mentionConfig, NOW, okRun} from './engineHarness'

/** Verbatim from a claude CLI whose subscription login aged out. */
const LOGIN_EXPIRED = 'Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again, or use `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN for unattended jobs'
const loginExpired = (): AgentRunResult =>
  okRun({ok: false, exitCode: 1, resultText: '', failureText: LOGIN_EXPIRED, sessionId: 'sess-x'})

const tick = async (engine: ReturnType<typeof engineWith>) => {
  await engine.tick()
  await engine.drain()
}

describe('a row task whose executor cannot log in', () => {
  const rowConfig = () => parseConfig({
    workspaceId: 'ws-test',
    maxConcurrent: 1,
    watchers: [{kind: 'query', name: 'postprocess', sql: 'SELECT id FROM blocks', rowTasks: true, settleMs: 0, reply: false}],
  })

  it('defers each row instead of spending its attempts, and runs them once the login is renewed', async () => {
    const ids = ['n1', 'n2', 'n3']
    const {graph, blocks} = fakeGraph({blocks: Object.fromEntries(ids.map(id => [id, {content: `note ${id}`}]))})
    // The watcher selects rows with no agent:status, so a claimed row leaves
    // the SQL result: only the row-task snapshot keeps it in view.
    const shown = {rows: false}
    graph.sqlAll = vi.fn(async () => shown.rows
      ? ids.filter(id => !blocks.get(id)!.properties?.[PROPS.status]).map(id => ({id}))
      : [])
    const clock = {now: NOW}
    const state = memoryState()
    const login = {valid: false}
    const runTask = vi.fn(async () => login.valid ? okRun() : loginExpired())
    const engine = engineWith({graph, state, runTask, now: () => clock.now, config: rowConfig()})

    await tick(engine) // baseline
    shown.rows = true
    await tick(engine)
    await tick(engine)

    // One doomed spawn; the lane cooldown holds the rest back.
    expect(runTask).toHaveBeenCalledOnce()
    expect(blocks.get('n1')!.properties).toMatchObject({
      [PROPS.status]: 'queued', [PROPS.attempts]: 0, [PROPS.retryAfter]: NOW + RETRY_BACKOFF_MS[0],
      [PROPS.error]: expect.stringContaining('executor is not authenticated'),
    })
    expect(state.launches).toEqual([])

    // The outage outlasts MAX_ATTEMPTS worth of probes without parking anything.
    for (const backoff of RETRY_BACKOFF_MS) {
      clock.now += backoff
      await tick(engine)
    }
    expect(ids.map(id => blocks.get(id)!.properties?.[PROPS.status])).not.toContain('error')
    expect(runTask).toHaveBeenCalledTimes(1 + RETRY_BACKOFF_MS.length)
    expect(state.launches).toEqual([])

    login.valid = true
    clock.now += RETRY_BACKOFF_MS.at(-1)!
    for (let i = 0; i < ids.length; i += 1) await tick(engine)

    for (const id of ids) {
      expect(blocks.get(id)!.properties).toMatchObject({
        [PROPS.status]: 'done', [PROPS.attempts]: 1, [PROPS.retryAfter]: 0, [PROPS.error]: '',
      })
    }
    expect(state.launches).toHaveLength(ids.length)
  })

  it('keeps a deferred row its own even when it predates the row-task baseline', async () => {
    // Reachable once the state file is re-baselined while a row waits out
    // an outage; an unclaimed row that old would never run.
    const {graph, blocks} = fakeGraph({blocks: {old: {content: 'note', createdAt: NOW - 60_000, properties: {
      [PROPS.status]: 'queued', [PROPS.watcher]: 'postprocess', [PROPS.attempts]: 0, [PROPS.retryAfter]: NOW - 1,
    }}}})
    const state = memoryState()
    await state.setRowTasks(JSON.stringify(['ws-test', 'postprocess']), {baselineMs: NOW, baselineIds: [], pending: [{id: 'old'}]})
    const engine = engineWith({graph, state, config: rowConfig()})

    await tick(engine)

    expect(blocks.get('old')!.properties).toMatchObject({[PROPS.status]: 'done', [PROPS.attempts]: 1})
  })
})

describe('a mention whose executor cannot run', () => {
  it('goes back to queued with its attempt and spend slot handed back, and drops its placeholder reply', async () => {
    const {graph, blocks, reconciles} = fakeGraph({backlinks: [{id: 'b-1'}], blocks: {'b-1': {content: '[[claude]] hi'}}})
    const state = memoryState()
    const engine = engineWith({
      graph, state, runTask: vi.fn(async () => loginExpired()),
      config: mentionConfig({watchers: [{kind: 'backlinks', name: 'mentions', target: 'claude', settleMs: 0, streamReply: true}]}),
    })

    await tick(engine)

    expect(blocks.get('b-1')!.properties).toMatchObject({
      [PROPS.status]: 'queued', [PROPS.attempts]: 0, [PROPS.retryAfter]: NOW + RETRY_BACKOFF_MS[0],
    })
    expect(state.launches).toEqual([])
    const [placeholder, ...rest] = reconciles
    expect(placeholder.markdown).toMatch(/is working/)
    expect(rest).toEqual([expect.objectContaining({replyKey: placeholder.replyKey, markdown: '', final: true})])
  })

  it('fails as usual when the model answered before the transport died, but still cools the lane', async () => {
    const {graph, blocks} = fakeGraph({backlinks: [{id: 'b-1'}, {id: 'b-2'}], blocks: {'b-1': {content: '[[claude]] one'}, 'b-2': {content: '[[claude]] two'}}})
    const runTask = vi.fn(async (options: {onEvent?: (event: RunEvent) => void}) => {
      options.onEvent?.({kind: 'model-output'})
      return okRun({ok: false, exitCode: 1, resultText: '', stderr: 'socket hang up'})
    })
    const engine = engineWith({graph, runTask, config: mentionConfig({maxConcurrent: 1})})

    await tick(engine)
    await tick(engine)

    expect(blocks.get('b-1')!.properties).toMatchObject({[PROPS.status]: 'error', [PROPS.attempts]: 1})
    expect(runTask).toHaveBeenCalledOnce()
  })

  it('runs at once on Retry now, past both its own clock and the lane cooldown', async () => {
    const {graph, blocks} = fakeGraph({backlinks: [{id: 'b-1'}], blocks: {'b-1': {content: '[[claude]] hi'}}})
    const clock = {now: NOW}
    const runTask = vi.fn<(options: unknown) => Promise<AgentRunResult>>(async () => loginExpired())
    const engine = engineWith({graph, runTask, now: () => clock.now})
    await tick(engine)

    clock.now += 1_000
    await tick(engine)
    expect(runTask).toHaveBeenCalledOnce()

    runTask.mockImplementation(async () => okRun())
    blocks.get('b-1')!.properties![PROPS.retryAt] = clock.now
    await tick(engine)

    expect(runTask).toHaveBeenCalledTimes(2)
    expect(blocks.get('b-1')!.properties).toMatchObject({[PROPS.status]: 'done', [PROPS.retryAt]: 0, [PROPS.retryAfter]: 0})
  })

  it.each(['spawn', 'channel'] as const)('stops retrying on Stop (%s delivery)', async delivery => {
    const {graph, blocks} = fakeGraph({backlinks: [{id: 'b-1'}], blocks: {'b-1': {content: '[[claude]] hi'}}})
    const failing = vi.fn(async () => { throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8790'), {dispatched: 'no'}) })
    const engine = engineWith({
      graph, runTask: vi.fn(async () => loginExpired()), deliverToChannel: failing,
      config: mentionConfig({watchers: [{kind: 'backlinks', name: 'mentions', target: 'claude', settleMs: 0, delivery}]}),
    })
    await tick(engine)
    expect(blocks.get('b-1')!.properties?.[PROPS.status]).toBe('queued')

    blocks.get('b-1')!.properties![PROPS.cancel] = NOW
    await tick(engine)

    expect(blocks.get('b-1')!.properties).toMatchObject({
      [PROPS.status]: 'error', [PROPS.error]: 'cancelled', [PROPS.cancel]: '', [PROPS.retryAfter]: 0,
    })
  })
})

const OUT_OF_CREDITS = 'Claude AI usage limit reached|1800003600'
const outOfCredits = (overrides: Partial<AgentRunResult> = {}): AgentRunResult => okRun({
  ok: false, resultText: '', sessionId: null, exitCode: 1, stderr: OUT_OF_CREDITS, failureText: OUT_OF_CREDITS, ...overrides,
})
/** A run that reached the model, then lost its transport. */
const connectionReset = (overrides: Partial<AgentRunResult> = {}): AgentRunResult => okRun({
  ok: false, resultText: '', sessionId: null, exitCode: 1, stderr: 'ECONNRESET', failureText: 'ECONNRESET', ...overrides,
})

const clock = (startMs = NOW) => {
  let nowMs = startMs
  return {now: () => nowMs, advance: (ms: number) => { nowMs += ms }}
}
const PAST_ANY_BACKOFF = 10 * 60_000

/** Mentions of `[[claude]]` on blocks with these ids. */
const mentionsOf = (...ids: string[]) => ({
  backlinks: ids.map(id => ({id})),
  blocks: Object.fromEntries(ids.map(id => [id, {content: `[[claude]] task ${id}`}])),
})
const channelConfig = (overrides: object = {}) => mentionConfig({
  watchers: [{kind: 'backlinks', name: 'ambient', target: 'claude', settleMs: 0, delivery: 'channel'}],
  ...overrides,
})
const inboxConfig = (overrides: object = {}) => parseConfig({
  workspaceId: 'ws-test',
  watchers: [{kind: 'query', name: 'inbox', sql: 'SELECT id FROM blocks', ...overrides}],
})
/** A query watcher's graph answering these ids, and a state whose cursor already holds `cursor`. */
const inboxGraph = (ids: string[]) => {
  const seeded = fakeGraph()
  seeded.graph.sqlAll = vi.fn(async () => ids.map(id => ({id})))
  return seeded.graph
}
const inboxState = (cursor: string[]) => {
  const state = memoryState()
  state.cursors.set('inbox', cursor)
  return state
}
const eventIds = (deliver: {mock: {calls: unknown[][]}}) =>
  deliver.mock.calls.map(call => (call[0] as ChannelEvent).meta.event_id)
/** A channel double whose calls keep their event typed. */
const channelSpy = (impl: () => Promise<void> = async () => {}) =>
  vi.fn<(event: ChannelEvent) => Promise<void>>(impl)
const listenerDown = () => new Error('connection refused')
/** A channel failure the transport itself vouches for. */
const unreachable = (dispatched: 'no' | 'unknown') => Object.assign(
  withRunFailure('channel listener unavailable', {kind: 'network', retryable: true, label: 'network'}),
  {dispatched},
)

describe('channel delivery that cannot reach the listener', () => {
  it('defers the task instead of parking it', async () => {
    const {graph, blocks} = fakeGraph(mentionsOf('b-1'))
    const engine = engineWith({graph, config: channelConfig(), deliverToChannel: vi.fn(async () => { throw listenerDown() })})

    await tick(engine)

    expect(blocks.get('b-1')!.properties).toMatchObject({
      [PROPS.status]: 'queued', [PROPS.attempts]: 0, [PROPS.retryAfter]: NOW + RETRY_BACKOFF_MS[0],
    })
  })

  it('still parks a failure that is not an infrastructure one', async () => {
    const {graph, blocks} = fakeGraph(mentionsOf('b-1'))
    const engine = engineWith({
      graph, config: channelConfig(),
      deliverToChannel: vi.fn(async () => { throw new Error('channel listener rejected the event body') }),
    })

    await tick(engine)

    expect(blocks.get('b-1')!.properties?.[PROPS.status]).toBe('error')
  })

  it('believes the cause the thrower stated over what its message says', async () => {
    const {graph, blocks} = fakeGraph(mentionsOf('b-1'))
    const engine = engineWith({
      graph, config: channelConfig(),
      deliverToChannel: vi.fn(async () => {
        throw withRunFailure('… …', {kind: 'network', retryable: true, label: 'listener is down'})
      }),
    })

    await tick(engine)

    expect(blocks.get('b-1')!.properties?.[PROPS.status]).toBe('queued')
  })

  it('reopens the lane once a delivery lands again', async () => {
    const {graph, blocks} = fakeGraph(mentionsOf('b-1', 'b-2', 'b-3'))
    const time = clock()
    const down = {value: true}
    const engine = engineWith({
      graph, now: time.now, config: channelConfig({maxConcurrent: 1}),
      deliverToChannel: vi.fn(async () => { if (down.value) throw listenerDown() }),
    })

    await tick(engine)
    expect(blocks.get('b-1')!.properties?.[PROPS.status]).toBe('queued')

    down.value = false
    time.advance(PAST_ANY_BACKOFF)
    await tick(engine) // the probe lands
    await tick(engine) // no clock advance: b-2 moves only because the lane reopened

    expect(blocks.get('b-2')!.properties?.[PROPS.status]).toBe('running')
  })

  it('repeats the delivery id on the re-send, so the listener can drop a duplicate', async () => {
    const {graph} = fakeGraph(mentionsOf('b-1'))
    const time = clock()
    const down = {value: true}
    const deliverToChannel = channelSpy(async () => { if (down.value) throw listenerDown() })
    const engine = engineWith({graph, deliverToChannel, now: time.now, config: channelConfig()})

    await tick(engine)
    down.value = false
    time.advance(PAST_ANY_BACKOFF)
    await tick(engine)

    const ids = eventIds(deliverToChannel)
    expect(ids).toHaveLength(2)
    expect(ids[0]).toBeTruthy()
    expect(ids[1]).toBe(ids[0])
  })

  it('keeps the delivery id when Retry now expedites the deferral', async () => {
    const {graph, blocks} = fakeGraph(mentionsOf('b-1'))
    const time = clock()
    const down = {value: true}
    const deliverToChannel = channelSpy(async () => { if (down.value) throw listenerDown() })
    const engine = engineWith({graph, deliverToChannel, now: time.now, config: channelConfig()})
    await tick(engine)

    down.value = false
    time.advance(1_000)
    blocks.get('b-1')!.properties = {...blocks.get('b-1')!.properties, [PROPS.retryAt]: time.now()}
    await tick(engine)

    const ids = eventIds(deliverToChannel)
    expect(ids).toHaveLength(2)
    expect(ids[1]).toBe(ids[0])
  })

  it('gives a task re-asked with Ask Agent a fresh delivery id', async () => {
    const {graph, blocks} = fakeGraph(mentionsOf('b-1'))
    const time = clock()
    const deliverToChannel = channelSpy()
    const engine = engineWith({graph, deliverToChannel, now: time.now, config: channelConfig()})
    await tick(engine)

    time.advance(1_000)
    const target = blocks.get('b-1')!
    target.properties = {[PROPS.askedAt]: time.now()}
    target.editedAtMs = time.now()
    await tick(engine)

    const ids = eventIds(deliverToChannel)
    expect(ids).toHaveLength(2)
    expect(ids[1]).not.toBe(ids[0])
  })

  it('clears the deferral reason and clock when the task is re-claimed', async () => {
    const {graph, blocks} = fakeGraph({
      ...mentionsOf('b-1'),
      blocks: {'b-1': {content: '[[claude]] ambient task', properties: {
        [PROPS.status]: 'queued', [PROPS.retryAfter]: NOW - 1_000, [PROPS.watcher]: 'ambient',
        [PROPS.error]: 'out of credits — waiting to retry',
      }}},
    })
    const engine = engineWith({graph, config: channelConfig()})

    await tick(engine)

    expect(blocks.get('b-1')!.properties).toMatchObject({[PROPS.status]: 'running', [PROPS.error]: '', [PROPS.retryAfter]: 0})
  })

  it('does not resurrect a task the ambient session finished while the acknowledgement was lost', async () => {
    const {graph, blocks} = fakeGraph(mentionsOf('b-1'))
    const engine = engineWith({
      graph, config: channelConfig(),
      deliverToChannel: vi.fn(async () => {
        await graph.setTaskProps('b-1', {status: 'done', nowMs: NOW})
        throw listenerDown()
      }),
    })

    await tick(engine)

    expect(blocks.get('b-1')!.properties?.[PROPS.status]).toBe('done')
  })

  it('reopens the lane when a lost acknowledgement turns out to have delivered', async () => {
    const {graph, blocks} = fakeGraph(mentionsOf('b-1', 'b-2'))
    const time = clock()
    let deliveries = 0
    const engine = engineWith({
      graph, now: time.now, config: channelConfig({maxConcurrent: 1}),
      deliverToChannel: vi.fn(async () => {
        deliveries += 1
        if (deliveries === 1) throw listenerDown() // a real outage arms the lane
        if (deliveries === 2) { // the probe got through and the session finished; only the ack is lost
          await graph.setTaskProps('b-1', {status: 'done', nowMs: time.now()})
          throw listenerDown()
        }
      }),
    })

    await tick(engine)
    time.advance(PAST_ANY_BACKOFF)
    await tick(engine)
    expect(blocks.get('b-1')!.properties?.[PROPS.status]).toBe('done')

    await tick(engine) // no clock advance: b-2 moves only if that completion reopened the lane
    expect(blocks.get('b-2')!.properties?.[PROPS.status]).toBe('running')
  })

  it('keeps the spend slot when the transport cannot say the work did not start', async () => {
    const {graph} = fakeGraph(mentionsOf('b-1'))
    const state = memoryState()
    const engine = engineWith({graph, state, config: channelConfig(), deliverToChannel: vi.fn(async () => { throw unreachable('unknown') })})

    await tick(engine)

    expect(state.launches).toHaveLength(1)
  })

  it('gives the spend slot back when the connection never opened', async () => {
    const {graph} = fakeGraph(mentionsOf('b-1'))
    const state = memoryState()
    const engine = engineWith({graph, state, config: channelConfig(), deliverToChannel: vi.fn(async () => { throw unreachable('no') })})

    await tick(engine)

    expect(state.launches).toEqual([])
  })
})

describe('query watcher with channel delivery that cannot reach the listener', () => {
  const channelInbox = () => inboxConfig({delivery: 'channel'})

  it('holds its rows for the cooldown instead of re-POSTing every tick, then retries', async () => {
    const state = inboxState([])
    const time = clock()
    const deliverToChannel = channelSpy(async () => { throw listenerDown() })
    const engine = engineWith({graph: inboxGraph(['a']), state, deliverToChannel, now: time.now, config: channelInbox()})

    for (let round = 0; round < 4; round += 1) await tick(engine)
    expect(deliverToChannel).toHaveBeenCalledOnce()
    expect(state.cursors.get('inbox')).toEqual([])

    time.advance(PAST_ANY_BACKOFF)
    await tick(engine)
    expect(deliverToChannel).toHaveBeenCalledTimes(2)
  })

  it('backs off a delivery that fails permanently too', async () => {
    const state = inboxState([])
    const deliverToChannel = vi.fn(async () => {
      throw withRunFailure('channel listener replied 404', {kind: 'task', retryable: false, label: 'run failed'})
    })
    const engine = engineWith({graph: inboxGraph(['a']), state, deliverToChannel, config: channelInbox()})

    for (let round = 0; round < 4; round += 1) await tick(engine)

    expect(deliverToChannel).toHaveBeenCalledOnce()
    expect(state.cursors.get('inbox')).toEqual([])
  })

  it('charges a delivery the sender cannot vouch for, and not one it can', async () => {
    const run = async (dispatched: 'no' | 'unknown') => {
      const state = inboxState([])
      const engine = engineWith({
        graph: inboxGraph(['a']), state, config: channelInbox(),
        deliverToChannel: vi.fn(async () => { throw unreachable(dispatched) }),
      })
      await tick(engine)
      expect(state.cursors.get('inbox')).toEqual([]) // rows still held
      return state.launches.length
    }

    expect({unknown: await run('unknown'), no: await run('no')}).toEqual({unknown: 1, no: 0})
  })

  it('gives the same rows the same delivery id whatever order the query returns them in', async () => {
    const graph = inboxGraph([])
    const orders = [['a', 'b'], ['b', 'a']]
    let call = 0
    graph.sqlAll = vi.fn(async () => orders[Math.min(call++, 1)].map(id => ({id})))
    const time = clock()
    const deliverToChannel = channelSpy(async () => { throw listenerDown() })
    const engine = engineWith({graph, state: inboxState([]), deliverToChannel, now: time.now, config: channelInbox()})

    await tick(engine)
    time.advance(PAST_ANY_BACKOFF)
    await tick(engine)

    const ids = eventIds(deliverToChannel)
    expect(ids).toHaveLength(2)
    expect(ids[0]).toBeTruthy()
    expect(ids[1]).toBe(ids[0])
  })

  it('does not let ids containing the id delimiter collide into one delivery', async () => {
    const graph = inboxGraph([])
    const batches = [['a,b'], ['a,b', 'a', 'b']]
    let call = 0
    graph.sqlAll = vi.fn(async () => batches[Math.min(call++, 1)].map(id => ({id})))
    const deliverToChannel = channelSpy()
    const engine = engineWith({graph, state: inboxState([]), deliverToChannel, config: channelInbox()})

    await tick(engine)
    await tick(engine)

    const ids = eventIds(deliverToChannel)
    expect(ids).toHaveLength(2)
    expect(ids[1]).not.toBe(ids[0])
  })

  it('gives a recurrence of the same rows a fresh delivery id', async () => {
    const state = inboxState([])
    const deliverToChannel = channelSpy()
    const engine = engineWith({graph: inboxGraph(['a']), state, deliverToChannel, config: channelInbox()})

    await tick(engine)
    state.cursors.set('inbox', []) // the cursor forgot the row, as MAX_CURSOR_IDS eviction would
    await tick(engine)

    const ids = eventIds(deliverToChannel)
    expect(ids).toHaveLength(2)
    expect(ids[1]).not.toBe(ids[0])
  })

  it("reopens the lane when the probe delivery lands", async () => {
    const graph = inboxGraph([])
    const rows = [['a'], ['a'], ['a', 'b']]
    let call = 0
    graph.sqlAll = vi.fn(async () => rows[Math.min(call++, rows.length - 1)].map(id => ({id})))
    const time = clock()
    let deliveries = 0
    const deliverToChannel = vi.fn(async () => {
      deliveries += 1
      if (deliveries === 1) throw listenerDown()
    })
    const engine = engineWith({graph, state: inboxState([]), deliverToChannel, now: time.now, config: channelInbox()})

    await tick(engine)
    time.advance(RETRY_BACKOFF_MS[0] + 1)
    await tick(engine) // the probe
    await tick(engine) // no clock advance: row 'b' goes out only because the probe reopened the lane

    expect(deliveries).toBe(3)
  })
})

describe('a mention run that could not start', () => {
  it('does not chew the rest of the queue into the same state', async () => {
    const {graph, blocks} = fakeGraph(mentionsOf('b-1', 'b-2', 'b-3'))
    const time = clock()
    const runTask = vi.fn(async () => outOfCredits())
    const engine = engineWith({graph, runTask, now: time.now, config: mentionConfig({maxConcurrent: 1})})

    await tick(engine)
    await tick(engine)
    await tick(engine)
    expect(runTask).toHaveBeenCalledOnce()
    expect(blocks.get('b-2')!.properties).toEqual({})
    expect(blocks.get('b-3')!.properties).toEqual({})

    time.advance(RETRY_BACKOFF_MS[0])
    await tick(engine)
    expect(runTask).toHaveBeenCalledTimes(2) // one probe, not the backlog
  })

  it('never spends its attempts while the outage lasts', async () => {
    const {graph, blocks} = fakeGraph(mentionsOf('b-1'))
    const time = clock()
    const runTask = vi.fn(async () => outOfCredits())
    const engine = engineWith({graph, runTask, now: time.now})

    for (let round = 0; round < MAX_ATTEMPTS + 3; round += 1) {
      await tick(engine)
      time.advance(PAST_ANY_BACKOFF)
      expect(blocks.get('b-1')!.properties).toMatchObject({[PROPS.status]: 'queued', [PROPS.attempts]: 0})
    }
    expect(runTask.mock.calls.length).toBeGreaterThan(MAX_ATTEMPTS)
  })

  it('runs normally once the outage lifts, leaving no trace of the deferral', async () => {
    const {graph, blocks, reconciles} = fakeGraph(mentionsOf('b-1'))
    const time = clock()
    const credits = {value: false}
    const engine = engineWith({graph, now: time.now, runTask: vi.fn(async () => credits.value ? okRun() : outOfCredits())})

    await tick(engine)
    expect(blocks.get('b-1')!.properties?.[PROPS.error]).toContain('out of credits')

    credits.value = true
    time.advance(RETRY_BACKOFF_MS[0])
    await tick(engine)

    expect(blocks.get('b-1')!.properties).toMatchObject({
      [PROPS.status]: 'done', [PROPS.attempts]: 1, [PROPS.retryAfter]: 0, [PROPS.error]: '',
    })
    expect(reconciles.at(-1)).toMatchObject({markdown: 'Reply text', final: true})
  })

  it('backs off further while the outage persists, and starts over once a run gets through', async () => {
    const {graph, blocks} = fakeGraph(mentionsOf('b-1', 'b-2'))
    const time = clock()
    const succeed = {value: false}
    const engine = engineWith({
      graph, now: time.now, config: mentionConfig({maxConcurrent: 1}),
      runTask: vi.fn(async () => succeed.value ? okRun() : outOfCredits()),
    })

    await tick(engine)
    expect(blocks.get('b-1')!.properties?.[PROPS.retryAfter]).toBe(NOW + RETRY_BACKOFF_MS[0])

    time.advance(RETRY_BACKOFF_MS[0])
    await tick(engine)
    expect(blocks.get('b-1')!.properties?.[PROPS.retryAfter]).toBe(time.now() + RETRY_BACKOFF_MS[1])

    succeed.value = true
    time.advance(RETRY_BACKOFF_MS[1])
    await tick(engine)
    expect(blocks.get('b-1')!.properties?.[PROPS.status]).toBe('done')

    succeed.value = false
    await tick(engine)
    expect(blocks.get('b-2')!.properties?.[PROPS.retryAfter]).toBe(time.now() + RETRY_BACKOFF_MS[0])
  })

  it('lets exactly one probe through a lapsed cooldown, at maxConcurrent > 1', async () => {
    const {graph} = fakeGraph(mentionsOf('b-1', 'b-2', 'b-3'))
    const time = clock()
    const runTask = vi.fn(async () => outOfCredits())
    const engine = engineWith({graph, runTask, now: time.now, config: mentionConfig({maxConcurrent: 2})})

    await tick(engine) // no outage known yet: full concurrency
    expect(runTask).toHaveBeenCalledTimes(2)

    time.advance(PAST_ANY_BACKOFF)
    await tick(engine)
    expect(runTask).toHaveBeenCalledTimes(3)
  })

  it('cools only the failing executor', async () => {
    const {graph, blocks} = fakeGraph({
      blocks: {'b-1': {content: '[[claude]] one'}, 'b-2': {content: '[[claude]] two'}, 'c-1': {content: '[[codex]] one'}},
    })
    const byTarget: Record<string, string[]> = {claude: ['b-1', 'b-2'], codex: ['c-1']}
    graph.resolvePageId = async target => `page:${target}`
    graph.backlinkSources = async pageId => byTarget[pageId.replace('page:', '')].map(id => ({
      id, content: '', types: [], deepLink: `link:${id}`, sourceFields: [''],
    }))
    const runTask = vi.fn(async (options: {executor?: string}) => options.executor === 'codex' ? okRun() : outOfCredits())
    const engine = engineWith({
      graph, runTask,
      config: parseConfig({
        workspaceId: 'ws-test',
        maxConcurrent: 1,
        watchers: [
          {kind: 'backlinks', name: 'claude-mentions', target: 'claude', settleMs: 0},
          {kind: 'backlinks', name: 'codex-mentions', target: 'codex', settleMs: 0, runner: {executor: 'codex'}},
        ],
      }),
    })

    await tick(engine) // b-1 runs out of credits: the claude lane cools, codex is not yet scanned
    expect(blocks.get('b-1')!.properties?.[PROPS.status]).toBe('queued')
    expect(blocks.get('c-1')!.properties).toEqual({})

    await tick(engine) // the codex run succeeds, which says nothing about claude credits
    await tick(engine)

    expect(blocks.get('c-1')!.properties?.[PROPS.status]).toBe('done')
    expect(blocks.get('b-2')!.properties).toEqual({})
  })

  it('does not let an older run reopen a lane a newer failure just closed', async () => {
    const {graph, blocks} = fakeGraph({
      ...mentionsOf('b-1', 'b-2', 'b-3'),
      blocks: {'b-1': {content: '[[claude]] slow ok'}, 'b-2': {content: '[[claude]] fast failure'}, 'b-3': {content: '[[claude]] third'}},
    })
    let finishSlow = () => {}
    const slowDone = new Promise<void>(resolve => { finishSlow = resolve })
    const runTask = vi.fn(async (options: {prompt: string}) => {
      if (!options.prompt.includes('slow ok')) return outOfCredits()
      await slowDone // finishes only after the other run failed and armed the lane
      return okRun()
    })
    const engine = engineWith({graph, runTask, config: mentionConfig({maxConcurrent: 2})})

    await engine.tick()
    await vi.waitFor(() => expect(blocks.get('b-2')!.properties?.[PROPS.status]).toBe('queued'))
    finishSlow()
    await engine.drain()
    expect(blocks.get('b-1')!.properties?.[PROPS.status]).toBe('done')

    await tick(engine)
    expect(blocks.get('b-3')!.properties).toEqual({})
  })

  it('hands the probe window back when the reserved launch never runs', async () => {
    const {graph, blocks} = fakeGraph(mentionsOf('b-1', 'b-2'))
    const time = clock()
    const runTask = vi.fn(async () => outOfCredits())
    const engine = engineWith({graph, runTask, now: time.now, config: mentionConfig({maxConcurrent: 1})})
    await tick(engine)

    // b-1 is reserved as the probe and disappears before it can be claimed.
    time.advance(PAST_ANY_BACKOFF)
    const realGetBlock = graph.getBlock
    graph.getBlock = async id => id === 'b-1' ? null : realGetBlock(id)
    await tick(engine)
    expect(runTask).toHaveBeenCalledOnce()

    blocks.delete('b-1')
    await tick(engine) // inside the window the unused reservation would have covered

    expect(blocks.get('b-2')!.properties?.[PROPS.status]).toBeDefined()
  })

  it('keeps the window a failed probe armed, instead of handing back the expired one', async () => {
    const {graph, blocks} = fakeGraph(mentionsOf('b-1', 'b-2'))
    const time = clock()
    const runTask = vi.fn(async () => outOfCredits())
    const engine = engineWith({graph, runTask, now: time.now, config: mentionConfig({maxConcurrent: 1})})
    await tick(engine)

    time.advance(RETRY_BACKOFF_MS[0] + 1)
    await tick(engine) // b-1 goes out again as the probe, and fails
    expect(runTask).toHaveBeenCalledTimes(2)

    await tick(engine)

    expect(runTask).toHaveBeenCalledTimes(2)
    expect(blocks.get('b-2')!.properties).toEqual({})
  })

  it('lets a Retry through the cooldown, but only one of a batch', async () => {
    const {graph, blocks} = fakeGraph(mentionsOf('b-1', 'b-2', 'b-3'))
    const time = clock()
    const runTask = vi.fn(async () => outOfCredits())
    const engine = engineWith({graph, runTask, now: time.now, config: mentionConfig({maxConcurrent: 2})})
    await tick(engine)
    expect(runTask).toHaveBeenCalledTimes(2)

    time.advance(1_000) // still inside the cooldown
    for (const id of ['b-1', 'b-2', 'b-3']) {
      blocks.get(id)!.properties = {...blocks.get(id)!.properties, [PROPS.retryAt]: time.now()}
    }
    await tick(engine)

    expect(runTask).toHaveBeenCalledTimes(3)
  })

  it('lets only one Retry through even when the stamps come from a clock ahead of the daemon', async () => {
    const {graph, blocks} = fakeGraph(mentionsOf('b-1', 'b-2', 'b-3'))
    const time = clock()
    const runTask = vi.fn(async () => outOfCredits())
    const engine = engineWith({graph, runTask, now: time.now, config: mentionConfig({maxConcurrent: 3})})
    await tick(engine)
    expect(runTask).toHaveBeenCalledTimes(3)

    time.advance(1_000)
    for (const id of ['b-1', 'b-2', 'b-3']) {
      blocks.get(id)!.properties = {...blocks.get(id)!.properties, [PROPS.retryAt]: time.now() + 60 * 60_000}
    }
    await engine.tick()

    // Launches are decided in the scan itself, before any run can re-arm the lane.
    expect([...engine.running.keys()].filter(key => key.startsWith('block:'))).toHaveLength(1)
    await engine.drain()
  })

  it('finds a Retry that sorts after a source the cooldown blocks', async () => {
    const {graph, blocks} = fakeGraph(mentionsOf('b-blocker', 'b-retried'))
    const time = clock()
    const engine = engineWith({graph, now: time.now, runTask: vi.fn(async () => outOfCredits()), config: mentionConfig({maxConcurrent: 1})})
    await tick(engine) // b-blocker runs out of credits, arming the lane

    time.advance(1_000)
    const blocker = blocks.get('b-blocker')!
    blocker.properties = {} // a fresh mention keeps it pending, and scanned first
    blocker.editedAtMs = time.now()
    blocks.get('b-retried')!.properties = {[PROPS.retryAt]: time.now()}
    await tick(engine)

    expect(blocks.get('b-retried')!.properties?.[PROPS.status]).toBeDefined()
    expect(blocker.properties).toEqual({})
  })

  it('refunds the launch and cools the lane when pre-claim bridge traffic fails', async () => {
    const {graph} = fakeGraph(mentionsOf('b-1'))
    graph.ancestors = vi.fn(async () => { throw new Error('Target client is not currently connected.') })
    const state = memoryState()
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph, state, runTask, config: mentionConfig({runsPerHour: 2})})

    await tick(engine)
    await tick(engine)

    expect(runTask).not.toHaveBeenCalled()
    expect(state.launches).toEqual([])
    expect(graph.ancestors).toHaveBeenCalledOnce()
  })

  it('defers rather than parks when a pre-run bridge command times out', async () => {
    const {graph, blocks} = fakeGraph(mentionsOf('b-1'))
    graph.getSubtree = async () => {
      throw withRunFailure('Timed out waiting for runtime command get-subtree', {kind: 'network', retryable: true, label: 'network or upstream failure'})
    }
    const engine = engineWith({graph})

    await tick(engine)

    expect(blocks.get('b-1')!.properties?.[PROPS.status]).toBe('queued')
  })

  it('defers when the executor binary cannot be spawned at all', async () => {
    const {graph, blocks} = fakeGraph(mentionsOf('b-1'))
    const engine = engineWith({graph, runTask: vi.fn(async () => { throw new Error('spawn claude ENOENT') })})

    await tick(engine)

    expect(blocks.get('b-1')!.properties).toMatchObject({
      [PROPS.status]: 'queued', [PROPS.attempts]: 0, [PROPS.error]: expect.stringContaining('executor CLI could not be started'),
    })
  })

  it('leaves a deferral running for the stale sweep when its own state write fails', async () => {
    const {graph, blocks} = fakeGraph(mentionsOf('b-1'))
    const realSetTaskProps = graph.setTaskProps
    graph.setTaskProps = async (id, args) => {
      if (args.status === 'queued') throw new Error('bridge blipped')
      return realSetTaskProps(id, args)
    }
    const engine = engineWith({graph, runTask: vi.fn(async () => outOfCredits())})

    await tick(engine)

    expect(blocks.get('b-1')!.properties?.[PROPS.status]).toBe('running')
  })

  it('does not run a deferred task whose Stop landed after the scan snapshot', async () => {
    // A Stop that lands after the scan snapshot is seen by the pre-claim read.
    const {graph, blocks} = fakeGraph({
      ...mentionsOf('b-1'),
      blocks: {'b-1': {content: '[[claude]] deferred', properties: {[PROPS.status]: 'queued', [PROPS.retryAfter]: NOW - 1_000}}},
    })
    const realGetBlock = graph.getBlock
    graph.getBlock = async id => {
      const target = blocks.get(id)
      if (target?.properties?.[PROPS.status] === 'queued') target.properties = {...target.properties, [PROPS.cancel]: NOW}
      return realGetBlock(id)
    }
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph, runTask})

    await tick(engine)

    expect(runTask).not.toHaveBeenCalled()
  })

  it('does not park a deferred task off a stale snapshot when a Retry landed after it', async () => {
    const {graph, blocks} = fakeGraph({
      ...mentionsOf('b-1'),
      blocks: {'b-1': {content: '[[claude]] deferred', properties: {
        [PROPS.status]: 'queued', [PROPS.retryAfter]: NOW + 60_000, [PROPS.cancel]: NOW,
      }}},
    })
    const realGetBlock = graph.getBlock
    graph.getBlock = async id => {
      const target = blocks.get(id)
      if (target?.properties?.[PROPS.status] === 'queued') target.properties = {[PROPS.retryAt]: NOW}
      return realGetBlock(id)
    }
    const engine = engineWith({graph})

    await tick(engine)

    expect(blocks.get('b-1')!.properties?.[PROPS.error]).not.toBe('cancelled')
  })
})

describe('a mention run that reached the model before failing', () => {
  const streamed = (config: ReturnType<typeof mentionConfig>) => {
    const seeded = fakeGraph(mentionsOf('b-1'))
    const state = memoryState()
    const runTask = vi.fn(async (options: {onEvent?: (event: RunEvent) => void}) => {
      options.onEvent?.({kind: 'text', text: 'Here is most of the answer'})
      return connectionReset()
    })
    return {...seeded, state, engine: engineWith({graph: seeded.graph, state, runTask, config})}
  }
  const streamingConfig = () => mentionConfig({
    watchers: [{kind: 'backlinks', name: 'mentions', target: 'claude', settleMs: 0, streamReply: true}],
  })

  it('is parked rather than replayed, keeping the billed partial answer', async () => {
    const {blocks, reconciles, state, engine} = streamed(streamingConfig())

    await tick(engine)

    expect(blocks.get('b-1')!.properties).toMatchObject({[PROPS.status]: 'error', [PROPS.attempts]: 1})
    expect(state.launches).toHaveLength(1)
    expect(reconciles.at(-1)!.markdown).toContain('Here is most of the answer')
  })

  it('counts streamed text as work done even when the watcher does not publish it', async () => {
    const {blocks, state, engine} = streamed(mentionConfig())

    await tick(engine)

    expect(blocks.get('b-1')!.properties).toMatchObject({[PROPS.status]: 'error', [PROPS.attempts]: 1})
    expect(state.launches).toHaveLength(1)
  })

  it('counts a tool call as work done, with no assistant text', async () => {
    const {graph, blocks} = fakeGraph(mentionsOf('b-1'))
    const state = memoryState()
    const runTask = vi.fn(async (options: {onEvent?: (event: RunEvent) => void}) => {
      options.onEvent?.({kind: 'activity', label: 'Updating a block', stepId: 'step-1'})
      return outOfCredits()
    })
    const engine = engineWith({graph, state, runTask})

    await tick(engine)

    expect(blocks.get('b-1')!.properties).toMatchObject({[PROPS.status]: 'error', [PROPS.attempts]: 1})
    expect(state.launches).toHaveLength(1)
  })

  it('counts a returned answer as work done (the codex shape)', async () => {
    const {graph, blocks} = fakeGraph(mentionsOf('b-1'))
    const state = memoryState()
    const engine = engineWith({
      graph, state, runTask: vi.fn(async () => connectionReset({resultText: 'Here is most of the answer'})),
    })

    await tick(engine)

    expect(blocks.get('b-1')!.properties).toMatchObject({[PROPS.status]: 'error', [PROPS.attempts]: 1})
    expect(state.launches).toHaveLength(1)
  })

  it("shows the CLI's own error in the failure note when stderr is empty", async () => {
    const {graph, reconciles} = fakeGraph(mentionsOf('b-1'))
    const engine = engineWith({
      graph,
      runTask: vi.fn(async () => okRun({
        ok: false, resultText: '', sessionId: null, exitCode: 1, stderr: '',
        failureText: 'Claude Code process exited with code 1: model refused',
      })),
    })

    await tick(engine)

    expect(reconciles.at(-1)!.markdown).toContain('model refused')
  })

  it('still parks a throw that happens after the run: its answer was already billed', async () => {
    const {graph, blocks} = fakeGraph(mentionsOf('b-1'))
    graph.reconcileReplyTree = vi.fn(async () => { throw new Error('fetch failed: ECONNRESET') })
    const engine = engineWith({graph, runTask: vi.fn(async () => okRun())})

    await tick(engine)

    expect(blocks.get('b-1')!.properties?.[PROPS.status]).toBe('error')
  })

  it('parks a genuine task failure without arming a cooldown', async () => {
    const {graph, blocks} = fakeGraph(mentionsOf('b-1', 'b-2'))
    const runTask = vi.fn(async () => okRun({ok: false, exitCode: 1, stderr: 'the tool blew up'}))
    const engine = engineWith({graph, runTask, config: mentionConfig({maxConcurrent: 1})})

    await tick(engine)
    expect(blocks.get('b-1')!.properties?.[PROPS.status]).toBe('error')
    await tick(engine)

    expect(runTask).toHaveBeenCalledTimes(2)
  })
})

describe('a query watcher whose run could not start', () => {
  it('rolls the cursor back so the rows are not dropped, and runs them once the outage lifts', async () => {
    const state = inboxState([])
    const time = clock()
    const credits = {value: false}
    const runTask = vi.fn(async () => credits.value ? okRun() : outOfCredits())
    const engine = engineWith({graph: inboxGraph(['a']), state, runTask, now: time.now, config: inboxConfig()})

    await tick(engine)
    expect(state.cursors.get('inbox')).toEqual([])
    expect(state.launches).toEqual([])

    credits.value = true
    time.advance(RETRY_BACKOFF_MS[0])
    await tick(engine)

    expect(runTask).toHaveBeenCalledTimes(2)
    expect(state.cursors.get('inbox')).toEqual(['a'])
  })

  it('hands the probe back when its cursor write fails, so the lane is not held for nothing', async () => {
    const {graph} = fakeGraph(mentionsOf('b-1'))
    graph.sqlAll = vi.fn(async () => [{id: 'a'}])
    const state = inboxState([])
    const time = clock()
    const runTask = vi.fn(async () => outOfCredits())
    const engine = engineWith({graph, state, runTask, now: time.now, config: mentionConfig({maxConcurrent: 1, watchers: [
      {kind: 'query', name: 'inbox', sql: 'SELECT id FROM blocks'},
      {kind: 'backlinks', name: 'mentions', target: 'claude', settleMs: 0},
    ]})})
    await tick(engine) // the query run fails, arming the lane; the mention waits it out
    expect(runTask).toHaveBeenCalledOnce()

    time.advance(PAST_ANY_BACKOFF)
    state.setCursor = vi.fn(async () => { throw new Error('disk full') })
    runTask.mockImplementation(async () => okRun())
    await tick(engine)

    expect(runTask).toHaveBeenCalledTimes(2) // the mention took the probe the query could not use
  })

  it('rolls the cursor back when the runner rejects, not only when it returns a failure', async () => {
    const state = inboxState(['a'])
    const time = clock()
    const runTask = vi.fn(async () => { throw new Error('spawn claude ENOENT') })
    const engine = engineWith({graph: inboxGraph(['a', 'b']), state, runTask, now: time.now, config: inboxConfig()})

    await tick(engine)
    expect(state.cursors.get('inbox')).toEqual(['a'])
    expect(state.launches).toEqual([])

    time.advance(PAST_ANY_BACKOFF)
    await tick(engine)
    expect(runTask).toHaveBeenCalledTimes(2)
  })

  it('leaves the cursor advanced when the runner rejects for an unrecognised reason', async () => {
    const state = inboxState(['a'])
    const runTask = vi.fn(async () => { throw new Error('unparseable transcript') })
    const engine = engineWith({graph: inboxGraph(['a', 'b']), state, runTask, config: inboxConfig()})

    await tick(engine)

    expect(state.cursors.get('inbox')).toEqual(['a', 'b'])
  })

  it.each([
    ['a returned answer', () => connectionReset({resultText: 'Here is most of the answer'}), undefined],
    ['streamed text', () => connectionReset(), {kind: 'text', text: 'Here is most of the answer'}],
    ['a tool call', () => outOfCredits(), {kind: 'activity', label: 'Updating a block', stepId: 'step-1'}],
  ] as const)('leaves the cursor advanced and the slot spent when the run produced %s', async (_name, result, event) => {
    const state = inboxState(['a'])
    const runTask = vi.fn(async (options: {onEvent?: (event: RunEvent) => void}) => {
      if (event) options.onEvent?.(event as RunEvent)
      return result()
    })
    const engine = engineWith({graph: inboxGraph(['a', 'b']), state, runTask, config: inboxConfig()})

    await tick(engine)

    expect(state.cursors.get('inbox')).toEqual(['a', 'b'])
    expect(state.launches).toHaveLength(1)
  })

  it('still cools the lane when the run reached the model and then the transport died', async () => {
    const graph = inboxGraph(['a', 'b'])
    const state = inboxState(['a'])
    const runTask = vi.fn(async () => connectionReset({resultText: 'most of an answer'}))
    const engine = engineWith({graph, state, runTask, config: inboxConfig()})

    await tick(engine)
    expect(state.cursors.get('inbox')).toEqual(['a', 'b'])

    graph.sqlAll = vi.fn(async () => ['a', 'b', 'c'].map(id => ({id})))
    await tick(engine)

    expect(runTask).toHaveBeenCalledOnce()
  })
})

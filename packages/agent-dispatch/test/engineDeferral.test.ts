/** A run that could not start (expired login, no credits, network) defers
 *  its task instead of failing it. */
import {describe, expect, it, vi} from 'vitest'
import {parseConfig, PROPS} from '../src/config'
import type {AgentRunResult, RunEvent} from '../src/runner'
import type {ChannelEvent} from '../src/engine'
import {RETRY_BACKOFF_MS} from '../src/runFailure'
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
/** A channel double whose calls keep their event typed. */
const channelSpy = (impl: () => Promise<void> = async () => {}) =>
  vi.fn<(event: ChannelEvent) => Promise<void>>(impl)
const listenerDown = () => new Error('connection refused')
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
      throw new Error('Timed out waiting for runtime command get-subtree')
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

describe('the deferral itself', () => {
  it('pauses a lane once for one outage, however many runs it fails', async () => {
    const {graph, blocks} = fakeGraph(mentionsOf('b-1', 'b-2', 'b-3'))
    const engine = engineWith({graph, runTask: vi.fn(async () => outOfCredits()), config: mentionConfig({maxConcurrent: 3})})

    await tick(engine)

    expect(['b-1', 'b-2', 'b-3'].map(id => blocks.get(id)!.properties?.[PROPS.retryAfter]))
      .toEqual(Array(3).fill(NOW + RETRY_BACKOFF_MS[0]))
  })

  it('retries its own state write past a bridge blip', async () => {
    const {graph, blocks} = fakeGraph(mentionsOf('b-1'))
    const write = graph.setTaskProps
    let blips = 1
    graph.setTaskProps = async (id, args) => {
      if (args.status === 'queued' && blips-- > 0) throw new Error('Target client is not currently connected.')
      return write(id, args)
    }
    const engine = engineWith({graph, runTask: vi.fn(async () => outOfCredits())})

    await tick(engine)

    expect(blocks.get('b-1')!.properties).toMatchObject({[PROPS.status]: 'queued', [PROPS.attempts]: 0})
  })

  it('puts back the session the block had, not the one the failed run opened', async () => {
    const {graph, blocks} = fakeGraph(mentionsOf('fresh', 'follow-up'))
    blocks.get('follow-up')!.properties = {[PROPS.session]: 'thread-1'}
    const runTask = vi.fn(async (options: {onEvent?: (event: RunEvent) => void}) => {
      options.onEvent?.({kind: 'session', sessionId: 'never-answered'})
      return outOfCredits({sessionId: 'never-answered'})
    })
    const engine = engineWith({graph, runTask, config: mentionConfig({maxConcurrent: 2})})

    await tick(engine)

    expect(blocks.get('fresh')!.properties?.[PROPS.session]).toBe('')
    expect(blocks.get('follow-up')!.properties?.[PROPS.session]).toBe('thread-1')
  })

  it('stops gating a row once Ask hands it to the mention watcher', async () => {
    const {graph, blocks} = fakeGraph({blocks: {alpha: {content: 'note [[claude]]', properties: {
      [PROPS.status]: 'queued', [PROPS.watcher]: 'inbox', [PROPS.attempts]: 0, [PROPS.retryAfter]: NOW + 60_000, [PROPS.askedAt]: NOW,
    }}}})
    graph.sqlAll = vi.fn(async () => [])
    const state = memoryState()
    await state.setRowTasks(JSON.stringify(['ws-test', 'inbox']), {baselineMs: NOW, baselineIds: [], pending: [{id: 'alpha'}]})
    const engine = engineWith({graph, state, config: parseConfig({
      workspaceId: 'ws-test', watchers: [{kind: 'query', name: 'inbox', sql: 'SELECT id FROM blocks', rowTasks: true, settleMs: 0}],
    })})

    await tick(engine)

    expect(blocks.get('alpha')!.properties).toMatchObject({[PROPS.watcher]: '', [PROPS.retryAfter]: 0})
  })

  it('defers a run that resumed a thread session once, then parks it', async () => {
    // The CLI records each attempt's prompt in the resumed session.
    const {graph, blocks} = fakeGraph(mentionsOf('follow-up'))
    blocks.get('follow-up')!.properties = {[PROPS.session]: 'thread-1'}
    const time = clock()
    const runTask = vi.fn(async () => loginExpired())
    const engine = engineWith({graph, runTask, now: time.now})

    await tick(engine)
    expect(blocks.get('follow-up')!.properties).toMatchObject({[PROPS.status]: 'queued', [PROPS.session]: 'thread-1'})
    time.advance(PAST_ANY_BACKOFF)
    await tick(engine)

    expect(runTask).toHaveBeenCalledTimes(2)
    expect(blocks.get('follow-up')!.properties).toMatchObject({[PROPS.status]: 'error'})
  })

  it('lets a Stop that follows a Retry now win', async () => {
    const {graph, blocks} = fakeGraph(mentionsOf('b-1'))
    const runTask = vi.fn(async () => loginExpired())
    const engine = engineWith({graph, runTask})
    await tick(engine)

    const block = blocks.get('b-1')!
    block.properties = {...block.properties, [PROPS.retryAt]: NOW, [PROPS.cancel]: NOW}
    await tick(engine)
    await tick(engine)

    expect(runTask).toHaveBeenCalledOnce()
    expect(block.properties).toMatchObject({[PROPS.status]: 'error', [PROPS.error]: 'cancelled', [PROPS.retryAt]: 0})
  })

  it('keeps a lane paused through a failure that proves nothing about it', async () => {
    const {graph} = fakeGraph(mentionsOf('b-1', 'b-2', 'b-3'))
    const runTask = vi.fn<(options: unknown) => Promise<AgentRunResult>>(async () => loginExpired())
    const engine = engineWith({graph, runTask, config: mentionConfig({maxConcurrent: 1})})
    await tick(engine)

    // A timeout with no model output while the lane is paused (a Retry let it through).
    runTask.mockImplementation(async () => okRun({ok: false, timedOut: true, resultText: '', exitCode: null}))
    graph.blockViews = (orig => async (...args: Parameters<typeof orig>) => {
      const views = await orig(...args)
      const view = views.get('b-2')
      if (view && !view.properties?.[PROPS.status]) view.properties = {...view.properties, [PROPS.retryAt]: NOW}
      return views
    })(graph.blockViews)
    await tick(engine)
    await tick(engine)

    expect(runTask).toHaveBeenCalledTimes(2)
  })
})

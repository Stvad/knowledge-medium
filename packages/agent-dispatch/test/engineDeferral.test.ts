/** A run that could not start (expired login, no credits, network) defers
 *  its task instead of failing it. */
import {describe, expect, it, vi} from 'vitest'
import {parseConfig, PROPS} from '../src/config'
import type {AgentRunResult, RunEvent} from '../src/runner'
import {RETRY_BACKOFF_MS} from '../src/runFailure'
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

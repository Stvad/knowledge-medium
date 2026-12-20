import {describe, expect, it, vi} from 'vitest'
import {createEngine, STREAM_REPLY_INTERVAL_MS, THREAD_BUSY_ACTIVITY, type EngineDeps} from '../src/engine'
import {parseConfig, PROPS} from '../src/config'
import type {CommentThreadView} from '@knowledge-medium/agent-cli/protocol'
import type {BlockData, Graph, MemoryScope, ReplyWriter} from '../src/graph'
import {createStreamJsonParser, type AgentRunOptions, type AgentRunResult} from '../src/runner'
import {createCodexJsonlParser} from '../src/codexRunner'
import {activityStateFor, chipStateFor} from '../../../src/plugins/agent-dispatch-companion/chipState'
import type {RowTaskState, StateStore} from '../src/state'
import type {MemoryEntry} from '../src/memory'
import {MAX_ATTEMPTS, MAX_CURSOR_IDS, STALE_RUNNING_MS} from '../src/watchers'

const NOW = 1_800_000_000_000
const firstMentionReplyKey = expect.stringMatching(/^reply:b-1:1:[0-9a-f-]+$/)

interface FakeGraphSeed {
  beingEdited?: string[]
  pageId?: string
  backlinks?: Array<{id: string, deepLink?: string, sourceFields?: string[]}>
  blocks?: Record<string, Partial<BlockData> & {workspaceId?: string, deleted?: boolean}>
  /** What `comments({thread})` answers, by root id. */
  threads?: Record<string, CommentThreadView>
  /** The memory block's entries; a run edits this array to write memory. */
  memory?: MemoryEntry[]
}

/** Minimal in-memory graph double tracking writes. One object stands in for
 *  both handles (pass it as `graph` and `replies`); which handle carries which
 *  write is pinned against the real ones in dispatchAttribution.test.ts. */
const fakeGraph = (seed: FakeGraphSeed = {}) => {
  const blocks = new Map<string, BlockData & {workspaceId?: string, deleted?: boolean}>(
    // Creation and edit time default independently for post-baseline candidates.
    Object.entries(seed.blocks ?? {}).map(([id, data]) => [id, {id, properties: {}, createdAt: NOW, editedAtMs: NOW, workspaceId: 'ws-test', ...data}]),
  )
  const reconciles: Array<{parentId: string, markdown: string, replyKey: string, shape: 'outline' | 'block', final: boolean}> = []
  const propWrites: Array<{id: string, status: string, activity?: string | null}> = []
  const activityWrites: Array<{id: string, label: string, nowMs: number}> = []
  const sessionWrites: Array<{id: string, session: string}> = []
  const cancelClears: string[] = []

  const memory = seed.memory ?? []
  const graph: Graph & ReplyWriter = {
    ensureMemoryBlock: vi.fn(async () => 'mem-1'),
    propertyValueBlocks: async () => new Set(),
    memoryOutline: vi.fn(async () => ({
      text: ['Memory  ^mem-1', ...memory.map(entry => `- ${entry.content}  ^${entry.id}`)].join('\n'),
      sharedRoots: [],
    })),
    memoryEntries: vi.fn(async () => memory.map(entry => ({...entry}))),
    resolvePageId: vi.fn(async () => seed.pageId ?? 'page-claude'),
    backlinkSources: vi.fn(async () =>
      (seed.backlinks ?? []).map(({id, deepLink, sourceFields}) => ({
        id, content: blocks.get(id)?.content ?? '', types: [], deepLink: deepLink ?? `link:${id}`, sourceFields: sourceFields ?? [''],
      }))),
    getBlock: async id => blocks.get(id) ?? null,
    ancestors: async id => {
      const chain: BlockData[] = []
      let current = blocks.get(id)
      while (current?.parentId) {
        const parent = blocks.get(current.parentId)
        if (!parent) break
        chain.push(parent)
        current = parent
      }
      return chain
    },
    getSubtree: async rootId => [
      {id: rootId, parentId: null, content: blocks.get(rootId)?.content ?? ''} as BlockData,
    ],
    setTaskProps: async (id, args) => {
      const target = blocks.get(id) ?? {id, properties: {}}
      target.properties = {
        ...target.properties,
        [PROPS.status]: args.status,
        [PROPS.updatedAt]: args.nowMs,
        ...(args.watcher !== undefined ? {[PROPS.watcher]: args.watcher} : {}),
        ...(args.watcherKind !== undefined ? {[PROPS.watcherKind]: args.watcherKind} : {}),
        ...(args.executor !== undefined ? {[PROPS.executor]: args.executor} : {}),
        ...(args.session ? {[PROPS.session]: args.session} : {}),
        ...(args.resumeOptions ? {[PROPS.resumeOptions]: args.resumeOptions} : {}),
        ...(args.attempts !== undefined ? {[PROPS.attempts]: args.attempts} : {}),
        ...(args.error !== undefined ? {[PROPS.error]: args.error ?? ''} : {}),
        ...(args.activity !== undefined ? {[PROPS.activity]: args.activity ?? ''} : {}),
        ...(args.cancel !== undefined ? {[PROPS.cancel]: args.cancel ?? ''} : {}),
        ...(args.retryAt !== undefined ? {[PROPS.retryAt]: args.retryAt} : {}),
        ...(args.retryAfter !== undefined ? {[PROPS.retryAfter]: args.retryAfter ?? 0} : {}),
      }
      blocks.set(id, target)
      propWrites.push({id, status: args.status, activity: args.activity})
    },
    reconcileReplyTree: async (parentId, markdown, {replyKey, shape, final}) => {
      reconciles.push({parentId, markdown, replyKey, shape, final: final ?? false})
    },
    setActivity: async (id, label, nowMs) => {
      const target = blocks.get(id) ?? {id, properties: {}}
      target.properties = {...target.properties, [PROPS.activity]: label}
      blocks.set(id, target)
      activityWrites.push({id, label, nowMs})
    },
    setSession: async (id, session, resumeOptions) => {
      const target = blocks.get(id) ?? {id, properties: {}}
      target.properties = {
        ...target.properties,
        [PROPS.session]: session,
        ...(resumeOptions ? {[PROPS.resumeOptions]: resumeOptions} : {}),
      }
      blocks.set(id, target)
      sessionWrites.push({id, session})
    },
    clearCancel: async id => {
      // Merged single-key write: ONLY agent:cancel changes (like the bridge).
      const target = blocks.get(id) ?? {id, properties: {}}
      target.properties = {...target.properties, [PROPS.cancel]: ''}
      blocks.set(id, target)
      cancelClears.push(id)
    },
    sqlAll: vi.fn(async () => []),
    comments: vi.fn(async ({thread}: {thread?: string}) => {
      const view = thread ? seed.threads?.[thread] : undefined
      return {total: view ? 1 : 0, offset: 0, nextOffset: null, threads: view ? [view] : []}
    }),
    beingEditedBlocks: vi.fn(async () => new Map((seed.beingEdited ?? []).map(id => [id, NOW] as const))),
    blockViews: async (ids: readonly string[], workspaceId?: string) => new Map(
      ids.flatMap(id => {
        const target = blocks.get(id)
        return target && !target.deleted && (!workspaceId || target.workspaceId === workspaceId)
          ? [[id, {id, properties: target.properties ?? {}, createdAt: target.createdAt, editedAtMs: target.editedAtMs ?? null}] as const] : []
      }),
    ),
  }

  return {graph, blocks, reconciles, propWrites, activityWrites, sessionWrites, cancelClears, memory}
}

const memoryState = (
  seedLaunchTimes: number[] = [],
  opts: {armBaselines?: boolean} = {},
): StateStore & {cursors: Map<string, string[]>, generations: Map<string, number>, baselines: Map<string, number>, launches: number[]} => {
  const cursors = new Map<string, string[]>()
  const generations = new Map<string, number>()
  const baselines = new Map<string, number>()
  const rowTasks = new Map<string, RowTaskState>()
  // Armed (epoch-0) baseline by default so most tests exercise the
  // post-baseline lifecycle; {armBaselines: false} tests establishment.
  const armed = opts.armBaselines ?? true
  const store = {
    cursors,
    generations,
    baselines,
    launches: [...seedLaunchTimes],
    getRowTasks: async (name: string) => structuredClone(rowTasks.get(name) ?? null),
    setRowTasks: async (name: string, snapshot: RowTaskState) => {
      rowTasks.set(name, structuredClone(snapshot))
    },
    getCursor: async (name: string) => cursors.get(name) ?? null,
    setCursor: async (name: string, ids: string[]) => { cursors.set(name, ids) },
    getDeliveryGeneration: async (name: string) => generations.get(name) ?? 0,
    commitDelivery: async (name: string, ids: string[]) => {
      generations.set(name, (generations.get(name) ?? 0) + 1)
      cursors.set(name, ids)
    },
    getBaseline: async (name: string) => baselines.get(name) ?? (armed ? 0 : null),
    setBaseline: async (name: string, ms: number) => { baselines.set(name, ms) },
    getLaunchTimes: async () => [...store.launches],
    setLaunchTimes: async (times: number[]) => { store.launches = times },
  }
  return store
}

const okRun = (overrides: Partial<AgentRunResult> = {}): AgentRunResult => ({
  ok: true, resultText: 'Reply text', failureText: '', sessionId: 'sess-1', exitCode: 0, timedOut: false, stderr: '', raw: {}, usage: null,
  ...overrides,
})

const mentionConfig = (overrides: object = {}) => parseConfig({
    workspaceId: 'ws-test',
  watchers: [{kind: 'backlinks', name: 'mentions', target: 'claude', settleMs: 0}],
  ...overrides,
})

const engineWith = (deps: Partial<EngineDeps> & {graph: Graph & ReplyWriter}) =>
  createEngine({
    replies: deps.graph,
    config: mentionConfig(),
    state: memoryState(),
    runTask: vi.fn(async () => okRun()),
    deliverToChannel: vi.fn(async () => {}),
    mcpConfig: {path: 'dispatch.json', serverNames: ['km']},
    log: () => {},
    now: () => NOW,
    delay: async () => {}, // no-op so deliverReply retries don't slow tests
    ...deps,
  })

describe('watcher memory', () => {
  const seed = (memory: MemoryEntry[] = [{id: 'n-1', content: 'replies short'}]): FakeGraphSeed => ({
    pageId: 'page-claude', backlinks: [{id: 'b1'}], blocks: {b1: {content: '[[claude]] hi'}}, memory,
  })
  const promptOf = (runTask: ReturnType<typeof vi.fn>) => (runTask.mock.calls[0][0] as {prompt: string}).prompt
  const finalReply = (reconciles: ReturnType<typeof fakeGraph>['reconciles']) => reconciles.filter(write => write.final).at(-1)!.markdown

  it('shows the run the memory under its target page', async () => {
    const fake = fakeGraph(seed())
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph: fake.graph, runTask})
    await engine.tick()
    await engine.drain()

    expect(fake.graph.ensureMemoryBlock).toHaveBeenCalledWith('page-claude')
    expect(promptOf(runTask)).toContain('- replies short  ^n-1')
    expect(promptOf(runTask)).toContain('append_markdown with target mem-1')
    // Nothing written: the reply says nothing about memory.
    expect(finalReply(fake.reconciles)).toBe('Reply text')
  })

  it('says in the reply what the run changed in its memory', async () => {
    const fake = fakeGraph(seed())
    const engine = engineWith({graph: fake.graph, runTask: vi.fn(async () => {
      fake.memory.push({id: 'n-2', content: 'prefers suggestions'})
      return okRun()
    })})
    await engine.tick()
    await engine.drain()

    expect(finalReply(fake.reconciles)).toBe('Reply text\n\nMemory changed during this run: saved [prefers suggestions](((n-2)))')
  })

  it('says it on a failed run too, which may have written memory before it ended', async () => {
    const fake = fakeGraph(seed())
    const engine = engineWith({graph: fake.graph, runTask: vi.fn(async () => {
      fake.memory.splice(0, 1)
      return okRun({ok: false, exitCode: 1, stderr: 'boom'})
    })})
    await engine.tick()
    await engine.drain()

    expect(finalReply(fake.reconciles)).toMatch(/run failed — exit 1: boom\n\nMemory changed during this run: removed "replies short" \(`n-1`\)$/)
  })

  it('keeps a streamed answer when the memory cannot be read after the run', async () => {
    const fake = fakeGraph(seed())
    const entries = fake.graph.memoryEntries
    fake.graph.memoryEntries = vi.fn(async (scope: MemoryScope) => {
      if (vi.mocked(fake.graph.memoryEntries).mock.calls.length > 1) throw new Error('bridge blipped')
      return entries(scope)
    })
    const engine = engineWith({
      graph: fake.graph,
      config: mentionConfig({watchers: [{kind: 'backlinks', name: 'mentions', target: 'claude', settleMs: 0, streamReply: true}]}),
      runTask: vi.fn(async options => {
        options.onEvent?.({kind: 'text', text: 'Reply'})
        return okRun()
      }),
    })
    await engine.tick()
    await engine.drain()

    expect(finalReply(fake.reconciles)).toBe('Reply text')
    expect(fake.blocks.get('b1')?.properties?.[PROPS.status]).toBe('done')
  })

  it('says when the memory is too large to compare', async () => {
    const fake = fakeGraph(seed())
    fake.graph.memoryEntries = vi.fn(async () => null)
    const engine = engineWith({graph: fake.graph})
    await engine.tick()
    await engine.drain()

    expect(finalReply(fake.reconciles)).toMatch(/Reply text\n\nMemory and the shared notes it embeds have more than \d+ blocks/)
  })

  it('reads and shows no memory for a watcher that turns it off', async () => {
    const fake = fakeGraph(seed())
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({
      graph: fake.graph, runTask,
      config: mentionConfig({watchers: [{kind: 'backlinks', name: 'mentions', target: 'claude', settleMs: 0, memory: false}]}),
    })
    await engine.tick()
    await engine.drain()

    expect(fake.graph.ensureMemoryBlock).not.toHaveBeenCalled()
    expect(promptOf(runTask)).not.toMatch(/memory/i)
  })

  it('runs without memory when it cannot be read, and never asks the run to keep it', async () => {
    const fake = fakeGraph(seed())
    fake.graph.memoryOutline = vi.fn(async () => { throw new Error('bridge blipped') })
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph: fake.graph, runTask})
    await engine.tick()
    await engine.drain()

    expect(fake.blocks.get('b1')?.properties?.[PROPS.status]).toBe('done')
    expect(promptOf(runTask)).not.toMatch(/memory/i)
    expect(finalReply(fake.reconciles)).toBe('Reply text')
  })

  it('delivers the memory to a channel session', async () => {
    const fake = fakeGraph(seed())
    const deliverToChannel = vi.fn(async () => {})
    const engine = engineWith({
      graph: fake.graph, deliverToChannel,
      config: mentionConfig({watchers: [{kind: 'backlinks', name: 'mentions', target: 'claude', settleMs: 0, delivery: 'channel'}]}),
    })
    await engine.tick()
    await engine.drain()

    expect((deliverToChannel.mock.calls[0] as unknown as [{content: string}])[0].content).toContain('- replies short  ^n-1')
  })
})

describe('mention inside a comment thread', () => {
  const author = (name: string, kind: 'human' | 'agent') => ({id: `p-${name}`, name, kind})
  const comment = (id: string, by: ReturnType<typeof author>, content: string, replies: CommentThreadView['comments'] = []) => ({
    id, content, cut: 0, author: by, createdAt: 1, replies,
  })
  const alex = author('Alex', 'human')
  const claude = author('Claude', 'agent')
  const threadSeed = (): FakeGraphSeed => ({
    backlinks: [{id: 'c3'}],
    blocks: {
      'target': {parentId: 'section', content: 'We moved the launch to Thursday because the vendor slipped.'},
      'section': {parentId: 'page-root', content: 'Launch details'},
      'page-root': {parentId: null, content: 'Project plan'},
      'container': {parentId: null, content: 'Comments (km)'},
      'root': {parentId: 'container', content: 'Thursday', properties: {types: ['annotation:thread']}},
      'c1': {parentId: 'root', content: 'Is Thursday confirmed?'},
      'c2': {parentId: 'c1', content: 'Yes, 9am.'},
      'c3': {parentId: 'c2', content: '[[claude]] can you check the venue too?'},
    },
    threads: {
      root: {
        id: 'root', status: 'open', anchor: 'exact', quote: 'Thursday',
        target: {id: 'target', deleted: false, path: ['Launch plan'], excerpt: '…'},
        comments: [
          comment('c1', alex, 'Is Thursday confirmed?', [
            comment('c2', claude, 'Yes, 9am.', [comment('c3', alex, '[[claude]] can you check the venue too?')]),
          ]),
          comment('sibling', author('Sam', 'human'), 'An unrelated sibling comment'),
        ],
        omittedComments: 0,
      },
    },
  })
  const promptOf = (runTask: ReturnType<typeof vi.fn>) => {
    expect(runTask).toHaveBeenCalled()
    return (runTask.mock.calls[0][0] as {prompt: string}).prompt
  }

  it('adds the annotated block, the quote, its path and the chain down to the mention, not the whole thread', async () => {
    const {graph} = fakeGraph(threadSeed())
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph, runTask})
    await engine.tick()
    await engine.drain()

    const prompt = promptOf(runTask)
    expect(graph.comments).toHaveBeenCalledWith({thread: 'root'})
    expect(prompt).toContain('The annotated block (id target; page path: Launch plan):\nContaining page id: page-root\nWe moved the launch to Thursday because the vendor slipped.')
    expect(prompt).toContain('The thread quotes: "Thursday"')
    expect(prompt).toContain([
      '- [c1] Alex (human): Is Thursday confirmed?',
      '  - [c2] Claude (agent): Yes, 9am.',
      '    - [c3] Alex (human): [[claude]] can you check the venue too?',
    ].join('\n'))
    expect(prompt).not.toContain('unrelated sibling')
    // The seed's view has no replacement, as an app older than suggestions sends.
    expect(prompt).not.toContain('edit suggestion')
  })

  it('uses the annotated block itself as the containing page when it is top level', async () => {
    const seed = threadSeed()
    seed.blocks!.target = {parentId: null, content: 'A root-level plan.'}
    const {graph} = fakeGraph(seed)
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph, runTask})
    await engine.tick()
    await engine.drain()

    expect(promptOf(runTask)).toContain('Containing page id: target')
  })

  it('reports the containing page unavailable when the ancestor chain is cut', async () => {
    const seed = threadSeed()
    seed.blocks!.target = {parentId: 'section', content: 'A plan with a missing parent.'}
    seed.blocks!.section = {parentId: 'missing-parent', content: 'An intermediate section.'}
    const {graph} = fakeGraph(seed)
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph, runTask})
    await engine.tick()
    await engine.drain()

    expect(promptOf(runTask)).toContain('Containing page id: unavailable')
    expect(promptOf(runTask)).not.toContain('Containing page id: section')
  })

  it('says what an edit suggestion proposes', async () => {
    const seed = threadSeed()
    seed.threads!.root = {...seed.threads!.root, replacement: 'Friday'}
    const {graph} = fakeGraph(seed)
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph, runTask})
    await engine.tick()
    await engine.drain()

    expect(promptOf(runTask)).toContain('The thread quotes: "Thursday"\nIt is an edit suggestion to replace that text with: "Friday"')
  })

  it('answers the mention without the thread when the thread cannot be read', async () => {
    const {graph} = fakeGraph(threadSeed())
    graph.comments = vi.fn(async () => { throw new Error('Unknown command type: comments') })
    const runTask = vi.fn(async () => okRun())
    const log = vi.fn()
    const engine = engineWith({graph, runTask, log})
    await engine.tick()
    await engine.drain()

    expect(promptOf(runTask)).not.toContain('comment in a thread')
    expect(log).toHaveBeenCalledWith(expect.stringContaining('no thread context for c3'))
  })

  it('reads no thread for a mention outside one', async () => {
    const {graph} = fakeGraph({backlinks: [{id: 'b-1'}], blocks: {'b-1': {content: '[[claude]] summarize inbox'}}})
    const runTask = vi.fn(async () => okRun())
    const log = vi.fn()
    const engine = engineWith({graph, runTask, log})
    await engine.tick()
    await engine.drain()

    expect(runTask).toHaveBeenCalled()
    expect(graph.comments).not.toHaveBeenCalled()
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('no thread context'))
  })
})

describe('channel delivery', () => {
  it('parks a task stopped before delivery as cancelled, and delivers nothing', async () => {
    const {graph, blocks, reconciles} = fakeGraph({backlinks: [{id: 'b-1'}], blocks: {'b-1': {content: '[[claude]] x'}}})
    let reading!: () => void
    const reads = new Promise<void>(resolve => { reading = resolve })
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const getSubtree = graph.getSubtree
    graph.getSubtree = async id => {
      reading()
      await held
      return getSubtree(id)
    }
    const deliverToChannel = vi.fn(async () => {})
    const engine = engineWith({
      graph, deliverToChannel,
      config: mentionConfig({watchers: [{kind: 'backlinks', name: 'mentions', target: 'claude', settleMs: 0, delivery: 'channel'}]}),
    })

    await engine.tick()
    await reads
    // The Stop chip's write, then the next tick's sweep.
    blocks.get('b-1')!.properties = {...blocks.get('b-1')!.properties, [PROPS.cancel]: 'requested'}
    await engine.tick()
    release()
    await engine.drain()

    expect(deliverToChannel).not.toHaveBeenCalled()
    expect(blocks.get('b-1')?.properties).toMatchObject({[PROPS.status]: 'error', [PROPS.error]: 'cancelled', [PROPS.cancel]: ''})
    expect(reconciles.at(-1)?.markdown).toContain('cancelled')
  })
})

describe('mention lifecycle', () => {
  it('claims, runs, replies, and marks done with the session id', async () => {
    const {graph, blocks, reconciles, propWrites} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {content: '[[claude]] summarize inbox'}},
    })
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph, runTask})

    await engine.tick()
    await engine.drain()

    expect(propWrites.map(write => write.status)).toEqual(['running', 'done'])
    // splitReply defaults on: one terminal reconcile of the reply subtree,
    // split along the outline (shape 'outline'), keyed by attempt.
    expect(reconciles).toEqual([
      {parentId: 'b-1', markdown: 'Reply text', replyKey: firstMentionReplyKey, shape: 'outline', final: true},
    ])
    expect(blocks.get('b-1')?.properties?.[PROPS.session]).toBe('sess-1')
    expect(blocks.get('b-1')?.properties?.[PROPS.executor]).toBe('claude')
    expect(blocks.get('b-1')?.properties?.[PROPS.attempts]).toBe(1)

    const prompt = (runTask.mock.calls[0][0] as {prompt: string}).prompt
    expect(prompt).toContain('[[claude]] summarize inbox')
  })

  it('quotes the claimed block text in the log so a picked-up block is identifiable', async () => {
    // A block seen only through a page's backlink surface shows no status
    // chip, so the daemon log is the sole handle on what it just claimed —
    // a bare id is not enough to tell which block fired.
    const {graph} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {content: '[[browser emacs]]\ninvestigate the flaky test'}},
    })
    const logs: string[] = []
    const engine = engineWith({graph, log: line => logs.push(line)})

    await engine.tick()
    await engine.drain()

    const claimLog = logs.find(line => line.includes('claiming b-1'))
    // Whitespace-collapsed onto one line, and the text is present.
    expect(claimLog).toContain('"[[browser emacs]] investigate the flaky test"')
  })

  it('logs a finished run\'s token usage beside its done line', async () => {
    const {graph} = fakeGraph({backlinks: [{id: 'b-1'}], blocks: {'b-1': {content: '[[browser emacs]] hi'}}})
    const logs: string[] = []
    const runTask = vi.fn(async () => okRun({
      usage: {inputTokens: 4, cacheReadTokens: 14_244, cacheWriteTokens: 14_625, outputTokens: 34},
    }))
    const engine = engineWith({graph, runTask, log: line => logs.push(line)})

    await engine.tick()
    await engine.drain()

    expect(logs.find(line => line.includes('done b-1')))
      .toContain('tokens: in 4 · cache read 14.2k · cache write 14.6k · out 34')
  })

  it('logs how long after the claim the run started, split by step, wrote its first text and ended', async () => {
    const {graph} = fakeGraph({backlinks: [{id: 'b-1'}], blocks: {'b-1': {content: '[[claude]] hi'}}})
    let now = NOW
    // Each step the run waits on before it starts takes its own time.
    const advanceIn = <K extends keyof typeof graph>(key: K, ms: number, when: () => boolean = () => true) => {
      const original = graph[key] as (...args: never[]) => Promise<unknown>
      graph[key] = (async (...args: never[]) => {
        if (when()) now += ms
        return original(...args)
      }) as never
    }
    let claimed = false
    const setTaskProps = graph.setTaskProps
    graph.setTaskProps = async (...args) => {
      claimed = true
      return setTaskProps(...args)
    }
    let placeholderWritten = false
    advanceIn('getBlock', 500, () => claimed)
    advanceIn('getSubtree', 2_000)
    advanceIn('memoryEntries', 1_500, () => !placeholderWritten)
    advanceIn('reconcileReplyTree', 300, () => !placeholderWritten)
    const reconcile = graph.reconcileReplyTree
    graph.reconcileReplyTree = async (...args) => {
      const result = await reconcile(...args)
      placeholderWritten = true
      return result
    }
    const runTask = vi.fn(async (options: AgentRunOptions) => {
      now += 3_000
      options.onEvent?.({kind: 'text', text: 'partial'})
      now += 1_000
      options.onEvent?.({kind: 'text', text: 'partial and more'})
      now += 4_500
      return okRun()
    })
    const logs: string[] = []
    const engine = engineWith({
      graph, runTask, now: () => now, log: line => logs.push(line),
      config: mentionConfig({watchers: [{kind: 'backlinks', name: 'mentions', target: 'claude', settleMs: 0, streamReply: true}]}),
    })

    await engine.tick()
    await engine.drain()

    expect(logs.find(line => line.includes('done b-1'))).toContain(
      'latency: started 4.3s (claim 0.5s, context 2.0s, memory 1.5s, placeholder 0.3s), first text 7.3s, ended 12.8s after claim',
    )
  })

  it('strips control bytes from the claim-log preview so synced block text cannot spoof the terminal', async () => {
    const {graph} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      // ANSI ESC + NUL + BEL — control bytes a synced/imported block could
      // carry that would clear/spoof a `tail -f` of the daemon log.
      blocks: {'b-1': {content: 'a\u001b[2Jb\u0000 c\u0007'}},
    })
    const logs: string[] = []
    const engine = engineWith({graph, log: line => logs.push(line)})

    await engine.tick()
    await engine.drain()

    const claimLog = logs.find(line => line.includes('claiming b-1'))!
    // No control byte survives into the log line.
    expect([...claimLog].every(ch => (ch.codePointAt(0) ?? 0) >= 0x20)).toBe(true)
    // The ESC/NUL/BEL are stripped; the (harmless) printable remainder survives.
    expect(claimLog).toContain('"a[2Jb c"')
  })

  it('persists the session id mid-run, even when the terminal result loses it', async () => {
    const {graph, blocks, sessionWrites} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {content: '[[claude]] do a slow thing'}},
    })
    // The run emits its session on the first init line (via onEvent), then
    // is killed and returns a terminal result with NO sessionId — as a
    // timed-out/crashed run does. Only the EARLY write can have persisted
    // it, so this fails if onEvent stops recording the session.
    const runTask = vi.fn(async (opts: {onEvent?: (e: {kind: 'session', sessionId: string}) => void}) => {
      opts.onEvent?.({kind: 'session', sessionId: 'sess-live'})
      return okRun({ok: false, timedOut: true, sessionId: null, resultText: ''})
    })
    const engine = engineWith({graph, runTask})

    await engine.tick()
    await engine.drain()

    expect(sessionWrites).toEqual([{id: 'b-1', session: 'sess-live'}])
    expect(blocks.get('b-1')?.properties?.[PROPS.session]).toBe('sess-live')
    expect(blocks.get('b-1')?.properties?.[PROPS.status]).toBe('error')
  })

  it('a follow-up nested under a still-running parent does not resume its session concurrently', async () => {
    // Start with only the parent; the follow-up is created MID-RUN (below),
    // after the parent's session is already exposed on the block — the case
    // the early setSession opened up.
    const backlinks: Array<{id: string}> = [{id: 'parent'}]
    const {graph, blocks} = fakeGraph({
      backlinks,
      blocks: {parent: {content: '[[claude]] long parent task'}},
    })
    let releaseParent = () => {}
    const parentGate = new Promise<void>(resolve => { releaseParent = resolve })
    const runTask = vi.fn(async (opts: {prompt: string, onEvent?: (e: {kind: 'session', sessionId: string}) => void}) => {
      if (opts.prompt.includes('long parent task')) {
        opts.onEvent?.({kind: 'session', sessionId: 'sess-parent'}) // exposes the session mid-run
        await parentGate // stay in-flight, holding the session, until released
        return okRun({sessionId: 'sess-parent'})
      }
      return okRun({resultText: 'child reply', sessionId: 'sess-parent'})
    })
    const engine = engineWith({graph, runTask, config: mentionConfig({maxConcurrent: 5})})

    const parentTick = engine.tick()
    // Parent's session lands on the block the instant it streams.
    await vi.waitFor(() => expect(blocks.get('parent')?.properties?.[PROPS.session]).toBe('sess-parent'))

    // User adds a follow-up nested under the (still-running) parent.
    blocks.set('child', {id: 'child', parentId: 'parent', content: '[[claude]] quick follow-up', properties: {}, editedAtMs: NOW})
    backlinks.push({id: 'child'})

    // Tick claims pending work; let the follow-up's decision path settle
    // (all fakes resolve on the microtask queue, so a bounded flush is
    // deterministic). The duplicate-session guard must turn it away BEFORE
    // it claims — so it never writes a status and never resumes the live
    // session. Absent the guard, it claims (status:running) and starts a
    // concurrent `--resume`.
    await engine.tick()
    for (let i = 0; i < 50; i += 1) await Promise.resolve()

    expect(blocks.get('child')?.properties?.[PROPS.status]).toBe('queued')
    expect(runTask).toHaveBeenCalledTimes(1) // only the parent

    releaseParent()
    await parentTick
    await engine.drain()
  })

  it('marks a follow-up waiting on its thread as queued, logs it once, and runs it when the thread frees', async () => {
    const backlinks: Array<{id: string}> = [{id: 'parent'}]
    const {graph, blocks} = fakeGraph({
      backlinks,
      blocks: {parent: {content: '[[claude]] long parent task'}},
    })
    let releaseParent = () => {}
    const parentGate = new Promise<void>(resolve => { releaseParent = resolve })
    const runTask = vi.fn(async (opts: {prompt: string, onEvent?: (e: {kind: 'session', sessionId: string}) => void}) => {
      if (!opts.prompt.includes('quick follow-up')) {
        opts.onEvent?.({kind: 'session', sessionId: 'sess-parent'})
        await parentGate
        return okRun({sessionId: 'sess-parent'})
      }
      childActivityAtRun = blocks.get('child')?.properties?.[PROPS.activity]
      return okRun({resultText: 'child reply', sessionId: 'sess-parent'})
    })
    let childActivityAtRun: unknown = 'not run'
    const logs: string[] = []
    const engine = engineWith({graph, runTask, log: line => logs.push(line), config: mentionConfig({maxConcurrent: 5})})

    const parentTick = engine.tick()
    await vi.waitFor(() => expect(blocks.get('parent')?.properties?.[PROPS.session]).toBe('sess-parent'))
    blocks.set('child', {id: 'child', parentId: 'parent', content: '[[claude]] quick follow-up', properties: {}, editedAtMs: NOW})
    backlinks.push({id: 'child'})

    await engine.tick()
    await vi.waitFor(() => expect(blocks.get('child')?.properties?.[PROPS.status]).toBe('queued'))
    const queuedProps = blocks.get('child')?.properties ?? {}
    expect(queuedProps[PROPS.executor]).toBe('claude')
    expect(queuedProps[PROPS.activity]).toBe(THREAD_BUSY_ACTIVITY)

    // A second sweep while still blocked neither re-logs nor re-writes.
    const queuedStamp = queuedProps[PROPS.updatedAt]
    await engine.tick()
    for (let i = 0; i < 50; i += 1) await Promise.resolve()
    expect(logs.filter(line => line.includes('child') && line.includes('waiting'))).toHaveLength(1)
    expect(blocks.get('child')?.properties?.[PROPS.updatedAt]).toBe(queuedStamp)

    releaseParent()
    await parentTick
    await engine.drain()
    await engine.tick()
    await engine.drain()

    expect(runTask).toHaveBeenCalledTimes(2)
    // The claim drops the waiting label; the run's own activity replaces it.
    expect(childActivityAtRun).toBe('')
    expect(blocks.get('child')?.properties?.[PROPS.status]).toBe('done')
  })

  it('cancels a running task: aborts the run, parks it error:cancelled, and clears the flag', async () => {
    const {graph, blocks, reconciles} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {content: '[[claude]] long task'}},
    })
    let releaseRun = () => {}
    const runGate = new Promise<void>(resolve => { releaseRun = resolve })
    let sawAbort = false
    // The run hangs until aborted — exactly what killing the child does:
    // the abort ends it and it returns a non-ok result.
    const runTask = vi.fn(async (opts: {signal?: AbortSignal}) => {
      opts.signal?.addEventListener('abort', () => { sawAbort = true; releaseRun() })
      await runGate
      return okRun({ok: false, exitCode: null, timedOut: false, resultText: '', sessionId: 'sess-1'})
    })
    const engine = engineWith({graph, runTask})

    const tick1 = engine.tick()
    await vi.waitFor(() => expect(blocks.get('b-1')?.properties?.[PROPS.status]).toBe('running'))
    expect(runTask).toHaveBeenCalledTimes(1)

    // User hits Stop → the UI writes agent:cancel on the running block.
    const b1 = blocks.get('b-1')!
    b1.properties = {...b1.properties, [PROPS.cancel]: NOW}

    // Next tick detects the flag and aborts the in-flight run.
    await engine.tick()
    await vi.waitFor(() => expect(sawAbort).toBe(true))
    await tick1
    await engine.drain()

    expect(blocks.get('b-1')?.properties?.[PROPS.status]).toBe('error')
    expect(blocks.get('b-1')?.properties?.[PROPS.error]).toBe('cancelled')
    expect(blocks.get('b-1')?.properties?.[PROPS.cancel]).toBe('') // flag cleared, won't re-cancel a rerun
    // A cancelled run never splits — the note lands as a single block.
    expect(reconciles).toEqual([
      {parentId: 'b-1', markdown: '⏹️ agent-dispatch run cancelled', replyKey: firstMentionReplyKey, shape: 'block', final: true},
    ])
    expect(runTask).toHaveBeenCalledTimes(1) // not re-run
  })

  it('cancels an in-flight run even after its [[claude]] link was edited away', async () => {
    // Regression: the cancel scan must key off the live run, not the
    // current backlink set. Once claimed, the user removes the mention —
    // the block drops out of backlinkSources but is still running, so Stop
    // must still reach it (else the child runs to completion/timeout).
    const {graph, blocks} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {content: '[[claude]] long task'}},
    })
    let releaseRun = () => {}
    const runGate = new Promise<void>(resolve => { releaseRun = resolve })
    let sawAbort = false
    const runTask = vi.fn(async (opts: {signal?: AbortSignal}) => {
      opts.signal?.addEventListener('abort', () => { sawAbort = true; releaseRun() })
      await runGate
      return okRun({ok: false, exitCode: null, timedOut: false, resultText: '', sessionId: 'sess-1'})
    })
    const engine = engineWith({graph, runTask})

    const tick1 = engine.tick()
    await vi.waitFor(() => expect(blocks.get('b-1')?.properties?.[PROPS.status]).toBe('running'))

    // The mention is edited out: b-1 no longer resolves as a backlink,
    // but the run (and its agent:status:running) persists.
    ;(graph.backlinkSources as ReturnType<typeof vi.fn>).mockResolvedValue([])
    const b1 = blocks.get('b-1')!
    b1.properties = {...b1.properties, [PROPS.cancel]: NOW}

    await engine.tick()
    await vi.waitFor(() => expect(sawAbort).toBe(true))
    await tick1
    await engine.drain()

    expect(blocks.get('b-1')?.properties?.[PROPS.status]).toBe('error')
    expect(blocks.get('b-1')?.properties?.[PROPS.error]).toBe('cancelled')
    expect(blocks.get('b-1')?.properties?.[PROPS.cancel]).toBe('')
    expect(runTask).toHaveBeenCalledTimes(1)
  })

  it('honors a Stop that lands before the run registers (during getSubtree)', async () => {
    // The controller is registered right after the claim, BEFORE getSubtree,
    // so a Stop in the claim→run window is still seen by the sweep. Without
    // that, this cancel would be dropped and the task would report `done`.
    const {graph, blocks} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {content: '[[claude]] x'}},
    })
    let releaseSubtree = () => {}
    const subtreeGate = new Promise<void>(resolve => { releaseSubtree = resolve })
    graph.getSubtree = vi.fn(async () => {
      await subtreeGate
      return [{id: 'b-1', parentId: null, content: 'x'} as BlockData]
    })
    // Fake run mirrors execProcess's pre-abort short-circuit: an
    // already-aborted signal returns a non-ok, no-output result.
    const runTask = vi.fn(async (opts: {signal?: AbortSignal}) =>
      okRun(opts.signal?.aborted
        ? {ok: false, exitCode: null, timedOut: false, resultText: '', sessionId: 'sess-1'}
        : {ok: true, exitCode: 0, timedOut: false, resultText: 'hi', sessionId: 'sess-1'}))
    const engine = engineWith({graph, runTask})

    const tick1 = engine.tick()
    // Claimed + parked in getSubtree — the controller is already registered.
    await vi.waitFor(() => expect(blocks.get('b-1')?.properties?.[PROPS.status]).toBe('running'))
    blocks.get('b-1')!.properties = {...blocks.get('b-1')!.properties, [PROPS.cancel]: NOW}

    await engine.tick() // sweep aborts the registered controller
    releaseSubtree()
    await tick1
    await engine.drain()

    expect(runTask.mock.calls[0]![0].signal!.aborted).toBe(true)
    expect(blocks.get('b-1')?.properties?.[PROPS.status]).toBe('error')
    expect(blocks.get('b-1')?.properties?.[PROPS.error]).toBe('cancelled')
    expect(blocks.get('b-1')?.properties?.[PROPS.cancel]).toBe('')
  })

  it.each(['running', 'queued'])('parks a stranded %s spawn mention on Stop and never retries it after the stale window', async status => {
    const {graph, blocks} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {properties: {
        [PROPS.watcher]: 'mentions', [PROPS.status]: status, [PROPS.attempts]: 1,
        [PROPS.updatedAt]: NOW, [PROPS.cancel]: NOW,
      }}},
    })
    let now = NOW
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph, runTask, now: () => now})
    await engine.tick()
    await engine.drain()
    expect(blocks.get('b-1')?.properties).toMatchObject({
      [PROPS.status]: 'error', [PROPS.error]: 'cancelled', [PROPS.cancel]: '', [PROPS.attempts]: 1,
    })

    now += STALE_RUNNING_MS + 1
    await engine.tick()
    await engine.drain()
    expect(runTask).not.toHaveBeenCalled()
    expect(blocks.get('b-1')?.properties?.[PROPS.status]).toBe('error')
  })

  it('preserves a spawn mention that finished before the daemon saw its Stop', async () => {
    const {graph, propWrites, cancelClears} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {properties: {[PROPS.status]: 'done', [PROPS.cancel]: NOW}}},
    })
    const engine = engineWith({graph})
    await engine.tick()
    await engine.drain()
    expect(propWrites).toEqual([])
    expect(cancelClears).toEqual([])
  })

  it('is idempotent: a processed mention does not re-run on later ticks', async () => {
    const {graph, reconciles} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {content: '[[claude]] hi'}},
    })
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph, runTask})

    await engine.tick()
    await engine.drain()
    await engine.tick()
    await engine.drain()

    expect(runTask).toHaveBeenCalledTimes(1)
    expect(reconciles).toHaveLength(1)
  })

  it('does not treat a block that only credits the target page as its author as a mention', async () => {
    // The target page doubling as the run's contributor: everything the run
    // writes outside its reply then references the target through attribution.
    const {graph, propWrites} = fakeGraph({
      backlinks: [
        {id: 'authored', sourceFields: ['attribution:creators', 'attribution:editors']},
        {id: 'linked', sourceFields: ['', 'attribution:editors']},
      ],
      blocks: {'authored': {content: 'a block the run wrote'}, 'linked': {content: '[[claude]] and this'}},
    })
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph, runTask})

    await engine.tick()
    await engine.drain()

    expect(runTask).toHaveBeenCalledTimes(1)
    expect(propWrites.map(write => write.id)).not.toContain('authored')
    expect(propWrites.map(write => write.id)).toContain('linked')
  })

  it('waits out the settle window before claiming a just-edited mention', async () => {
    const {graph} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {content: '[[claude]] half-typed…', editedAtMs: NOW - 500}},
    })
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({
      graph,
      runTask,
      config: parseConfig({workspaceId: 'ws-test', watchers: [{kind: 'backlinks', name: 'mentions', target: 'claude', settleMs: 1_000}]}),
    })

    await engine.tick()
    await engine.drain()
    expect(runTask).not.toHaveBeenCalled()
  })

  it('clears the previous error before running a claimed mention', async () => {
    const {graph, blocks} = fakeGraph({backlinks: [{id: 'm'}], blocks: {m: {properties: {[PROPS.error]: 'earlier failure'}}}})
    const errorsAtRun: unknown[] = []
    const engine = engineWith({graph, runTask: async () => {
      errorsAtRun.push(blocks.get('m')?.properties?.[PROPS.error])
      return okRun()
    }})
    await engine.tick()
    await engine.drain()
    expect(errorsAtRun).toEqual([''])
  })

  it('holds a stale running mention until its editor closes and its edit settles', async () => {
    const seed: FakeGraphSeed = {
      beingEdited: ['b-1'],
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {content: '[[claude]] continue', editedAtMs: NOW - 1000, properties: {
        [PROPS.status]: 'running', [PROPS.updatedAt]: NOW - STALE_RUNNING_MS - 1,
        [PROPS.attempts]: 1, [PROPS.watcher]: 'mentions',
      }}},
    }
    const {graph, blocks, propWrites} = fakeGraph(seed)
    let now = NOW
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph, runTask, now: () => now, config: mentionConfig({
      watchers: [{kind: 'backlinks', name: 'mentions', target: 'claude', editHoldMs: 30_000, settleMs: 1000}],
    })})
    const tick = async () => { await engine.tick(); await engine.drain() }
    await tick()
    expect(propWrites).toEqual([])

    seed.beingEdited = []
    blocks.get('b-1')!.editedAtMs = now
    await tick()
    expect(propWrites).toEqual([])
    expect(runTask).not.toHaveBeenCalled()

    now += 1000
    await tick()
    expect(runTask).toHaveBeenCalledOnce()
    expect(blocks.get('b-1')?.properties).toMatchObject({[PROPS.status]: 'done', [PROPS.attempts]: 2})
  })

  it.each([1, MAX_ATTEMPTS])('leaves an earlier watcher name’s stale mention untouched at attempt %i', async attempts => {
    const props = {
      [PROPS.status]: 'running', [PROPS.updatedAt]: NOW - STALE_RUNNING_MS - 1,
      [PROPS.attempts]: attempts, [PROPS.watcher]: 'previous-name',
    }
    const {graph, blocks, propWrites} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {content: '[[claude]] continue', properties: props}},
    })
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph, runTask})
    await engine.tick()
    await engine.drain()

    expect(runTask).not.toHaveBeenCalled()
    expect(propWrites).toEqual([])
    expect(blocks.get('b-1')?.properties).toEqual(props)
  })

  it('holds a mention open in an editor, and claims it once it leaves', async () => {
    const {graph, propWrites} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {content: '[[claude]] still thinking', editedAtMs: NOW - 30_000}},
      beingEdited: ['b-1'],
    })
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph, runTask})

    await engine.tick()
    await engine.drain()
    expect(runTask).not.toHaveBeenCalled()
    expect(propWrites).toEqual([])
    // Held at the scan, so it never spends a launch slot on the re-check.
    expect(graph.beingEditedBlocks).toHaveBeenCalledTimes(1)

    ;(graph.beingEditedBlocks as ReturnType<typeof vi.fn>).mockResolvedValue(new Map())
    await engine.tick()
    await engine.drain()
    expect(runTask).toHaveBeenCalledTimes(1)
  })

  it('re-checks the editor right before claiming, against a re-entry since the scan', async () => {
    const {graph, propWrites} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {content: '[[claude]] back to it', editedAtMs: NOW - 30_000}},
    })
    ;(graph.beingEditedBlocks as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(new Map())
      .mockResolvedValue(new Map([['b-1', NOW]]))
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph, runTask})

    await engine.tick()
    await engine.drain()
    expect(runTask).not.toHaveBeenCalled()
    expect(propWrites).toEqual([])
  })

  it('reads edit state before the text, so a leave between the reads cannot pass stale text', async () => {
    const {graph, propWrites} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {content: '[[claude]] stale text', editedAtMs: NOW - 30_000}},
    })
    // Not being edited at the scan, then back in the editor, then out again
    // the moment the text has been read.
    let editing = false
    ;(graph.beingEditedBlocks as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      const result = new Map(editing ? [['b-1', NOW] as const] : [])
      editing = true
      return result
    })
    const readBlock = graph.getBlock
    graph.getBlock = async id => {
      const block = await readBlock(id)
      editing = false
      return block
    }
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph, runTask})

    await engine.tick()
    await engine.drain()
    expect(runTask).not.toHaveBeenCalled()
    expect(propWrites).toEqual([])
  })

  it('a read that fails before the claim gives its launch slot back', async () => {
    const {graph} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {content: '[[claude]] do it', editedAtMs: NOW - 30_000}},
    })
    const readBlock = graph.getBlock
    let failures = 1
    graph.getBlock = async id => {
      if (failures-- > 0) throw new Error('bridge timed out')
      return readBlock(id)
    }
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph, runTask, config: mentionConfig({runsPerHour: 1})})

    await engine.tick()
    await engine.drain()
    expect(runTask).not.toHaveBeenCalled()

    await engine.tick()
    await engine.drain()
    expect(runTask).toHaveBeenCalledTimes(1)
  })

  it('replies with a failure note and marks error on a failed run', async () => {
    const {graph, blocks, reconciles} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {content: '[[claude]] break'}},
    })
    const engine = engineWith({
      graph,
      runTask: vi.fn(async () => okRun({ok: false, exitCode: 1, stderr: 'credit exhausted', resultText: ''})),
    })

    await engine.tick()
    await engine.drain()

    expect(blocks.get('b-1')?.properties?.[PROPS.status]).toBe('error')
    // A failed run never splits — the note lands as a single block.
    expect(reconciles[0].shape).toBe('block')
    expect(reconciles[0].markdown).toContain('run failed')
    expect(reconciles[0].markdown).toContain('credit exhausted')
  })

  it('retries a failed mention on explicit request and preserves its first reply', async () => {
    const backlinks = [{id: 'b-1'}]
    const {graph, blocks, reconciles} = fakeGraph({
      backlinks,
      blocks: {'b-1': {content: '[[review bot]] summarize this', properties: {[PROPS.session]: 'prior-session'}}},
    })
    const runTask = vi.fn<EngineDeps['runTask']>(async () => okRun())
      .mockResolvedValueOnce(okRun({ok: false, exitCode: 1, stderr: 'Authentication expired', sessionId: null}))
    const engine = engineWith({graph, runTask, config: mentionConfig({watchers: [
      {kind: 'backlinks', name: 'review', target: 'review bot', settleMs: 0},
    ]})})
    await engine.tick()
    await engine.drain()
    const block = blocks.get('b-1')!
    expect(block.properties).toMatchObject({
      [PROPS.status]: 'error', [PROPS.watcher]: 'review', [PROPS.watcherKind]: 'backlinks', [PROPS.attempts]: 1,
    })
    expect(reconciles[0].markdown).toContain('Authentication expired')

    await engine.tick()
    await engine.drain()
    expect(runTask).toHaveBeenCalledOnce()

    block.properties = {...block.properties, [PROPS.retryAt]: NOW}
    backlinks.pop()
    await engine.tick()
    await engine.drain()
    expect(runTask).toHaveBeenCalledOnce()
    expect(block.properties).toMatchObject({[PROPS.status]: 'error', [PROPS.retryAt]: NOW})

    backlinks.push({id: 'b-1'})
    vi.mocked(graph.beingEditedBlocks).mockResolvedValue(new Map([['b-1', NOW]]))
    await engine.tick()
    await engine.drain()

    expect(runTask).toHaveBeenCalledTimes(2)
    expect(runTask.mock.calls[1][0].resumeSessionId).toBe('prior-session')
    expect(block.properties).toMatchObject({[PROPS.status]: 'done', [PROPS.attempts]: 2, [PROPS.retryAt]: 0})
    expect(reconciles.map(reply => reply.replyKey)).toEqual([
      firstMentionReplyKey,
      expect.stringMatching(/^reply:b-1:2:[0-9a-f-]+$/),
    ])
  })

  it('leaves a visible reply even when infrastructure fails mid-task', async () => {
    const {graph, blocks, reconciles} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {content: '[[claude]] infra'}},
    })
    graph.getSubtree = vi.fn(async () => { throw new Error('bridge blipped') })
    const engine = engineWith({graph})

    await engine.tick()
    await engine.drain()

    expect(blocks.get('b-1')?.properties?.[PROPS.status]).toBe('error')
    expect(reconciles[0].markdown).toContain('infrastructure error')
    expect(reconciles[0].markdown).toContain('bridge blipped')
  })

  it('clears agent:cancel on the infra-error path so a retry is not aborted', async () => {
    // If Stop set agent:cancel and the run then takes the infra-catch
    // (e.g. the child was aborted, then a bridge write failed), the flag
    // must be cleared like the normal terminal writes — else the next
    // retry inherits it and is aborted on its first tick.
    const {graph, blocks} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {content: '[[claude]] infra', properties: {[PROPS.cancel]: NOW}}},
    })
    graph.getSubtree = vi.fn(async () => { throw new Error('bridge blipped') })
    const engine = engineWith({graph})

    await engine.tick()
    await engine.drain()

    expect(blocks.get('b-1')?.properties?.[PROPS.status]).toBe('error')
    expect(blocks.get('b-1')?.properties?.[PROPS.cancel]).toBe('')
  })

  it('parks a task after MAX_ATTEMPTS with a terminal error write', async () => {
    const {graph, blocks, reconciles} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {
        content: '[[claude]] cursed',
        properties: {
          [PROPS.status]: 'running',
          [PROPS.updatedAt]: NOW - STALE_RUNNING_MS,
          [PROPS.attempts]: MAX_ATTEMPTS,
        },
      }},
    })
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph, runTask})

    await engine.tick()
    await engine.drain()

    expect(runTask).not.toHaveBeenCalled()
    expect(blocks.get('b-1')?.properties?.[PROPS.status]).toBe('error')
    expect(reconciles).toEqual([{
      parentId: 'b-1', markdown: expect.stringContaining('gave up after'), replyKey: expect.stringMatching(/^park:b-1:[0-9a-f-]+$/), shape: 'block', final: true,
    }])

    // Terminal: later ticks skip it entirely.
    await engine.tick()
    await engine.drain()
    expect(reconciles).toHaveLength(1)
  })

  it('parks props-FIRST so a failed reply write cannot spam ⚠️ blocks', async () => {
    const {graph, blocks} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {
        content: '[[claude]] cursed',
        properties: {[PROPS.status]: 'running', [PROPS.updatedAt]: NOW - STALE_RUNNING_MS, [PROPS.attempts]: MAX_ATTEMPTS},
      }},
    })
    // Reply write is broken; the terminal status must still land so the
    // block isn't re-parked (and re-replied) every tick.
    graph.reconcileReplyTree = vi.fn(async () => { throw new Error('reply write failed') })
    const engine = engineWith({graph})

    await engine.tick()
    await engine.drain()
    expect(blocks.get('b-1')?.properties?.[PROPS.status]).toBe('error')

    await engine.tick()
    await engine.drain()
    expect((graph.reconcileReplyTree as ReturnType<typeof vi.fn>).mock.calls.length).toBeLessThanOrEqual(1)
  })

  it('does not re-park a task the channel session already closed (fresh re-read)', async () => {
    const {graph, reconciles} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {
        content: '[[claude]] cursed',
        properties: {[PROPS.status]: 'running', [PROPS.updatedAt]: NOW - STALE_RUNNING_MS, [PROPS.attempts]: MAX_ATTEMPTS},
      }},
    })
    // Between the tick snapshot and the park, the ambient session marks it done.
    const realGetBlock = graph.getBlock
    graph.getBlock = async id => {
      const block = await realGetBlock(id)
      if (block) block.properties = {...block.properties, [PROPS.status]: 'done'}
      return block
    }
    const engine = engineWith({graph})

    await engine.tick()
    await engine.drain()
    expect(reconciles).toHaveLength(0)
  })

  it('does not count a resumed-thread placeholder against maxConcurrent', async () => {
    const {graph} = fakeGraph({
      backlinks: [{id: 'b-follow'}, {id: 'b-other'}],
      blocks: {
        'b-root': {content: 'root', properties: {[PROPS.status]: 'done', [PROPS.session]: 'sess-root'}},
        'b-follow': {content: '[[claude]] follow up', parentId: 'b-root'},
        'b-other': {content: '[[claude]] unrelated'},
      },
    })
    let live = 0
    let peak = 0
    const runTask = vi.fn(async () => {
      live += 1; peak = Math.max(peak, live)
      await new Promise(resolve => setTimeout(resolve, 20))
      live -= 1
      return okRun()
    })
    // maxConcurrent 2: the follow-up's session placeholder must NOT eat a
    // second slot and block the unrelated mention.
    const engine = engineWith({graph, runTask, config: mentionConfig({maxConcurrent: 2})})

    await engine.tick()
    await engine.drain()
    expect(peak).toBe(2)
    expect(runTask).toHaveBeenCalledTimes(2)
  })

  it('re-resolves the target page id after the TTL (deleted+recreated page)', async () => {
    const {graph} = fakeGraph({blocks: {'b-new': {content: '[[claude]] x'}}})
    let currentPageId = 'page-v1'
    graph.resolvePageId = vi.fn(async () => currentPageId)
    const backlinksByPage: Record<string, Array<{id: string, deepLink: string}>> = {
      'page-v1': [],
      'page-v2': [{id: 'b-new', deepLink: 'link'}],
    }
    graph.backlinkSources = vi.fn(async (id: string) =>
      (backlinksByPage[id] ?? []).map(({id: sid, deepLink}) => ({id: sid, content: '[[claude]] x', types: [], deepLink, sourceFields: ['content']})))

    let clock = NOW
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph, runTask, now: () => clock})

    await engine.tick()          // resolves page-v1, no backlinks
    await engine.drain()
    expect(runTask).not.toHaveBeenCalled()

    currentPageId = 'page-v2'     // page deleted + recreated
    clock += 11 * 60_000         // past the 10-min TTL
    await engine.tick()
    await engine.drain()
    expect(graph.resolvePageId).toHaveBeenCalledTimes(2)
    expect(runTask).toHaveBeenCalledTimes(1)
  })

  it('backs off when another daemon wins the claim race', async () => {
    const {graph, reconciles} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {content: '[[claude]] contested'}},
    })
    // Simulate a competing daemon overwriting the claim between our
    // write and the verify read.
    const realSetTaskProps = graph.setTaskProps
    graph.setTaskProps = async (id, args) => {
      await realSetTaskProps(id, args)
      if (args.status === 'running') {
        await realSetTaskProps(id, {status: 'running', watcher: 'other-daemon', nowMs: NOW + 5})
      }
    }
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph, runTask})

    await engine.tick()
    await engine.drain()

    expect(runTask).not.toHaveBeenCalled()
    expect(reconciles).toHaveLength(0)
  })

  it('resumes the nearest ancestor session for follow-up mentions', async () => {
    const {graph} = fakeGraph({
      backlinks: [{id: 'b-child'}],
      blocks: {
        'b-root': {content: '[[claude]] original', properties: {[PROPS.status]: 'done', [PROPS.session]: 'sess-root'}},
        'b-child': {content: '[[claude]] follow up', parentId: 'b-root'},
      },
    })
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph, runTask})

    await engine.tick()
    await engine.drain()

    expect((runTask.mock.calls[0][0] as {resumeSessionId?: string}).resumeSessionId).toBe('sess-root')
  })

  it('never resumes a session across executors; stores codex threads executor-tagged', async () => {
    // A thread started by the claude executor (bare session id) followed
    // up under a codex watcher: `codex exec resume <claude-id>` would
    // fail the run outright, so it must start FRESH instead.
    const codexConfig = () => parseConfig({
    workspaceId: 'ws-test',
      watchers: [{kind: 'backlinks', name: 'mentions', target: 'claude', settleMs: 0, runner: {executor: 'codex'}}],
    })
    {
      const {graph, blocks} = fakeGraph({
        backlinks: [{id: 'b-child'}],
        blocks: {
          'b-root': {content: '[[claude]] original', properties: {[PROPS.status]: 'done', [PROPS.session]: 'claude-sess'}},
          'b-child': {content: '[[claude]] follow up', parentId: 'b-root'},
        },
      })
      const runTask = vi.fn(async () => okRun({sessionId: 'thread-1'}))
      const engine = engineWith({graph, runTask, config: codexConfig()})
      await engine.tick()
      await engine.drain()
      expect((runTask.mock.calls[0][0] as {resumeSessionId?: string}).resumeSessionId).toBeUndefined()
      // The new codex thread is stored tagged, so a claude follow-up
      // won't try to `--resume` it either.
      expect(blocks.get('b-child')?.properties?.[PROPS.session]).toBe('codex:thread-1')
    }
    // A codex-tagged session under a codex watcher resumes with the BARE id.
    {
      const {graph} = fakeGraph({
        backlinks: [{id: 'b-child'}],
        blocks: {
          'b-root': {content: '[[claude]] original', properties: {[PROPS.status]: 'done', [PROPS.session]: 'codex:thread-9'}},
          'b-child': {content: '[[claude]] follow up', parentId: 'b-root'},
        },
      })
      const runTask = vi.fn(async () => okRun())
      const engine = engineWith({graph, runTask, config: codexConfig()})
      await engine.tick()
      await engine.drain()
      expect((runTask.mock.calls[0][0] as {resumeSessionId?: string}).resumeSessionId).toBe('thread-9')
    }
    // A codex-tagged session under the CLAUDE executor starts fresh.
    {
      const {graph} = fakeGraph({
        backlinks: [{id: 'b-child'}],
        blocks: {
          'b-root': {content: '[[claude]] original', properties: {[PROPS.status]: 'done', [PROPS.session]: 'codex:thread-9'}},
          'b-child': {content: '[[claude]] follow up', parentId: 'b-root'},
        },
      })
      const runTask = vi.fn(async () => okRun())
      const engine = engineWith({graph, runTask})
      await engine.tick()
      await engine.drain()
      expect((runTask.mock.calls[0][0] as {resumeSessionId?: string}).resumeSessionId).toBeUndefined()
    }
  })

  it('refuses to resume an argv-injection-shaped session id (starts fresh)', async () => {
    // agent:session is a plain block property any MCP update_block caller
    // can write; a planted flag-shaped value would otherwise ride into the
    // resume argv (`codex exec resume <id>` / `--resume <id>`) as a live
    // option. Anything that isn't UUID/token-shaped must start fresh.
    for (const planted of ['codex:-c=tools.web_search="live"', '--dangerously-bypass', 'has space', 'a;b']) {
      const executor = planted.startsWith('codex:') ? 'codex' : 'claude'
      const {graph} = fakeGraph({
        backlinks: [{id: 'b-child'}],
        blocks: {
          'b-root': {content: '[[claude]] original', properties: {[PROPS.status]: 'done', [PROPS.session]: planted}},
          'b-child': {content: '[[claude]] follow up', parentId: 'b-root'},
        },
      })
      const runTask = vi.fn(async () => okRun())
      const engine = engineWith({
        graph,
        runTask,
        config: parseConfig({workspaceId: 'ws-test', watchers: [{kind: 'backlinks', name: 'mentions', target: 'claude', settleMs: 0, runner: {executor}}]}),
      })
      await engine.tick()
      await engine.drain()
      expect((runTask.mock.calls[0]?.[0] as {resumeSessionId?: string} | undefined)?.resumeSessionId).toBeUndefined()
    }
  })

  it('fires for a follow-up nested under a daemon reply (thread continuation)', async () => {
    const {graph, reconciles} = fakeGraph({
      backlinks: [{id: 'b-follow'}],
      blocks: {
        'reply-block': {content: 'earlier answer', properties: {[PROPS.reply]: true}},
        'b-follow': {content: '[[claude]] and one more thing', parentId: 'reply-block'},
      },
    })
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph, runTask})

    await engine.tick()
    await engine.drain()

    expect(runTask).toHaveBeenCalledTimes(1)
    expect(reconciles).toHaveLength(1)
  })

  it('refunds the budget slot when a same-session duplicate bails without spawning', async () => {
    const {graph} = fakeGraph({
      backlinks: [{id: 'b-f1'}, {id: 'b-f2'}],
      blocks: {
        'b-root': {content: 'root', properties: {[PROPS.session]: 'sess-shared'}},
        'b-f1': {content: '[[claude]] follow 1', parentId: 'b-root'},
        'b-f2': {content: '[[claude]] follow 2', parentId: 'b-root'},
      },
    })
    const state = memoryState()
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph, runTask, state, config: mentionConfig({runsPerHour: 2, maxConcurrent: 10})})

    // Both follow-ups pass the pre-filter, but only one can hold the
    // session guard — the duplicate spawns nothing, so its budget slot
    // must come back or a tight runsPerHour defers real work for an hour.
    await engine.tick()
    await engine.drain()
    expect(runTask).toHaveBeenCalledTimes(1)
    expect(state.launches).toHaveLength(1)

    // The refunded slot lets the second follow-up run within the budget.
    await engine.tick()
    await engine.drain()
    expect(runTask).toHaveBeenCalledTimes(2)
  })

  it('never runs two concurrent --resume of the same session', async () => {
    const {graph} = fakeGraph({
      backlinks: [{id: 'b-f1'}, {id: 'b-f2'}],
      blocks: {
        'b-root': {content: 'root', properties: {[PROPS.session]: 'sess-shared'}},
        'b-f1': {content: '[[claude]] follow 1', parentId: 'b-root'},
        'b-f2': {content: '[[claude]] follow 2', parentId: 'b-root'},
      },
    })
    let live = 0
    let peak = 0
    const runTask = vi.fn(async () => {
      live += 1
      peak = Math.max(peak, live)
      await new Promise(resolve => setTimeout(resolve, 20))
      live -= 1
      return okRun()
    })
    const engine = engineWith({graph, runTask})

    await engine.tick()
    await engine.drain()
    await engine.tick()
    await engine.drain()

    expect(peak).toBe(1)
    expect(runTask).toHaveBeenCalledTimes(2)
  })

  it('respects maxConcurrent across a tick without starving later mentions', async () => {
    const {graph} = fakeGraph({
      backlinks: [{id: 'b-1'}, {id: 'b-2'}, {id: 'b-3'}],
      blocks: {
        'b-1': {content: '[[claude]] 1'},
        'b-2': {content: '[[claude]] 2'},
        'b-3': {content: '[[claude]] 3'},
      },
    })
    let live = 0
    let peak = 0
    const runTask = vi.fn(async () => {
      live += 1
      peak = Math.max(peak, live)
      await new Promise(resolve => setTimeout(resolve, 20))
      live -= 1
      return okRun()
    })
    const engine = engineWith({
      graph,
      runTask,
      config: mentionConfig({maxConcurrent: 2}),
    })

    await engine.tick()
    await engine.drain()

    expect(peak).toBeLessThanOrEqual(2)
    await engine.tick()
    await engine.drain()
    expect(runTask).toHaveBeenCalledTimes(3)
  })

  it('stops launching once the runsPerHour budget is exhausted', async () => {
    const {graph} = fakeGraph({
      backlinks: [{id: 'b-1'}, {id: 'b-2'}, {id: 'b-3'}],
      blocks: {
        'b-1': {content: '[[claude]] 1'},
        'b-2': {content: '[[claude]] 2'},
        'b-3': {content: '[[claude]] 3'},
      },
    })
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({
      graph,
      runTask,
      config: mentionConfig({runsPerHour: 2, maxConcurrent: 10}),
    })

    await engine.tick()
    await engine.drain()
    await engine.tick()
    await engine.drain()

    expect(runTask).toHaveBeenCalledTimes(2)
  })

  it('carries the spend budget across a restart (persisted launch log)', async () => {
    const build = (state: ReturnType<typeof memoryState>) => {
      const {graph} = fakeGraph({
        backlinks: [{id: 'b-1'}, {id: 'b-2'}, {id: 'b-3'}],
        blocks: {
          'b-1': {content: '[[claude]] 1'},
          'b-2': {content: '[[claude]] 2'},
          'b-3': {content: '[[claude]] 3'},
        },
      })
      const runTask = vi.fn(async () => okRun())
      const engine = engineWith({graph, runTask, state, config: mentionConfig({runsPerHour: 2, maxConcurrent: 10})})
      return {engine, runTask}
    }

    const state = memoryState()
    const first = build(state)
    await first.engine.tick()
    await first.engine.drain()
    expect(first.runTask).toHaveBeenCalledTimes(2)

    // Fresh engine, SAME persisted state (simulates a restart): the
    // budget must NOT re-arm — an in-memory-only cap would fire 2 more.
    const second = build(state)
    await second.engine.tick()
    await second.engine.drain()
    expect(second.runTask).not.toHaveBeenCalled()
  })

  it('passes the km MCP allowlist plus default web tools plus watcher extras to the run', async () => {
    const {graph} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {content: '[[claude]] with tools'}},
    })
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({
      graph,
      runTask,
      config: parseConfig({
    workspaceId: 'ws-test',
        watchers: [{
          kind: 'backlinks',
          name: 'mentions',
          target: 'claude',
          settleMs: 0,
          runner: {executor: 'claude', allowedTools: ['Bash(git:*)'], allowedPlugins: ['guard@local']},
        }],
      }),
    })

    await engine.tick()
    await engine.drain()

    expect(runTask.mock.calls[0][0]).toMatchObject({allowedPlugins: ['guard@local']})
    const tools = (runTask.mock.calls[0][0] as {allowedTools: string[]}).allowedTools
    expect(tools).toContain('mcp__km__get_block')
    expect(tools).toContain('WebSearch')
    expect(tools).toContain('WebFetch')
    expect(tools).toContain('Bash(git:*)')
  })

  it("passes a claude watcher's effort to its run", async () => {
    const {graph} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {content: '[[claude]] think it through'}},
    })
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({
      graph,
      runTask,
      config: parseConfig({
        workspaceId: 'ws-test',
        watchers: [{kind: 'backlinks', name: 'mentions', target: 'claude', settleMs: 0, runner: {executor: 'claude', effort: 'high'}}],
      }),
    })

    await engine.tick()
    await engine.drain()

    expect(runTask.mock.calls[0][0]).toMatchObject({effort: 'high'})
  })

  it('defaultAllowedTools: [] keeps runs graph-only (web-tools opt-out)', async () => {
    const {graph} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {content: '[[claude]] sensitive graph'}},
    })
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({
      graph,
      runTask,
      config: parseConfig({
    workspaceId: 'ws-test',
        defaultAllowedTools: [],
        watchers: [{kind: 'backlinks', name: 'mentions', target: 'claude', settleMs: 0}],
      }),
    })

    await engine.tick()
    await engine.drain()

    const tools = (runTask.mock.calls[0][0] as {allowedTools: string[]}).allowedTools
    expect(tools).toContain('mcp__km__get_block')
    // Dispatch's km server has no path argument on add_media, so uploading is a graph write like the rest.
    expect(tools).toContain('mcp__km__add_media')
    expect(tools).not.toContain('WebSearch')
    expect(tools).not.toContain('WebFetch')
  })

  it('a watcher with runner.executor: "codex" produces codex run options', async () => {
    const {graph} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {content: '[[claude]] via codex'}},
    })
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({
      graph,
      runTask,
      config: parseConfig({
    workspaceId: 'ws-test',
        watchers: [{
          kind: 'backlinks',
          name: 'mentions',
          target: 'claude',
          settleMs: 0,
          runner: {
            executor: 'codex',
            sandbox: 'workspace-write',
            addDirs: ['/private/tmp'],
            networkAccess: true,
            approvalPolicy: 'on-request',
            approvalsReviewer: 'auto_review',
          },
        }],
      }),
    })

    await engine.tick()
    await engine.drain()

    expect(runTask.mock.calls[0][0]).toMatchObject({
      executor: 'codex',
      allowedTools: [],
      codexSandbox: 'workspace-write',
      codexAddDirs: ['/private/tmp'],
      codexNetworkAccess: true,
      codexApprovalPolicy: 'on-request',
      codexApprovalsReviewer: 'auto_review',
    })
  })

  it('persists codex resume options next to the executor-scoped session id', async () => {
    const {graph, blocks} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {content: '[[claude]] via codex'}},
    })
    const runTask = vi.fn(async () => okRun({sessionId: 'thread-1'}))
    const engine = engineWith({
      graph,
      runTask,
      config: parseConfig({
    workspaceId: 'ws-test',
        watchers: [{
          kind: 'backlinks',
          name: 'mentions',
          target: 'claude',
          settleMs: 0,
          runner: {
            executor: 'codex',
            cwd: '/Users/vlad/project',
            model: 'gpt-5-codex',
            sandbox: 'workspace-write',
            addDirs: ['/private/tmp'],
            networkAccess: true,
            approvalPolicy: 'on-request',
            approvalsReviewer: 'auto_review',
          },
        }],
      }),
    })

    await engine.tick()
    await engine.drain()

    expect(blocks.get('b-1')?.properties?.[PROPS.session]).toBe('codex:thread-1')
    expect(blocks.get('b-1')?.properties?.[PROPS.resumeOptions]).toEqual({
      version: 1,
      executor: 'codex',
      model: 'gpt-5-codex',
    })
  })
})

describe('live progress streaming', () => {
  it.each(['claude', 'codex'] as const)('%s keeps the oldest outstanding tool visible with its original age', async executor => {
    const {graph, activityWrites} = fakeGraph({
      backlinks: [{id: 'b-1'}], blocks: {'b-1': {content: '[[claude]] research this'}},
    })
    let clock = NOW
    const engine = engineWith({graph, now: () => clock, runTask: async options => {
      const parser = executor === 'claude' ? createStreamJsonParser(options.onEvent) : createCodexJsonlParser(options.onEvent)
      const start = (id: string) => parser.feed(`${JSON.stringify(executor === 'claude'
        ? {type: 'assistant', message: {content: [{type: 'tool_use', id, name: 'mcp__km__comments'}]}}
        : {type: 'item.started', item: {id, type: 'mcp_tool_call', server: 'km', tool: 'comments'}})}\n`)
      const end = (id: string) => parser.feed(`${JSON.stringify(executor === 'claude'
        ? {type: 'user', message: {content: [{type: 'tool_result', tool_use_id: id, content: 'result'}]}}
        : {type: 'item.completed', item: {id, type: 'mcp_tool_call', server: 'km', tool: 'comments'}})}\n`)
      start('slow-tool')
      clock += 5_000
      start('slow-tool')
      clock += 5_000
      start('quick-tool')
      clock += 2_000
      end('quick-tool')
      end('quick-tool')
      clock += 70_000
      end('slow-tool')
      end('slow-tool')
      return okRun()
    }})
    await engine.tick()
    await engine.drain()
    expect(activityWrites).toEqual([{id: 'b-1', label: 'km: comments', nowMs: NOW}])
    const oldest = activityWrites[0]
    const chip = chipStateFor({'agent:status': 'running', 'agent:activity': oldest.label, 'agent:activity-at': oldest.nowMs})!
    expect(activityStateFor(chip, NOW + 70_000)).toMatchObject({stalled: true})
  })

  it('advances to the next oldest tool at its original start when the oldest completes', async () => {
    const {graph, activityWrites} = fakeGraph({
      backlinks: [{id: 'b-1'}], blocks: {'b-1': {content: '[[claude]] research this'}},
    })
    let clock = NOW
    const engine = engineWith({graph, now: () => clock, runTask: async options => {
      options.onEvent?.({kind: 'activity', label: 'km: comments', stepId: 'first'})
      clock += 10_000
      options.onEvent?.({kind: 'activity', label: 'km: search', stepId: 'second'})
      clock += 10_000
      options.onEvent?.({kind: 'activity-end', stepId: 'first'})
      clock += 10_000
      options.onEvent?.({kind: 'activity-end', stepId: 'second'})
      return okRun()
    }})
    await engine.tick()
    await engine.drain()
    expect(activityWrites).toEqual([
      {id: 'b-1', label: 'km: comments', nowMs: NOW},
      {id: 'b-1', label: 'km: search', nowMs: NOW + 10_000},
    ])
  })

  it('debounces Thinking and skips its write when a new step starts in the window', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    try {
      const {graph, activityWrites, propWrites} = fakeGraph({
        backlinks: [{id: 'b-1'}], blocks: {'b-1': {content: '[[claude]] research this'}},
      })
      const engine = engineWith({graph, now: Date.now, runTask: async options => {
        options.onEvent?.({kind: 'activity', label: 'km: comments', stepId: 'first'})
        options.onEvent?.({kind: 'activity-end', stepId: 'first'})
        await vi.advanceTimersByTimeAsync(2_999)
        expect(activityWrites).toHaveLength(1)
        options.onEvent?.({kind: 'activity', label: 'km: search', stepId: 'second'})
        await vi.advanceTimersByTimeAsync(1)
        expect(activityWrites).toHaveLength(2)
        options.onEvent?.({kind: 'activity-end', stepId: 'unknown'})
        options.onEvent?.({kind: 'activity', label: 'km: comments', stepId: 'first'})
        await vi.advanceTimersByTimeAsync(3_000)
        expect(activityWrites).toHaveLength(2)
        options.onEvent?.({kind: 'activity-end', stepId: 'second'})
        await vi.advanceTimersByTimeAsync(3_000)
        expect(activityWrites.map(w => w.label)).toEqual(['km: comments', 'km: search', 'Thinking'])
        return okRun()
      }})
      await engine.tick()
      await engine.drain()
      await vi.advanceTimersByTimeAsync(10_000)
      expect(activityWrites).toHaveLength(3)
      expect(activityWrites.at(-1)?.nowMs).toBe(NOW + 6_000)
      expect(propWrites.at(-1)?.status).toBe('done')
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([false, true])('cancels the pending Thinking write when a run terminates (throws: %s)', async throws => {
    vi.useFakeTimers()
    try {
      const {graph, activityWrites, propWrites} = fakeGraph({
        backlinks: [{id: 'b-1'}], blocks: {'b-1': {content: '[[claude]] research this'}},
      })
      const engine = engineWith({graph, runTask: async options => {
        options.onEvent?.({kind: 'activity', label: 'km: comments', stepId: 'first'})
        options.onEvent?.({kind: 'activity-end', stepId: 'first'})
        if (throws) throw new Error('runner failed')
        return okRun()
      }})
      await engine.tick()
      await engine.drain()
      const writeCount = activityWrites.length
      await vi.advanceTimersByTimeAsync(10_000)
      expect(activityWrites).toHaveLength(writeCount)
      expect(propWrites.at(-1)?.status).toBe(throws ? 'error' : 'done')
    } finally {
      vi.useRealTimers()
    }
  })

  it('timestamps consecutive same-label starts before queued writes and clears activity at termination', async () => {
    const {graph, blocks, activityWrites, propWrites} = fakeGraph({
      backlinks: [{id: 'b-1'}], blocks: {'b-1': {content: '[[claude]] research this'}},
    })
    let clock = NOW
    const engine = engineWith({graph, now: () => clock, runTask: async options => {
      options.onEvent?.({kind: 'activity', label: 'km: search', stepId: 'first'})
      clock += 30_000
      options.onEvent?.({kind: 'activity-end', stepId: 'first'})
      options.onEvent?.({kind: 'activity', label: 'km: search', stepId: 'second'})
      clock += 10_000
      options.onEvent?.({kind: 'activity-end', stepId: 'second'})
      options.onEvent?.({kind: 'activity', label: 'Searching the web', stepId: 'third'})
      clock += 90_000
      return okRun()
    }})
    await engine.tick()
    await engine.drain()
    expect(activityWrites).toEqual([
      {id: 'b-1', label: 'km: search', nowMs: NOW},
      {id: 'b-1', label: 'km: search', nowMs: NOW + 30_000},
      {id: 'b-1', label: 'Searching the web', nowMs: NOW + 40_000},
    ])
    expect(propWrites.at(-1)).toMatchObject({status: 'done', activity: null})
    expect(blocks.get('b-1')?.properties?.[PROPS.activity]).toBe('')
  })

  it('starts the step clock only after streamed arguments finalize', async () => {
    const {graph, activityWrites} = fakeGraph({
      backlinks: [{id: 'b-1'}], blocks: {'b-1': {content: '[[claude]] research this'}},
    })
    let clock = NOW
    const engine = engineWith({graph, now: () => clock, runTask: async options => {
      const parser = createStreamJsonParser(options.onEvent)
      const feed = (line: unknown) => parser.feed(`${JSON.stringify(line)}\n`)
      feed({type: 'stream_event', event: {type: 'content_block_start', content_block: {type: 'tool_use', id: 'call', name: 'mcp__km__append_markdown'}}})
      clock += 50_000
      feed({type: 'stream_event', event: {type: 'content_block_delta', delta: {type: 'input_json_delta', partial_json: 'long argument'}}})
      feed({type: 'assistant', message: {content: [{type: 'tool_use', id: 'call', name: 'mcp__km__append_markdown'}]}})
      clock += 15_000
      feed({type: 'user', message: {content: [{type: 'tool_result', tool_use_id: 'call'}]}})
      return okRun()
    }})
    await engine.tick()
    await engine.drain()
    expect(activityWrites).toEqual([{id: 'b-1', label: 'km: append_markdown', nowMs: NOW + 50_000}])
    const chip = chipStateFor({'agent:status': 'running', 'agent:activity': activityWrites[0].label, 'agent:activity-at': activityWrites[0].nowMs})!
    expect(activityStateFor(chip, clock)).toMatchObject({ageLabel: '15s', stalled: false})
  })

  it('writes each of twenty consecutive same-label starts without intermediate Thinking writes', async () => {
    vi.useFakeTimers()
    try {
      const {graph, activityWrites, propWrites} = fakeGraph({
        backlinks: [{id: 'b-1'}], blocks: {'b-1': {content: '[[claude]] research this'}},
      })
      const engine = engineWith({graph, runTask: async options => {
        for (let n = 0; n < 20; n++) {
          options.onEvent?.({kind: 'activity', label: 'km: search', stepId: `step-${n}`})
          await vi.advanceTimersByTimeAsync(500)
          options.onEvent?.({kind: 'activity-end', stepId: `step-${n}`})
          await vi.advanceTimersByTimeAsync(500)
        }
        return okRun()
      }})
      await engine.tick()
      await engine.drain()
      expect(propWrites.at(-1)?.status).toBe('done')
      expect(activityWrites).toHaveLength(20)
      expect(activityWrites.every(write => write.label === 'km: search')).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('streamReply writes the first text at once, then the latest text at most every interval, flushing during tool work and dropping what is pending at run end', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    try {
      const {graph, reconciles, propWrites} = fakeGraph({
        backlinks: [{id: 'b-1'}],
        blocks: {'b-1': {content: '[[claude]] research this'}},
      })
      let beforeFlush: string[] = []
      let duringTool: string[] = []
      const engine = engineWith({
        config: mentionConfig({watchers: [{kind: 'backlinks', name: 'mentions', target: 'claude', settleMs: 0, streamReply: true, splitReply: false}]}),
        graph,
        now: Date.now,
        runTask: async ({onEvent}) => {
          const parser = createStreamJsonParser(onEvent)
          const feed = (line: object) => parser.feed(`${JSON.stringify(line)}\n`)
          const delta = (text: string) => feed({type: 'stream_event', event: {type: 'content_block_delta', delta: {type: 'text_delta', text}}})
          delta('H')
          await vi.advanceTimersByTimeAsync(100)
          delta('ang on while I look this up.')
          feed({type: 'assistant', message: {content: [{type: 'tool_use', id: 'search', name: 'WebSearch'}]}})
          await vi.advanceTimersByTimeAsync(STREAM_REPLY_INTERVAL_MS - 101)
          beforeFlush = reconciles.map(reply => reply.markdown)
          await vi.advanceTimersByTimeAsync(1)
          duringTool = reconciles.map(reply => reply.markdown)
          await vi.advanceTimersByTimeAsync(39_000)
          feed({type: 'stream_event', event: {type: 'message_start'}})
          delta('I found the reference.')
          await vi.advanceTimersByTimeAsync(100)
          delta(' Here is the')
          return okRun({resultText: 'I found the reference. Here is the answer.'})
        },
      })

      await engine.tick()
      await engine.drain()
      await vi.advanceTimersByTimeAsync(STREAM_REPLY_INTERVAL_MS)

      expect(beforeFlush).toEqual(['💭 Claude is working…', 'H'])
      expect(duringTool).toEqual(['💭 Claude is working…', 'H', 'Hang on while I look this up.'])
      expect(reconciles.map(({markdown, final}) => ({markdown, final}))).toEqual([
        {markdown: '💭 Claude is working…', final: false},
        {markdown: 'H', final: false},
        {markdown: 'Hang on while I look this up.', final: false},
        {markdown: 'I found the reference.', final: false},
        {markdown: 'I found the reference. Here is the answer.', final: true},
      ])
      expect(reconciles[0].replyKey).toEqual(firstMentionReplyKey)
      expect(new Set(reconciles.map(r => r.replyKey)).size).toBe(1)
      expect(reconciles.every(r => r.shape === 'block')).toBe(true)
      expect(propWrites.at(-1)?.status).toBe('done')
    } finally {
      vi.useRealTimers()
    }
  })

  it('streamReply writes only the latest text once a slow write finishes, never a backlog of older text', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    try {
      // The test alone moves the clock; the run and the writes only sleep on it.
      const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
      const {graph, reconciles} = fakeGraph({backlinks: [{id: 'b-1'}], blocks: {'b-1': {content: '[[claude]] hi'}}})
      const reconcile = graph.reconcileReplyTree
      graph.reconcileReplyTree = async (...args) => {
        const result = await reconcile(...args)
        if (!args[2].final) await sleep(2.5 * STREAM_REPLY_INTERVAL_MS)
        return result
      }
      const engine = engineWith({
        config: mentionConfig({watchers: [{kind: 'backlinks', name: 'mentions', target: 'claude', settleMs: 0, streamReply: true, splitReply: false}]}),
        graph,
        now: Date.now,
        runTask: async ({onEvent}) => {
          for (const text of ['a', 'ab', 'abc', 'abcd']) {
            onEvent?.({kind: 'text', text})
            await sleep(STREAM_REPLY_INTERVAL_MS)
          }
          await sleep(10 * STREAM_REPLY_INTERVAL_MS)
          return okRun({resultText: 'abcd!'})
        },
      })

      await engine.tick()
      const drained = engine.drain()
      await vi.advanceTimersByTimeAsync(20 * STREAM_REPLY_INTERVAL_MS)
      await drained

      // 'ab' arrived while 'a' was still being written, and 'abc' replaced it
      // before its turn; the last queued flush finds 'abcd' already written.
      expect(reconciles.map(reply => reply.markdown)).toEqual(['💭 Claude is working…', 'a', 'abc', 'abcd', 'abcd!'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('default (non-stream) watcher: no streamed reconciles, a single terminal reconcile', async () => {
    const {graph, reconciles} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {content: '[[claude]] quick one'}},
    })
    const runTask = vi.fn(async (options: {onEvent?: (event: {kind: string, text?: string}) => void}) => {
      options.onEvent?.({kind: 'text', text: 'partial'}) // ignored: streamReply is off
      return okRun({resultText: 'final'})
    })
    const engine = engineWith({
      graph, runTask,
      config: parseConfig({workspaceId: 'ws-test', watchers: [{kind: 'backlinks', name: 'mentions', target: 'claude', settleMs: 0, splitReply: false}]}),
    })

    await engine.tick()
    await engine.drain()

    expect(reconciles).toEqual([
      {parentId: 'b-1', markdown: 'final', replyKey: firstMentionReplyKey, shape: 'block', final: true},
    ])
  })

  it('failure with streamReply: the note collapses the streamed subtree to a single block', async () => {
    const {graph, blocks, reconciles} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {content: '[[claude]] break'}},
    })
    const engine = engineWith({
      graph,
      runTask: vi.fn(async () => okRun({ok: false, exitCode: 1, stderr: 'boom', resultText: ''})),
      config: parseConfig({
    workspaceId: 'ws-test',
        watchers: [{kind: 'backlinks', name: 'mentions', target: 'claude', settleMs: 0, streamReply: true}],
      }),
    })

    await engine.tick()
    await engine.drain()

    expect(reconciles[0].markdown).toBe('💭 Claude is working…')
    const terminal = reconciles.at(-1)!
    expect(terminal.final).toBe(true)
    expect(terminal.shape).toBe('block') // a failed run never splits
    expect(terminal.markdown).toContain('run failed')
    expect(terminal.markdown).toContain('boom')
    expect(blocks.get('b-1')?.properties?.[PROPS.status]).toBe('error')
  })

  it('failure after streaming: preserves the billed partial and appends the note (single block)', async () => {
    const {graph, blocks, reconciles} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {content: '[[claude]] long task'}},
    })
    const runTask = vi.fn(async (options: {onEvent?: (event: {kind: string, text?: string}) => void}) => {
      options.onEvent?.({kind: 'text', text: 'Here is most of the answer'}) // billed, streamed
      return okRun({ok: false, timedOut: true, resultText: ''})
    })
    const engine = engineWith({
      graph, runTask,
      config: parseConfig({workspaceId: 'ws-test', watchers: [{kind: 'backlinks', name: 'mentions', target: 'claude', settleMs: 0, streamReply: true}]}),
    })

    await engine.tick()
    await engine.drain()

    const terminal = reconciles.at(-1)!
    expect(terminal.markdown).toContain('Here is most of the answer') // partial NOT discarded
    expect(terminal.markdown).toContain('timed out')                   // note appended
    expect(terminal.shape).toBe('block')
    expect(blocks.get('b-1')?.properties?.[PROPS.status]).toBe('error')
  })

  it('transient blip on the terminal props-write does NOT post a clobbering infra note', async () => {
    const {graph, reconciles} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {content: '[[claude]] ok task'}},
    })
    // The reply reconcile lands fine; the blip hits the `status:done` props
    // write that FOLLOWS it. The infra-catch must not reconcile again (which
    // would overwrite the delivered answer with the infra-error note).
    const realSetTaskProps = graph.setTaskProps
    graph.setTaskProps = async (id, args) => {
      if (args.status === 'done') throw new Error('bridge command timed out')
      return realSetTaskProps(id, args)
    }
    const engine = engineWith({
      graph,
      runTask: vi.fn(async () => okRun({resultText: 'the answer'})),
      config: parseConfig({workspaceId: 'ws-test', watchers: [{kind: 'backlinks', name: 'mentions', target: 'claude', settleMs: 0, splitReply: false}]}),
    })

    await engine.tick()
    await engine.drain()

    // Exactly the one terminal reconcile — no infra-error reconcile after it.
    expect(reconciles).toEqual([
      {parentId: 'b-1', markdown: 'the answer', replyKey: firstMentionReplyKey, shape: 'block', final: true},
    ])
  })

  it('transient blip on the terminal reply reconcile is retried and recovers the billed answer', async () => {
    const {graph, blocks, reconciles} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {content: '[[claude]] ok task'}},
    })
    // Reconcile is idempotent (keyed), so a transient blip on the terminal
    // write is safe to retry — the answer is recovered, not lost to error.
    const realReconcile = graph.reconcileReplyTree
    let calls = 0
    graph.reconcileReplyTree = async (parentId, markdown, opts) => {
      calls += 1
      if (calls === 1) throw new Error('bridge command timed out')
      return realReconcile(parentId, markdown, opts)
    }
    const engine = engineWith({
      graph,
      delay: async () => {},
      runTask: vi.fn(async () => okRun({resultText: 'the answer'})),
      config: parseConfig({workspaceId: 'ws-test', watchers: [{kind: 'backlinks', name: 'mentions', target: 'claude', settleMs: 0, splitReply: false}]}),
    })

    await engine.tick()
    await engine.drain()

    // First attempt threw; the retry landed the answer; terminal state done.
    expect(calls).toBeGreaterThanOrEqual(2)
    expect(reconciles.at(-1)).toMatchObject({markdown: 'the answer', final: true})
    expect(blocks.get('b-1')?.properties?.[PROPS.status]).toBe('done')
  })
})

describe('splitReply (reply as a block hierarchy)', () => {
  const OUTLINE = '- Top A\n  - Child A1\n- Top B'

  it('splits the final reply (shape outline) in one terminal reconcile, and nudges the run', async () => {
    const {graph, blocks, reconciles} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {content: '[[claude]] reflect'}},
    })
    // mentionConfig defaults splitReply on.
    const runTask = vi.fn(async () => okRun({resultText: OUTLINE}))
    const engine = engineWith({graph, runTask})

    await engine.tick()
    await engine.drain()

    // One terminal reconcile of the reply subtree, split along the outline
    // (shape 'outline'). The app parses + reconciles the tree atomically.
    expect(reconciles).toEqual([
      {parentId: 'b-1', markdown: OUTLINE, replyKey: firstMentionReplyKey, shape: 'outline', final: true},
    ])
    expect(blocks.get('b-1')?.properties?.[PROPS.status]).toBe('done')

    // The run was nudged to author a nested outline (the "prompting" half).
    const prompt = (runTask.mock.calls[0][0] as {prompt: string}).prompt
    expect(prompt).toContain('block hierarchy')
  })

  it('splitReply: false keeps the single-block shape and drops the nudge', async () => {
    const {graph, reconciles} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {content: '[[claude]] reflect'}},
    })
    const runTask = vi.fn(async () => okRun({resultText: OUTLINE}))
    const engine = engineWith({
      config: mentionConfig({watchers: [{kind: 'backlinks', name: 'mentions', target: 'claude', settleMs: 0, splitReply: false}]}),
      graph,
      runTask,
    })

    await engine.tick()
    await engine.drain()

    expect(reconciles).toEqual([
      {parentId: 'b-1', markdown: OUTLINE, replyKey: firstMentionReplyKey, shape: 'block', final: true},
    ])
    const prompt = (runTask.mock.calls[0][0] as {prompt: string}).prompt
    expect(prompt).not.toContain('block hierarchy')
  })

  it('with streamReply + splitReply on: the placeholder is just the first reconcile of the same keyed subtree', async () => {
    const {graph, reconciles} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {content: '[[claude]] reflect'}},
    })
    const runTask = vi.fn(async () => okRun({resultText: OUTLINE}))
    const engine = engineWith({
      config: mentionConfig({watchers: [{kind: 'backlinks', name: 'mentions', target: 'claude', settleMs: 0, streamReply: true}]}),
      graph,
      runTask,
    })

    await engine.tick()
    await engine.drain()

    // Placeholder then the terminal split reconcile — same key + shape, so
    // the streamed placeholder block becomes the reply's first block (no
    // orphaning, no separate rootBlockId dance).
    expect(reconciles).toEqual([
      {parentId: 'b-1', markdown: '💭 Claude is working…', replyKey: firstMentionReplyKey, shape: 'outline', final: false},
      {parentId: 'b-1', markdown: OUTLINE, replyKey: firstMentionReplyKey, shape: 'outline', final: true},
    ])
  })

  it('a failed run does NOT split — the warning goes to a single block', async () => {
    const {graph, reconciles} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {content: '[[claude]] reflect'}},
    })
    const engine = engineWith({
      graph,
      runTask: vi.fn(async () => okRun({ok: false, exitCode: 1, stderr: 'boom', resultText: ''})),
    })

    await engine.tick()
    await engine.drain()

    expect(reconciles).toHaveLength(1)
    expect(reconciles[0].shape).toBe('block')
    expect(reconciles[0].markdown).toContain('⚠️')
  })
})

describe('backlink watcher baseline', () => {
  it('first tick baselines without firing; history never fires, later edits do', async () => {
    const {graph, blocks} = fakeGraph({
      backlinks: [{id: 'b-old'}, {id: 'b-new'}],
      blocks: {
        'b-old': {content: '[[claude]] ancient note', editedAtMs: NOW - 100_000},
        'b-new': {content: '[[claude]] typed after install', editedAtMs: NOW - 100_000},
      },
    })
    const runTask = vi.fn(async () => okRun())
    const state = memoryState([], {armBaselines: false})
    const engine = engineWith({graph, runTask, state})

    // First tick: establish the baseline, fire nothing — pointing a
    // watcher at an established page must not claim its history.
    await engine.tick()
    await engine.drain()
    expect(runTask).not.toHaveBeenCalled()
    expect(state.baselines.get('mentions')).toBe(NOW)

    // Second tick: both blocks predate the baseline — still nothing.
    await engine.tick()
    await engine.drain()
    expect(runTask).not.toHaveBeenCalled()

    // The user now edits one of them: that one (and only that one) fires.
    blocks.get('b-new')!.editedAtMs = NOW
    await engine.tick()
    await engine.drain()
    expect(runTask).toHaveBeenCalledTimes(1)
    expect(blocks.get('b-new')?.properties?.[PROPS.status]).toBe('done')
    expect(blocks.get('b-old')?.properties?.[PROPS.status]).toBeUndefined()
  })
})

describe('backlink watcher baseline (stamp timing)', () => {
  it('stamps the baseline BEFORE the first scan so mid-scan edits still fire', async () => {
    let clock = NOW
    const {graph} = fakeGraph({
      backlinks: [{id: 'b-mid'}],
      // Edited DURING the first scan (after tick start, before the
      // baseline write) — a post-scan stamp would orphan it forever.
      blocks: {'b-mid': {content: '[[claude]] typed mid-scan', editedAtMs: NOW + 500}},
    })
    const innerSources = graph.backlinkSources
    graph.backlinkSources = vi.fn(async (id: string) => {
      clock += 1_000 // the bridge scan takes a while
      return innerSources(id)
    })
    const state = memoryState([], {armBaselines: false})
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph, state, runTask, now: () => clock})

    await engine.tick()
    await engine.drain()
    expect(runTask).not.toHaveBeenCalled()
    expect(state.baselines.get('mentions')).toBe(NOW) // tick start, not post-scan

    await engine.tick()
    await engine.drain()
    expect(runTask).toHaveBeenCalledTimes(1)
  })
})

describe('channel delivery (experimental)', () => {
  const channelConfig = () => parseConfig({
    workspaceId: 'ws-test',
    watchers: [{kind: 'backlinks', name: 'mentions', target: 'claude', settleMs: 0, delivery: 'channel'}],
  })

  it('clears only Stop on a running channel mention so the channel can finish independently', async () => {
    const {graph, blocks, propWrites, cancelClears} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {properties: {
        [PROPS.status]: 'running', [PROPS.updatedAt]: NOW - 1_000, [PROPS.cancel]: NOW,
      }}},
    })
    const deliverToChannel = vi.fn(async () => {})
    const engine = engineWith({graph, deliverToChannel, config: channelConfig()})
    await engine.tick()
    await engine.drain()
    expect(cancelClears).toEqual(['b-1'])
    expect(propWrites).toEqual([])
    expect(blocks.get('b-1')?.properties).toMatchObject({
      [PROPS.cancel]: '', [PROPS.status]: 'running', [PROPS.updatedAt]: NOW - 1_000,
    })
    expect(deliverToChannel).not.toHaveBeenCalled()
  })

  it('delivers a queued channel mention with a Stop before there is a running session to clear it for', async () => {
    const {graph, cancelClears} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {properties: {[PROPS.status]: 'queued', [PROPS.cancel]: NOW}}},
    })
    const deliverToChannel = vi.fn(async () => {})
    const engine = engineWith({graph, deliverToChannel, config: channelConfig()})
    await engine.tick()
    await engine.drain()
    expect(deliverToChannel).toHaveBeenCalledOnce()
    expect(cancelClears).toEqual([])
  })

  it('claims and delivers to the channel instead of spawning; lifecycle left open', async () => {
    const {graph, blocks, reconciles} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {content: '[[claude]] ambient task'}},
    })
    const runTask = vi.fn(async () => okRun())
    const deliverToChannel = vi.fn(async () => {})
    const engine = engineWith({graph, runTask, deliverToChannel, config: channelConfig()})

    await engine.tick()
    await engine.drain()

    expect(runTask).not.toHaveBeenCalled()
    expect(deliverToChannel).toHaveBeenCalledTimes(1)
    const event = deliverToChannel.mock.calls[0][0] as {content: string, meta: Record<string, string>}
    expect(event.meta).toEqual({watcher: 'mentions', block_id: 'b-1', attempt: '1', event_id: 'b-1:1:0'})
    expect(event.content).toContain('close the task out yourself')
    // Daemon only claims; the ambient session finishes the lifecycle.
    expect(blocks.get('b-1')?.properties?.[PROPS.status]).toBe('running')
    expect(reconciles).toHaveLength(0)
  })

  it('defers the task when the channel listener is unreachable', async () => {
    const {graph, blocks} = fakeGraph({
      backlinks: [{id: 'b-1'}],
      blocks: {'b-1': {content: '[[claude]] ambient task'}},
    })
    const engine = engineWith({
      graph,
      deliverToChannel: vi.fn(async () => { throw new Error('connection refused') }),
      config: channelConfig(),
    })

    await engine.tick()
    await engine.drain()

    expect(blocks.get('b-1')?.properties).toMatchObject({
      [PROPS.status]: 'queued', [PROPS.attempts]: 0, [PROPS.retryAfter]: NOW + 30_000,
    })
  })
})

describe('query watcher lifecycle', () => {
  const queryConfig = (overrides: object = {}) => parseConfig({
    workspaceId: 'ws-test',
    watchers: [{kind: 'query', name: 'inbox', sql: 'SELECT id FROM blocks', ...overrides}],
  })

  it('baselines on first tick without firing, then fires only for new ids', async () => {
    const {graph} = fakeGraph()
    const rows = [[{id: 'a'}], [{id: 'a'}, {id: 'b'}]]
    let call = 0
    graph.sqlAll = vi.fn(async () => rows[Math.min(call++, rows.length - 1)])
    const state = memoryState()
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph, runTask, state, config: queryConfig()})

    await engine.tick()   // baseline
    await engine.drain()
    expect(runTask).not.toHaveBeenCalled()

    await engine.tick()   // 'b' is new
    await engine.drain()
    expect(runTask).toHaveBeenCalledTimes(1)
    const prompt = (runTask.mock.calls[0][0] as {prompt: string}).prompt
    expect(prompt).toContain('"id": "b"')
    expect(state.cursors.get('inbox')).toEqual(['a', 'b'])
  })

  it('advances the cursor even when the run fails (no re-bill loop)', async () => {
    const {graph} = fakeGraph()
    graph.sqlAll = vi.fn(async () => [{id: 'a'}])
    const state = memoryState()
    state.cursors.set('inbox', [])
    const runTask = vi.fn(async () => okRun({ok: false, exitCode: 1}))
    const engine = engineWith({graph, runTask, state, config: queryConfig()})

    await engine.tick()
    await engine.drain()
    await engine.tick()
    await engine.drain()

    expect(runTask).toHaveBeenCalledTimes(1)
  })

  it('caps rows per firing and notes the overflow in the prompt', async () => {
    const {graph} = fakeGraph()
    graph.sqlAll = vi.fn(async () => Array.from({length: 5}, (_, index) => ({id: `row-${index}`})))
    const state = memoryState()
    state.cursors.set('inbox', [])
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph, runTask, state, config: queryConfig({maxRowsPerFire: 2})})

    await engine.tick()
    await engine.drain()

    const prompt = (runTask.mock.calls[0][0] as {prompt: string}).prompt
    expect(prompt).toContain('row-0')
    expect(prompt).toContain('row-1')
    expect(prompt).not.toContain('row-2')
    expect(prompt).toContain('3 more new rows omitted')
    // Cursor still covers ALL rows — the omitted ones don't re-fire.
    expect(state.cursors.get('inbox')).toHaveLength(5)
  })

  it('channel delivery: keeps the cursor AND the spend budget when delivery fails', async () => {
    const {graph} = fakeGraph()
    graph.sqlAll = vi.fn(async () => [{id: 'a'}])
    const state = memoryState()
    state.cursors.set('inbox', [])
    const deliverToChannel = vi.fn(async () => { throw new Error('listener down') })
    const engine = engineWith({
      graph,
      deliverToChannel,
      state,
      config: queryConfig({delivery: 'channel'}),
    })

    await engine.tick()
    await engine.drain()
    expect(state.cursors.get('inbox')).toEqual([])   // NOT advanced
    // A failed POST bills nothing — it must not consume runsPerHour,
    // or a down listener drains the whole budget in ten polls.
    expect(state.launches).toHaveLength(0)

    // Listener comes back: the same row fires now, and THAT counts.
    const delivered: unknown[] = []
    const engine2 = engineWith({
      graph,
      deliverToChannel: vi.fn(async event => { delivered.push(event) }),
      state,
      config: queryConfig({delivery: 'channel'}),
    })
    await engine2.tick()
    await engine2.drain()
    expect(delivered).toHaveLength(1)
    expect(state.cursors.get('inbox')).toEqual(['a'])
    expect(state.launches).toHaveLength(1)
  })

  it('refuses an oversized query result instead of firing every tick', async () => {
    const {graph} = fakeGraph()
    graph.sqlAll = vi.fn(async () => Array.from({length: MAX_CURSOR_IDS + 1}, (_, index) => ({id: `r-${index}`})))
    const state = memoryState()
    const runTask = vi.fn(async () => okRun())
    const logs: string[] = []
    const engine = engineWith({graph, runTask, state, config: queryConfig(), log: line => logs.push(line)})

    await engine.tick()
    await engine.drain()
    await engine.tick()
    await engine.drain()

    expect(runTask).not.toHaveBeenCalled()
    expect(state.cursors.has('inbox')).toBe(false)
    expect(logs.some(line => line.includes('rows'))).toBe(true)
  })
})

describe('query row tasks', () => {
  const config = (watcher: object = {}, global: object = {}) => parseConfig({
    workspaceId: 'ws-test',
    ...global,
    watchers: [{
      kind: 'query', name: 'inbox', sql: 'SELECT id FROM blocks', rowTasks: true,
      settleMs: 0, prompt: 'Watcher {{watcherName}} block {{blockId}}\n{{row}}\n{{subtree}}',
      ...watcher,
    }],
  })

  const tick = async (engine: ReturnType<typeof engineWith>) => {
    await engine.tick()
    await engine.drain()
  }

  const oversizedRows = () => Array.from({length: MAX_CURSOR_IDS + 1}, (_, id) => ({id: `overflow-${id}`}))
  const rowTaskKey = JSON.stringify(['ws-test', 'inbox'])

  it('dispatches Ask Agent on a finished row only through the mention watcher', async () => {
    const backlinks: NonNullable<FakeGraphSeed['backlinks']> = []
    const {graph, blocks, propWrites} = fakeGraph({backlinks, blocks: {alpha: {content: 'Original text'}}})
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph, runTask, config: mentionConfig({watchers: [
      config({reply: false}).watchers[0],
      {kind: 'backlinks', name: 'mentions', target: 'claude', settleMs: 0},
    ]})})
    await tick(engine)
    graph.sqlAll = async () => blocks.get('alpha')?.properties?.[PROPS.status] ? [] : [{id: 'alpha'}]
    await tick(engine)
    const block = blocks.get('alpha')!
    expect(block.properties).toMatchObject({[PROPS.watcher]: 'inbox', [PROPS.status]: 'done'})
    expect(runTask).toHaveBeenCalledOnce()

    block.content = 'Corrected text [[claude]]'
    block.properties = {[PROPS.askedAt]: NOW}
    backlinks.push({id: 'alpha'})
    propWrites.length = 0
    await tick(engine)

    expect(runTask).toHaveBeenCalledTimes(2)
    expect(block.properties).toMatchObject({[PROPS.watcher]: 'mentions', [PROPS.status]: 'done'})
    expect(propWrites.filter(write => write.status === 'running')).toHaveLength(1)
  })

  const askHandoffFixture = () => {
    const backlinks: NonNullable<FakeGraphSeed['backlinks']> = []
    const fake = fakeGraph({backlinks, blocks: {alpha: {content: 'Original row text'}}})
    const {graph, blocks} = fake
    const block = blocks.get('alpha')!
    const state = memoryState()
    const clock = {now: NOW}
    const now = () => clock.now
    const log = vi.fn()
    const mentionRun = vi.fn(async () => okRun({sessionId: 'mention-session'}))
    const mentions = engineWith({graph, runTask: mentionRun, now})
    const rowEngine = (runTask: EngineDeps['runTask']) => engineWith({
      graph, state, runTask, now, log, config: config(),
    })
    const showRow = () => {
      graph.sqlAll = async () => block.properties?.[PROPS.status] ? [] : [{id: 'alpha', label: 'saved row'}]
    }
    const ask = () => {
      block.content = 'Ask about this result [[claude]]'
      block.properties = {...block.properties, [PROPS.askedAt]: clock.now}
      block.editedAtMs = clock.now
      backlinks.push({id: block.id})
    }
    return {...fake, block, state, clock, log, mentionRun, mentions, rowEngine, showRow, ask}
  }

  it('leaves an asked claim discovered only by SQL with its current owner', async () => {
    const {graph, block, rowEngine, propWrites, ask} = askHandoffFixture()
    const rowRun = vi.fn(async () => okRun())
    const engine = rowEngine(rowRun)
    await tick(engine)
    block.properties = {[PROPS.status]: 'queued', [PROPS.watcher]: 'inbox', [PROPS.attempts]: 1}
    ask()
    graph.sqlAll = async () => [{id: block.id}]
    await tick(engine)
    expect(propWrites).toEqual([])
    expect(rowRun).not.toHaveBeenCalled()
  })

  it('leaves a saved asked block with an old owner name and no claim available to mentions', async () => {
    const {block, state, rowEngine, propWrites, ask, mentions, mentionRun} = askHandoffFixture()
    await state.setRowTasks(rowTaskKey, {baselineIds: [], baselineMs: NOW, pending: [{id: block.id}]})
    block.properties = {[PROPS.watcher]: 'inbox'}
    ask()
    await tick(rowEngine(vi.fn(async () => okRun())))
    expect(propWrites).toEqual([])
    await tick(mentions)
    expect(mentionRun).toHaveBeenCalledOnce()
  })

  it('retires saved input once an asked block belongs to a different watcher', async () => {
    const {block, state, rowEngine, propWrites, ask} = askHandoffFixture()
    await state.setRowTasks(rowTaskKey, {baselineIds: [], baselineMs: NOW, pending: [{id: block.id}]})
    block.properties = {[PROPS.status]: 'running', [PROPS.watcher]: 'mentions'}
    ask()
    await tick(rowEngine(vi.fn(async () => okRun())))
    expect(propWrites).toEqual([])
    expect((await state.getRowTasks(rowTaskKey))?.pending).toEqual([])
  })

  it('hands a failed row omitted from SQL to a separate mention watcher on the same block', async () => {
    const {graph, block, state, rowEngine, showRow, ask, mentions, mentionRun, reconciles} = askHandoffFixture()
    const rowRun = vi.fn(async () => okRun({ok: false, exitCode: 1, stderr: 'rewrite failed', sessionId: 'row-session'}))
    const rows = rowEngine(rowRun)
    await tick(rows)
    showRow()
    await tick(rows)
    expect(await graph.sqlAll('', [])).toEqual([])
    expect(block.properties).toMatchObject({
      [PROPS.status]: 'queued', [PROPS.watcher]: 'inbox', [PROPS.attempts]: 1, [PROPS.session]: 'row-session',
    })
    expect((await state.getRowTasks(rowTaskKey))?.pending).toEqual([{id: 'alpha', label: 'saved row'}])

    ask()
    await tick(mentions)
    expect(mentionRun).not.toHaveBeenCalled()
    await tick(rows)
    expect(block.properties).toMatchObject({
      [PROPS.status]: 'queued', [PROPS.watcher]: '', [PROPS.attempts]: 0,
      [PROPS.askedAt]: NOW, [PROPS.session]: 'row-session',
    })

    await tick(mentions)
    await tick(rows)
    expect(rowRun).toHaveBeenCalledOnce()
    expect(mentionRun).toHaveBeenCalledOnce()
    expect(block.properties).toMatchObject({
      [PROPS.status]: 'done', [PROPS.watcher]: 'mentions', [PROPS.attempts]: 1, [PROPS.askedAt]: NOW,
    })
    expect((await state.getRowTasks(rowTaskKey))?.pending).toEqual([])
    const replies = reconciles.filter(reply => reply.final)
    expect(replies.map(reply => reply.parentId)).toEqual(['alpha', 'alpha'])
    expect(replies[0].markdown).toContain('rewrite failed')
    expect(replies[1].markdown).toContain('Reply text')
    expect(replies[0].replyKey).not.toBe(replies[1].replyKey)
  })

  it('waits for a stranded running row to become stale before handing off its Ask', async () => {
    const {block, state, clock, rowEngine, ask, mentionRun, mentions} = askHandoffFixture()
    await state.setRowTasks(rowTaskKey, {baselineIds: [], baselineMs: NOW, pending: [{id: 'alpha'}]})
    block.properties = {
      [PROPS.status]: 'running', [PROPS.watcher]: 'inbox', [PROPS.attempts]: 1, [PROPS.updatedAt]: NOW,
    }
    ask()
    const rowRun = vi.fn(async () => okRun())
    await tick(rowEngine(rowRun))
    await tick(mentions)
    expect(block.properties).toMatchObject({[PROPS.status]: 'running', [PROPS.watcher]: 'inbox'})
    expect(mentionRun).not.toHaveBeenCalled()
    expect((await state.getRowTasks(rowTaskKey))?.pending).toEqual([{id: 'alpha'}])

    clock.now += STALE_RUNNING_MS + 1
    await tick(rowEngine(rowRun))
    await tick(mentions)
    expect(rowRun).not.toHaveBeenCalled()
    expect(mentionRun).toHaveBeenCalledOnce()
    expect(block.properties).toMatchObject({
      [PROPS.status]: 'done', [PROPS.watcher]: 'mentions', [PROPS.attempts]: 1, [PROPS.askedAt]: NOW,
    })
  })

  it('lets a live row finish before handing off an Ask made during its run', async () => {
    const {block, clock, rowEngine, showRow, ask, mentionRun, mentions} = askHandoffFixture()
    const rowFinished = Promise.withResolvers<AgentRunResult>()
    const rowStarted = Promise.withResolvers<void>()
    const rowRun = vi.fn(() => {
      rowStarted.resolve()
      return rowFinished.promise
    })
    const rows = rowEngine(rowRun)
    await tick(rows)
    showRow()
    await rows.tick()
    await rowStarted.promise

    try {
      ask()
      // A long live run can outlast the persisted stale-claim window.
      clock.now += STALE_RUNNING_MS + 1
      await rows.tick()
      await tick(mentions)
      expect(mentionRun).not.toHaveBeenCalled()
      expect(block.properties).toMatchObject({[PROPS.status]: 'running', [PROPS.watcher]: 'inbox'})
    } finally {
      rowFinished.resolve(okRun({sessionId: 'row-session'}))
      await rows.drain()
    }
    await tick(rows)
    await tick(mentions)
    expect(rowRun).toHaveBeenCalledOnce()
    expect(mentionRun).toHaveBeenCalledOnce()
    expect(block.properties).toMatchObject({
      [PROPS.status]: 'done', [PROPS.watcher]: 'mentions', [PROPS.attempts]: 1, [PROPS.askedAt]: NOW,
    })
  })

  it.each([
    {change: 'a newer foreign claim', replacement: {
      [PROPS.status]: 'running', [PROPS.watcher]: 'another-watcher', [PROPS.attempts]: 2, [PROPS.askedAt]: NOW,
    }},
    {change: 'a withdrawn Ask', replacement: {
      [PROPS.status]: 'queued', [PROPS.watcher]: 'inbox', [PROPS.attempts]: 1,
    }},
  ])('rechecks the handoff against a fresh block read showing $change', async ({replacement}) => {
    const {graph, block, state, rowEngine, ask, propWrites, log} = askHandoffFixture()
    await state.setRowTasks(rowTaskKey, {baselineIds: [], baselineMs: NOW, pending: [{id: 'alpha'}]})
    block.properties = {[PROPS.status]: 'queued', [PROPS.watcher]: 'inbox', [PROPS.attempts]: 1}
    ask()
    const readBlock = graph.getBlock
    const freshRead = vi.fn(async (id: string) => {
      if (id === block.id) block.properties = {...replacement}
      return readBlock(id)
    })
    graph.getBlock = freshRead

    await tick(rowEngine(vi.fn(async () => okRun())))
    expect(freshRead).toHaveBeenCalledWith('alpha')
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('tick failed'))
    expect(propWrites).toEqual([])
    expect(block.properties).toEqual(replacement)
  })

  it.each([NOW, 0])('drops a saved pending row with Ask Agent timestamp %i before any claim', async askedAt => {
    const seed: FakeGraphSeed = {beingEdited: ['alpha'], blocks: {alpha: {}}}
    const {graph, blocks, propWrites} = fakeGraph(seed)
    const state = memoryState()
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph, state, runTask, config: config()})
    await tick(engine)
    graph.sqlAll = async () => [{id: 'alpha', label: 'saved input'}]
    await tick(engine)
    expect((await state.getRowTasks(rowTaskKey))?.pending).toEqual([{id: 'alpha', label: 'saved input'}])

    graph.sqlAll = async () => []
    blocks.get('alpha')!.properties = {[PROPS.askedAt]: askedAt}
    seed.beingEdited = []
    await tick(engine)
    expect(runTask).not.toHaveBeenCalled()
    expect(propWrites).toEqual([])
    expect((await state.getRowTasks(rowTaskKey))?.pending).toEqual([])
  })

  it.each(['late sync', 'restore'])('skips historical rows surfaced by %s despite their recent edits', async source => {
    const restoring = source === 'restore'
    const old = {id: 'old', workspaceId: 'ws-test', createdAt: NOW - 100_000, editedAtMs: NOW}
    const {graph, blocks, propWrites} = fakeGraph({blocks: {
      ...(restoring ? {old: {...old, deleted: true}} : {}),
      current: {},
    }})
    const runTask = vi.fn(async () => okRun())
    const state = memoryState()
    const deps = {graph, runTask, state, config: config()}
    graph.sqlAll = async () => restoring ? [{id: 'old'}] : []
    await tick(engineWith(deps))
    expect((await state.getRowTasks(rowTaskKey))?.baselineIds).toEqual([])

    blocks.set('old', old)
    graph.sqlAll = async () => [{id: 'old'}, {id: 'current'}]
    await tick(engineWith(deps))

    expect(runTask).toHaveBeenCalledOnce()
    expect(propWrites.filter(write => write.status === 'running').map(write => write.id)).toEqual(['current'])
    expect((await state.getRowTasks(rowTaskKey))?.pending).toEqual([{id: 'current'}])
  })

  it('captures the cutoff before the first SQL scan so rows created while it runs remain eligible', async () => {
    const {graph} = fakeGraph({blocks: {alpha: {createdAt: NOW + 1}}})
    const state = memoryState()
    let now = NOW
    const runTask = vi.fn(async () => okRun())
    const deps = {graph, state, runTask, now: () => now, config: config()}
    graph.sqlAll = async () => {
      now += 1000
      return []
    }
    await tick(engineWith(deps))
    expect(await state.getRowTasks(rowTaskKey)).toEqual({baselineIds: [], baselineMs: NOW, pending: []})

    graph.sqlAll = async () => [{id: 'alpha'}]
    await tick(engineWith(deps))
    expect(runTask).toHaveBeenCalledOnce()
  })

  it.each([
    {label: 'a queued block awaiting its first claim', props: {[PROPS.status]: 'queued'}},
    {label: 'an unclaimed block with a leftover attempt count', props: {[PROPS.attempts]: 1}},
  ])('keeps $label behind the creation cutoff', async ({props}) => {
    const {graph, propWrites} = fakeGraph({blocks: {old: {createdAt: NOW - 1, properties: props}}})
    const state = memoryState()
    const engine = engineWith({graph, state, config: config()})
    await tick(engine)
    graph.sqlAll = async () => [{id: 'old'}]
    await tick(engine)
    expect(propWrites).toEqual([])
    expect((await state.getRowTasks(rowTaskKey))?.pending).toEqual([])
  })

  it('recovers a saved retry of an old block after SQL drops it, but skips an old row without a prior claim', async () => {
    const {graph, blocks, propWrites} = fakeGraph({blocks: {
      retry: {
        createdAt: NOW - 100_000,
        properties: {[PROPS.status]: 'queued', [PROPS.watcher]: 'inbox', [PROPS.attempts]: 1},
      },
      unclaimed: {
        createdAt: NOW - 100_000,
        properties: {[PROPS.status]: 'queued', [PROPS.watcher]: 'inbox', [PROPS.attempts]: 0},
      },
    }})
    const state = memoryState()
    await state.setRowTasks(rowTaskKey, {baselineIds: [], baselineMs: NOW, pending: [{id: 'retry'}, {id: 'unclaimed'}]})
    const runTask = vi.fn(async () => okRun())
    await tick(engineWith({graph, state, runTask, config: config()}))
    expect(runTask).toHaveBeenCalledOnce()
    expect(propWrites.filter(write => write.status === 'running').map(write => write.id)).toEqual(['retry'])
    expect(blocks.get('retry')?.properties).toMatchObject({[PROPS.status]: 'done', [PROPS.attempts]: 2})
  })

  it('preserves a SQL task failure carrying a mention retry request', async () => {
    const failure = {
      [PROPS.status]: 'error', [PROPS.watcher]: 'inbox', [PROPS.attempts]: 3,
      [PROPS.error]: 'Authentication expired', [PROPS.retryAt]: NOW,
    }
    const {graph, blocks} = fakeGraph({blocks: {alpha: {properties: failure}}})
    const state = memoryState()
    await state.setRowTasks(rowTaskKey, {baselineIds: [], baselineMs: NOW, pending: [{id: 'alpha'}]})
    const runTask = vi.fn(async () => okRun())

    await tick(engineWith({graph, state, runTask, config: config({reply: false})}))

    expect(runTask).not.toHaveBeenCalled()
    expect(blocks.get('alpha')?.properties).toEqual(failure)
  })

  it.each([null, undefined])('skips an unclaimed row with creation timestamp %s', async createdAt => {
    const {graph, propWrites} = fakeGraph({blocks: {alpha: {createdAt}}})
    const state = memoryState()
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph, state, runTask, config: config()})
    await tick(engine)
    graph.sqlAll = async () => [{id: 'alpha'}]
    await tick(engine)
    expect(runTask).not.toHaveBeenCalled()
    expect(propWrites).toEqual([])
    expect((await state.getRowTasks(rowTaskKey))?.pending).toEqual([])
  })

  it('bounds retries when a failed row rewrite drops its attempt counter', async () => {
    const {graph, blocks} = fakeGraph({blocks: {alpha: {}}})
    const claimAttempts: unknown[] = []
    const runTask = vi.fn(async () => {
      const props = blocks.get('alpha')!.properties!
      claimAttempts.push(props[PROPS.attempts])
      delete props[PROPS.attempts]
      graph.sqlAll = async () => []
      return okRun({ok: false, exitCode: 1, stderr: 'rewrite failed'})
    })
    const engine = engineWith({graph, runTask, config: config({reply: false})})
    await tick(engine)
    graph.sqlAll = async () => [{id: 'alpha'}]

    for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt++) {
      await tick(engine)
      expect(blocks.get('alpha')?.properties).toMatchObject({[PROPS.status]: 'queued', [PROPS.attempts]: attempt})
    }
    await tick(engine)
    await tick(engine)

    expect(claimAttempts).toEqual(Array.from({length: MAX_ATTEMPTS}, (_, index) => index + 1))
    expect(blocks.get('alpha')?.properties).toMatchObject({
      [PROPS.status]: 'error', [PROPS.attempts]: MAX_ATTEMPTS, [PROPS.error]: expect.stringContaining('rewrite failed'),
    })
  })

  it('waits for an in-bounds initial result to establish the baseline', async () => {
    const {graph, propWrites} = fakeGraph({blocks: {existing: {}}})
    const state = memoryState()
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph, state, runTask, config: config()})
    graph.sqlAll = async () => oversizedRows()
    await tick(engine)
    expect(await state.getRowTasks(rowTaskKey)).toBeNull()
    graph.sqlAll = async () => [{id: 'existing'}]
    await tick(engine)

    expect(await state.getRowTasks(rowTaskKey)).toEqual({baselineIds: ['existing'], baselineMs: NOW, pending: []})
    expect(runTask).not.toHaveBeenCalled()
    expect(propWrites).toEqual([])
  })

  it('takes a separate baseline when enabled over a plain cursor and keeps it across SQL rotation', async () => {
    const {graph, propWrites} = fakeGraph({blocks: {existing: {}, other: {}}})
    const state = memoryState()
    const runTask = vi.fn(async () => okRun())
    await state.setCursor('inbox', ['other'])
    graph.sqlAll = async () => [{id: 'existing'}]
    const deps = {graph, state, runTask, config: config()}
    await tick(engineWith(deps))
    graph.sqlAll = async () => []
    await tick(engineWith(deps))
    graph.sqlAll = async () => [{id: 'existing'}]
    await tick(engineWith(deps))

    expect(runTask).not.toHaveBeenCalled()
    expect(propWrites).toEqual([])
    expect(await state.getRowTasks(rowTaskKey)).toMatchObject({baselineIds: ['existing']})
  })

  it('gives each row its own prompt and outline reply without reading ancestors or memory', async () => {
    const {graph, reconciles, blocks} = fakeGraph({blocks: {
      alpha: {content: 'First subtree'},
      beta: {content: 'Second subtree'},
    }})
    const ancestors = vi.spyOn(graph, 'ancestors')
    const runTask = vi.fn<(options: {prompt: string}) => Promise<AgentRunResult>>(async () => okRun({resultText: '- One\n  - Child'}))
    const state = memoryState()
    const deps = {graph, state, runTask, config: config()}
    const engine = engineWith(deps)
    await tick(engine)
    graph.sqlAll = async () => [{id: 'alpha', label: 'First column'}, {id: 'beta', label: 'Second column'}]
    await tick(engine)

    const prompts = runTask.mock.calls.map(([options]) => options.prompt)
    expect(prompts).toHaveLength(2)
    const first = prompts.find(prompt => prompt.includes('block alpha'))
    const second = prompts.find(prompt => prompt.includes('block beta'))
    expect(first).toContain('"label": "First column"')
    expect(first).toContain('First subtree')
    expect(first).not.toContain('Second column')
    expect(second).toContain('"label": "Second column"')
    expect(second).toContain('Second subtree')
    expect(second).not.toContain('First subtree')
    expect(first).toContain('Watcher inbox')
    expect(reconciles.filter(write => write.final).map(({parentId, shape}) => ({parentId, shape})))
      .toEqual(expect.arrayContaining([{parentId: 'alpha', shape: 'outline'}, {parentId: 'beta', shape: 'outline'}]))
    expect(blocks.get('alpha')?.properties?.[PROPS.status]).toBe('done')
    expect(blocks.get('beta')?.properties?.[PROPS.status]).toBe('done')
    expect(ancestors).not.toHaveBeenCalled()
    expect(graph.ensureMemoryBlock).not.toHaveBeenCalled()
    expect(graph.memoryOutline).not.toHaveBeenCalled()
    expect(graph.memoryEntries).not.toHaveBeenCalled()

    await tick(engineWith(deps))
    expect(runTask).toHaveBeenCalledTimes(2)
  })

  it.each(['returns a failure', 'throws'])('retries a claimed row that %s after SQL removes it', async failure => {
    const {graph, blocks, reconciles} = fakeGraph({blocks: {alpha: {}}})
    let failures = 0
    const runTask = vi.fn(async () => {
      graph.sqlAll = async () => []
      const reason = `failed attempt ${++failures}`
      if (failure === 'throws') throw new Error(reason)
      return okRun({ok: false, exitCode: 1, resultText: '', stderr: reason})
    })
    const deps = {graph, runTask, state: memoryState(), config: config({reply: false})}
    await tick(engineWith(deps))
    graph.sqlAll = async () => [{id: 'alpha'}]
    for (let attempt = 0; attempt <= MAX_ATTEMPTS; attempt++) await tick(engineWith(deps))

    expect(runTask).toHaveBeenCalledTimes(MAX_ATTEMPTS)
    expect(blocks.get('alpha')?.properties).toMatchObject({
      [PROPS.status]: 'error', [PROPS.attempts]: MAX_ATTEMPTS,
      [PROPS.error]: expect.stringContaining(`failed attempt ${MAX_ATTEMPTS}`),
    })
    expect(reconciles).toEqual([])
  })

  it.each([
    {result: 'drops the row', rows: () => []},
    {result: 'changes the row columns', rows: () => [{id: 'beta', tag: 'replacement'}]},
    {result: 'exceeds the row bound', rows: oversizedRows},
  ])('resumes a budget-deferred row with its original columns when SQL $result', async ({rows}) => {
    const {graph, blocks, reconciles} = fakeGraph({blocks: {alpha: {}, beta: {}}})
    let now = NOW
    const runTask = vi.fn<(options: {prompt: string}) => Promise<AgentRunResult>>(async () => okRun())
    const deps = {
      graph, runTask, state: memoryState(), now: () => now,
      config: config({reply: false}, {runsPerHour: 1}),
    }
    await tick(engineWith(deps))
    graph.sqlAll = async () => [{id: 'alpha', tag: 'first'}, {id: 'beta', tag: 'original'}]
    await tick(engineWith(deps))
    expect(runTask).toHaveBeenCalledTimes(1)
    expect(runTask.mock.calls[0][0].prompt).toContain('"tag": "first"')
    graph.sqlAll = async () => rows()
    await tick(engineWith(deps))
    expect(runTask).toHaveBeenCalledTimes(1)
    now += 60 * 60_000 + 1
    await tick(engineWith(deps))

    expect(runTask).toHaveBeenCalledTimes(2)
    expect(runTask.mock.calls[1][0].prompt).toContain('"tag": "original"')
    expect(blocks.get('beta')?.properties?.[PROPS.status]).toBe('done')
    expect(reconciles).toEqual([])
  })

  it('leaves a row unclaimed while the only worker is occupied', async () => {
    const {graph, propWrites} = fakeGraph({blocks: {'session:one': {}, beta: {}}})
    const runGate = Promise.withResolvers<void>()
    const runTask = vi.fn(async () => {
      await runGate.promise
      return okRun()
    })
    const engine = engineWith({graph, runTask, config: config({}, {maxConcurrent: 1})})
    await tick(engine)
    graph.sqlAll = async () => [{id: 'session:one'}, {id: 'beta'}]
    const running = engine.tick()
    try {
      await vi.waitFor(() => expect(runTask).toHaveBeenCalledOnce())
      await running
      expect(propWrites.filter(write => write.status === 'running').map(write => write.id)).toEqual(['session:one'])
    } finally {
      runGate.resolve()
      await running
      await engine.drain()
    }
    await tick(engine)
    expect(propWrites.filter(write => write.status === 'running').map(write => write.id)).toEqual(['session:one', 'beta'])
  })

  it('honors the edit hold and settle window when retrying a stale claim created before the baseline', async () => {
    const seed: FakeGraphSeed = {beingEdited: ['alpha'], blocks: {alpha: {
      createdAt: NOW - STALE_RUNNING_MS - 1,
      properties: {[PROPS.status]: 'running', [PROPS.updatedAt]: NOW - STALE_RUNNING_MS - 1, [PROPS.attempts]: 1},
    }}}
    const {graph, blocks} = fakeGraph(seed)
    let now = NOW
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph, runTask, now: () => now, config: config({editHoldMs: 30_000, settleMs: 1000})})
    await tick(engine)
    graph.sqlAll = async () => [{id: 'alpha'}]
    now += 1000
    await tick(engine)
    expect(runTask).not.toHaveBeenCalled()

    seed.beingEdited = []
    blocks.get('alpha')!.editedAtMs = now
    await tick(engine)
    expect(runTask).not.toHaveBeenCalled()

    now += 1000
    await tick(engine)
    expect(runTask).toHaveBeenCalledOnce()
    expect(blocks.get('alpha')?.properties?.[PROPS.attempts]).toBe(2)
  })

  it('leaves fresh claims alone, parks stale exhausted claims, and never retries cancellation', async () => {
    const {graph, blocks, propWrites, reconciles} = fakeGraph({blocks: {
      fresh: {properties: {[PROPS.status]: 'running', [PROPS.updatedAt]: NOW, [PROPS.attempts]: 1}},
      exhausted: {properties: {[PROPS.status]: 'running', [PROPS.updatedAt]: NOW - STALE_RUNNING_MS - 1, [PROPS.attempts]: MAX_ATTEMPTS}},
      cancelled: {properties: {[PROPS.status]: 'error', [PROPS.error]: 'cancelled', [PROPS.attempts]: 1}},
    }})
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph, runTask, config: config({reply: false})})
    await tick(engine)
    graph.sqlAll = async () => [{id: 'fresh'}, {id: 'exhausted'}, {id: 'cancelled'}]
    await tick(engine)

    expect(runTask).not.toHaveBeenCalled()
    expect(propWrites.map(({id, status}) => ({id, status}))).toEqual([{id: 'exhausted', status: 'error'}])
    expect(blocks.get('exhausted')?.properties?.[PROPS.error]).toContain(String(MAX_ATTEMPTS))
    expect(reconciles).toEqual([])
  })

  it('aborts an active row when stopped and leaves it cancelled across restart', async () => {
    const {graph, blocks, reconciles} = fakeGraph({blocks: {alpha: {}}})
    const runGate = Promise.withResolvers<void>()
    const runTask = vi.fn(async ({signal}: {signal?: AbortSignal}) => {
      signal?.addEventListener('abort', () => runGate.resolve(), {once: true})
      await runGate.promise
      return okRun({ok: false, exitCode: null, resultText: ''})
    })
    const deps = {graph, runTask, state: memoryState(), config: config({reply: false})}
    const engine = engineWith(deps)
    await tick(engine)
    graph.sqlAll = async () => [{id: 'alpha'}]
    const running = engine.tick()
    await vi.waitFor(() => expect(runTask).toHaveBeenCalledOnce())

    const source = blocks.get('alpha')!
    source.properties = {...source.properties, [PROPS.cancel]: NOW}
    try {
      await engine.tick()
      expect(runTask.mock.calls[0][0].signal?.aborted).toBe(true)
    } finally {
      runGate.resolve()
      await running
      await engine.drain()
    }
    expect(blocks.get('alpha')?.properties).toMatchObject({
      [PROPS.status]: 'error', [PROPS.error]: 'cancelled', [PROPS.cancel]: '',
    })
    await tick(engineWith(deps))
    expect(runTask).toHaveBeenCalledOnce()
    expect(reconciles).toEqual([])
  })

  it('retains a row whose terminal write failed after its claim removed it from SQL', async () => {
    const {graph, blocks} = fakeGraph({blocks: {alpha: {}}})
    let now = NOW
    let bridgeDown = true
    const setTaskProps = graph.setTaskProps
    graph.setTaskProps = async (id, props) => {
      if (props.status === 'running') graph.sqlAll = async () => []
      if (props.status !== 'running' && bridgeDown) throw new Error('bridge down')
      await setTaskProps(id, props)
    }
    const runTask = vi.fn(async () => okRun())
    const deps = {graph, runTask, state: memoryState(), now: () => now, config: config({reply: false})}
    await tick(engineWith(deps))
    graph.sqlAll = async () => [{id: 'alpha'}]
    await tick(engineWith(deps))
    expect(runTask).toHaveBeenCalledOnce()
    expect(blocks.get('alpha')?.properties?.[PROPS.status]).toBe('running')

    bridgeDown = false
    now += STALE_RUNNING_MS + 1
    await tick(engineWith(deps))

    expect(blocks.get('alpha')?.properties?.[PROPS.status]).toBe('done')
  })

  it('bounds retries when verification fails after the claim is written', async () => {
    const {graph, blocks, propWrites} = fakeGraph({blocks: {alpha: {}}})
    const getBlock = graph.getBlock
    graph.getBlock = async id => {
      const block = await getBlock(id)
      if (block?.properties?.[PROPS.status] === 'running') throw new Error('claim read failed')
      return block
    }
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph, runTask, config: config({reply: false})})
    await tick(engine)
    graph.sqlAll = async () => [{id: 'alpha'}]
    for (let attempt = 0; attempt <= MAX_ATTEMPTS; attempt++) await tick(engine)

    expect(runTask).not.toHaveBeenCalled()
    expect(propWrites.filter(write => write.status === 'running')).toHaveLength(MAX_ATTEMPTS)
    expect(blocks.get('alpha')?.properties).toMatchObject({
      [PROPS.status]: 'error', [PROPS.attempts]: MAX_ATTEMPTS, [PROPS.error]: 'claim read failed',
    })
  })

  it('finishes a successful attempt when its first done write fails', async () => {
    const {graph, blocks} = fakeGraph({blocks: {alpha: {}}})
    const setTaskProps = graph.setTaskProps
    let doneWrites = 0
    graph.setTaskProps = async (id, props) => {
      if (props.status === 'done' && ++doneWrites === 1) throw new Error('bridge timed out')
      await setTaskProps(id, props)
    }
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph, runTask, config: config({reply: false})})
    await tick(engine)
    graph.sqlAll = async () => [{id: 'alpha'}]
    await tick(engine)
    await tick(engine)

    expect(runTask).toHaveBeenCalledOnce()
    expect(blocks.get('alpha')?.properties).toMatchObject({[PROPS.status]: 'done', [PROPS.attempts]: 1})
  })

  it('lets each watcher claim only rows without an owner or rows it owns', async () => {
    const running = {[PROPS.status]: 'running', [PROPS.updatedAt]: NOW - STALE_RUNNING_MS - 1, [PROPS.attempts]: 1}
    const {graph, propWrites} = fakeGraph({
      backlinks: [{id: 'query-owned'}],
      blocks: {
        'query-owned': {properties: {...running, [PROPS.watcher]: 'inbox'}},
        'foreign-queued': {properties: {[PROPS.status]: 'queued', [PROPS.watcher]: 'different'}},
        'foreign-running': {properties: {...running, [PROPS.watcher]: 'different'}},
      },
    })
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({
      graph, runTask, config: parseConfig({
        workspaceId: 'ws-test',
        watchers: [{kind: 'backlinks', name: 'mentions', target: 'claude', settleMs: 0}, config().watchers[0]],
      }),
    })
    await tick(engine)
    expect(runTask).not.toHaveBeenCalled()
    graph.sqlAll = async () => [{id: 'query-owned'}, {id: 'foreign-queued'}, {id: 'foreign-running'}]
    await tick(engine)

    expect(runTask).toHaveBeenCalledOnce()
    expect(propWrites.map(({id, status}) => ({id, status}))).toEqual([
      {id: 'query-owned', status: 'running'}, {id: 'query-owned', status: 'done'},
    ])
  })

  it.each([
    {change: 'ID', patch: {id: 'different'}},
    {change: 'workspace', patch: {workspaceId: 'ws-other'}},
    {change: 'watcher ownership', patch: {properties: {[PROPS.status]: 'queued', [PROPS.watcher]: 'different'}}},
    {change: 'Ask Agent timestamp', patch: {properties: {[PROPS.askedAt]: 0}}},
    {change: 'pre-baseline creation time', patch: {createdAt: NOW - 1}},
    {change: 'missing creation time', patch: {createdAt: undefined}},
  ])('backs off when the pre-claim read reports $change', async ({patch}) => {
    const {graph, propWrites} = fakeGraph({blocks: {alpha: {}}})
    const getBlock = graph.getBlock
    graph.getBlock = async id => {
      const block = await getBlock(id)
      return block ? {...block, ...patch} : null
    }
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph, runTask, config: config()})
    await tick(engine)
    graph.sqlAll = async () => [{id: 'alpha'}]
    await tick(engine)

    expect(runTask).not.toHaveBeenCalled()
    expect(propWrites).toEqual([])
  })

  it('retains only unfinished task inputs and releases their columns once they finish', async () => {
    const {graph, blocks} = fakeGraph({blocks: {
      done: {properties: {[PROPS.status]: 'done'}},
      error: {properties: {[PROPS.status]: 'error'}},
      reply: {properties: {[PROPS.reply]: true}},
      foreign: {properties: {[PROPS.watcher]: 'other', [PROPS.status]: 'queued'}},
      active: {},
    }})
    const state = memoryState()
    const editing = vi.spyOn(graph, 'beingEditedBlocks')
    const engine = engineWith({graph, state, config: config()})
    await tick(engine)
    graph.sqlAll = async () => [...blocks.keys()].map(id => ({id}))
    await tick(engine)
    const key = JSON.stringify(['ws-test', 'inbox'])
    expect((await state.getRowTasks(key))?.pending).toEqual([{id: 'active'}])
    editing.mockClear()
    await tick(engine)
    expect((await state.getRowTasks(key))?.pending).toEqual([])
    expect(editing).not.toHaveBeenCalled()
  })

  it('replaces a finished pending input with a newly held one of the same queue length', async () => {
    const {graph, blocks} = fakeGraph({beingEdited: ['alpha', 'beta'], blocks: {alpha: {}, beta: {}}})
    const state = memoryState()
    const engine = engineWith({graph, state, config: config()})
    await tick(engine)
    graph.sqlAll = async () => [{id: 'alpha'}]
    await tick(engine)
    blocks.get('alpha')!.properties = {[PROPS.status]: 'done'}
    graph.sqlAll = async () => [{id: 'beta'}]
    await tick(engine)
    expect((await state.getRowTasks(JSON.stringify(['ws-test', 'inbox'])))?.pending).toEqual([{id: 'beta'}])
  })

  it('accepts an unclaimed row whose previous watcher name remains', async () => {
    const {graph, blocks} = fakeGraph({blocks: {alpha: {properties: {[PROPS.watcher]: 'previous'}}}})
    const engine = engineWith({graph, config: config()})
    await tick(engine)
    graph.sqlAll = async () => [{id: 'alpha'}]
    await tick(engine)
    expect(blocks.get('alpha')?.properties).toMatchObject({[PROPS.watcher]: 'inbox', [PROPS.status]: 'done'})
  })

  it('leaves another watcher’s cancel request for its own scan', async () => {
    const {graph, cancelClears} = fakeGraph({
      backlinks: [{id: 'alpha'}],
      blocks: {alpha: {properties: {[PROPS.status]: 'running', [PROPS.watcher]: 'other', [PROPS.cancel]: true}}},
    })
    await tick(engineWith({graph}))
    expect(cancelClears).toEqual([])
  })

  it('parks a successful run if its reply cannot be delivered without repeating its edits', async () => {
    const {graph, blocks} = fakeGraph({blocks: {alpha: {}}})
    graph.reconcileReplyTree = async () => { throw new Error('reply unavailable') }
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph, runTask, config: config()})
    await tick(engine)
    graph.sqlAll = async () => [{id: 'alpha'}]
    await tick(engine)
    await tick(engine)
    expect(runTask).toHaveBeenCalledOnce()
    expect(blocks.get('alpha')?.properties).toMatchObject({[PROPS.status]: 'error', [PROPS.error]: 'reply unavailable'})
  })

  it('requires an existing live block in the configured workspace before any task writes', async () => {
    const stale = {[PROPS.status]: 'running', [PROPS.updatedAt]: NOW - STALE_RUNNING_MS - 1, [PROPS.attempts]: MAX_ATTEMPTS}
    const {graph, propWrites, cancelClears} = fakeGraph({blocks: {
      finished: {properties: {[PROPS.status]: 'done'}},
      deleted: {deleted: true, properties: stale},
      foreign: {workspaceId: 'ws-other', properties: {...stale, [PROPS.cancel]: true}},
    }})
    const views = vi.spyOn(graph, 'blockViews')
    const log = vi.fn()
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph, runTask, log, config: config()})
    await tick(engine)
    graph.sqlAll = async () => [{id: 'finished'}, {id: 'missing'}, {id: 'deleted'}, {id: 'foreign'}, {id: 123}, {title: 'no id'}]
    await tick(engine)

    expect(views.mock.calls).toEqual(expect.arrayContaining([
      [expect.arrayContaining(['missing', 'deleted', 'foreign']), 'ws-test'],
    ]))
    expect(runTask).not.toHaveBeenCalled()
    expect(propWrites).toEqual([])
    expect(cancelClears).toEqual([])
    for (const id of ['missing', 'deleted', 'foreign']) {
      expect(log).toHaveBeenCalledWith(expect.stringContaining(`skipped ${id}: no live block`))
    }
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('tick failed'))
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('skipped finished'))
  })

  it('baselines on the first successful SQL read after discovery fails', async () => {
    const {graph, propWrites} = fakeGraph({blocks: {existing: {}, later: {}}})
    const state = memoryState()
    const runTask = vi.fn(async () => okRun())
    const engine = engineWith({graph, state, runTask, config: config()})

    graph.sqlAll = async () => { throw new Error('query unavailable') }
    await tick(engine)
    expect(await state.getRowTasks(rowTaskKey)).toBeNull()

    graph.sqlAll = async () => [{id: 'existing'}]
    await tick(engine)
    expect(await state.getRowTasks(rowTaskKey)).toEqual({baselineIds: ['existing'], baselineMs: NOW, pending: []})
    expect(runTask).not.toHaveBeenCalled()

    graph.sqlAll = async () => [{id: 'existing'}, {id: 'later'}]
    await tick(engine)
    expect(runTask).toHaveBeenCalledOnce()
    expect(propWrites.map(write => write.id)).toEqual(['later', 'later'])
  })

  it('resumes a saved row when discovery SQL fails', async () => {
    const seed: FakeGraphSeed = {beingEdited: ['alpha'], blocks: {alpha: {}}}
    const {graph, blocks} = fakeGraph(seed)
    const state = memoryState()
    const runTask = vi.fn<(options: {prompt: string}) => Promise<AgentRunResult>>(async () => okRun())
    const deps = {graph, state, runTask, config: config()}
    await tick(engineWith(deps))
    graph.sqlAll = async () => [{id: 'alpha', label: 'saved input'}]
    await tick(engineWith(deps))
    expect(await state.getRowTasks(rowTaskKey)).toMatchObject({pending: [{id: 'alpha', label: 'saved input'}]})
    expect(runTask).not.toHaveBeenCalled()

    seed.beingEdited = []
    graph.sqlAll = async () => { throw new Error('query unavailable') }
    await tick(engineWith(deps))

    expect(runTask).toHaveBeenCalledOnce()
    expect(runTask.mock.calls[0][0].prompt).toContain('saved input')
    expect(blocks.get('alpha')?.properties?.[PROPS.status]).toBe('done')
  })

  it.each(['running', 'queued'])('parks a saved %s row with Stop after restart even when SQL omits it', async status => {
    const {graph, blocks, reconciles, cancelClears} = fakeGraph({blocks: {alpha: {properties: {
      [PROPS.status]: status, [PROPS.watcher]: 'inbox', [PROPS.attempts]: 1,
      [PROPS.updatedAt]: NOW, [PROPS.cancel]: NOW,
    }}}})
    const state = memoryState()
    await state.setRowTasks(rowTaskKey, {baselineIds: [], baselineMs: NOW, pending: [{id: 'alpha'}]})
    const runTask = vi.fn(async () => okRun())
    const deps = {graph, state, runTask, config: config({reply: false})}
    await tick(engineWith(deps))
    await tick(engineWith(deps))

    expect(runTask).not.toHaveBeenCalled()
    expect(blocks.get('alpha')?.properties).toMatchObject({
      [PROPS.status]: 'error', [PROPS.error]: 'cancelled', [PROPS.cancel]: '', [PROPS.attempts]: 1,
    })
    expect(await state.getRowTasks(rowTaskKey)).toMatchObject({pending: []})
    expect(cancelClears).toEqual([])
    expect(reconciles).toEqual([])
  })

  it.each([
    {change: 'completion', props: {[PROPS.status]: 'done'}},
    {change: 'a withdrawn Stop', props: {[PROPS.cancel]: ''}},
    {change: 'an Ask for a mention watcher', props: {[PROPS.askedAt]: NOW}},
  ])('leaves the row alone when the fresh Stop read shows $change', async ({props}) => {
    const {graph, blocks, reconciles, propWrites, cancelClears} = fakeGraph({blocks: {alpha: {properties: {
      [PROPS.status]: 'running', [PROPS.watcher]: 'inbox', [PROPS.attempts]: 1,
      [PROPS.updatedAt]: NOW, [PROPS.cancel]: NOW,
    }}}})
    const state = memoryState()
    await state.setRowTasks(rowTaskKey, {baselineIds: [], baselineMs: NOW, pending: [{id: 'alpha'}]})
    const getBlock = graph.getBlock
    graph.getBlock = async id => {
      const block = await getBlock(id)
      if (block) block.properties = {...block.properties, ...props}
      return block
    }
    const runTask = vi.fn(async () => okRun())
    await tick(engineWith({graph, state, runTask, config: config()}))

    expect(blocks.get('alpha')?.properties).toMatchObject(props)
    expect(runTask).not.toHaveBeenCalled()
    expect(propWrites).toEqual([])
    expect(cancelClears).toEqual([])
    expect(reconciles).toEqual([])
  })

  it.each(['returns a failure', 'throws'])('honors Stop stored before the sweep when the runner %s', async outcome => {
    const {graph, blocks, reconciles} = fakeGraph({blocks: {alpha: {}}})
    const state = memoryState()
    const runTask = vi.fn(async ({signal}: {signal?: AbortSignal}) => {
      expect(signal?.aborted).toBe(false)
      const block = blocks.get('alpha')!
      block.properties = {...block.properties, [PROPS.cancel]: NOW}
      graph.sqlAll = async () => []
      if (outcome === 'throws') throw new Error('runner failed')
      return okRun({ok: false, exitCode: 1, stderr: 'runner failed'})
    })
    const deps = {graph, state, runTask, config: config({reply: false})}
    await tick(engineWith(deps))
    graph.sqlAll = async () => [{id: 'alpha'}]
    await tick(engineWith(deps))

    expect(blocks.get('alpha')?.properties?.[PROPS.cancel]).toBe(NOW)
    await tick(engineWith(deps))
    expect(blocks.get('alpha')?.properties).toMatchObject({
      [PROPS.status]: 'error', [PROPS.error]: 'cancelled', [PROPS.cancel]: '', [PROPS.attempts]: 1,
    })
    await tick(engineWith(deps))
    expect(runTask).toHaveBeenCalledOnce()
    expect(reconciles).toEqual([])
  })

  it.each(['row', 'mention'])('refunds the launch budget when a %s claim write fails before committing', async kind => {
    const backlinks: NonNullable<FakeGraphSeed['backlinks']> = []
    const {graph, blocks, propWrites, reconciles} = fakeGraph({backlinks, blocks: {alpha: {content: '[[claude]] continue'}}})
    const setTaskProps = graph.setTaskProps
    let failClaim = true
    graph.setTaskProps = async (id, update) => {
      if (failClaim && update.status === 'running') throw new Error('bridge unavailable')
      await setTaskProps(id, update)
    }
    const runTask = vi.fn(async () => okRun())
    const state = memoryState()
    const budget = {runsPerHour: 1}
    const engine = engineWith({graph, state, runTask, config: kind === 'row' ? config({}, budget) : mentionConfig(budget)})
    await tick(engine)
    backlinks.push({id: 'alpha'})
    graph.sqlAll = async () => [{id: 'alpha'}]
    await tick(engine)

    expect(propWrites).toEqual([])
    expect(reconciles).toEqual([])
    expect(runTask).not.toHaveBeenCalled()
    expect(await state.getLaunchTimes()).toEqual([])

    failClaim = false
    await tick(engine)
    expect(runTask).toHaveBeenCalledOnce()
    expect(blocks.get('alpha')?.properties).toMatchObject({[PROPS.status]: 'done', [PROPS.attempts]: 1})
  })
})

/** The in-memory doubles the engine tests drive `createEngine` with. */
import {vi} from 'vitest'
import {createEngine, type EngineDeps} from '../src/engine'
import {parseConfig, PROPS} from '../src/config'
import type {CommentThreadView} from '@knowledge-medium/agent-cli/protocol'
import type {BlockData, Graph, ReplyWriter} from '../src/graph'
import type {AgentRunResult} from '../src/runner'
import type {RowTaskState, StateStore} from '../src/state'
import type {MemoryEntry} from '../src/memory'

export const NOW = 1_800_000_000_000

/** Session ids by role. UUIDs, since only those are resumed. */
export const SESSIONS = {
  default: '5e551011-0000-4000-8000-000000000001',
  live: '5e551011-0000-4000-8000-000000000002',
  parent: '5e551011-0000-4000-8000-000000000003',
  prior: '5e551011-0000-4000-8000-000000000004',
  root: '5e551011-0000-4000-8000-000000000005',
  thread: '5e551011-0000-4000-8000-000000000006',
  codexRoot: '5e551011-0000-4000-8000-000000000007',
  shared: '5e551011-0000-4000-8000-000000000008',
  failed: '5e551011-0000-4000-8000-000000000009',
}

export interface FakeGraphSeed {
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
export const fakeGraph = (seed: FakeGraphSeed = {}) => {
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
        ...(args.session !== undefined && args.session !== null ? {[PROPS.session]: args.session} : {}),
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

export const memoryState = (
  seedLaunchTimes: number[] = [],
  opts: {armBaselines?: boolean} = {},
): StateStore & {cursors: Map<string, string[]>, baselines: Map<string, number>, launches: number[]} => {
  const cursors = new Map<string, string[]>()
  const baselines = new Map<string, number>()
  const rowTasks = new Map<string, RowTaskState>()
  // Armed (epoch-0) baseline by default so most tests exercise the
  // post-baseline lifecycle; {armBaselines: false} tests establishment.
  const armed = opts.armBaselines ?? true
  const store = {
    cursors,
    baselines,
    launches: [...seedLaunchTimes],
    getRowTasks: async (name: string) => structuredClone(rowTasks.get(name) ?? null),
    setRowTasks: async (name: string, snapshot: RowTaskState) => {
      rowTasks.set(name, structuredClone(snapshot))
    },
    getCursor: async (name: string) => cursors.get(name) ?? null,
    setCursor: async (name: string, ids: string[]) => { cursors.set(name, ids) },
    getBaseline: async (name: string) => baselines.get(name) ?? (armed ? 0 : null),
    setBaseline: async (name: string, ms: number) => { baselines.set(name, ms) },
    getLaunchTimes: async () => [...store.launches],
    setLaunchTimes: async (times: number[]) => { store.launches = times },
  }
  return store
}

export const okRun = (overrides: Partial<AgentRunResult> = {}): AgentRunResult => ({
  ok: true, resultText: 'Reply text', failureText: '', sessionId: SESSIONS.default, exitCode: 0, timedOut: false, stderr: '', raw: {}, usage: null,
  ...overrides,
})

export const mentionConfig = (overrides: object = {}) => parseConfig({
    workspaceId: 'ws-test',
  watchers: [{kind: 'backlinks', name: 'mentions', target: 'claude', settleMs: 0}],
  ...overrides,
})

export const engineWith = (deps: Partial<EngineDeps> & {graph: Graph & ReplyWriter}) =>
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

/**
 * Watcher decision logic — pure functions deciding WHICH graph events
 * become tasks. The graph itself is the source of truth for backlink
 * watchers (a source block without our status property is pending), so
 * a daemon restart re-derives the queue instead of trusting a cache.
 */
import { MAX_RUN_TIMEOUT_MS, PROPS } from './config.js'

/** The slice of a block the pending-decision needs. */
export interface BlockView {
  id: string
  content?: string
  properties?: Record<string, unknown>
  parentId?: string | null
  /** Last user edit (ms) — gates the settle and the edit hold before claiming. */
  editedAtMs?: number | null
}

export interface PendingDecision {
  pending: boolean
  reason:
    | 'pending'
    | 'already-processed'
    | 'is-reply'
    | 'still-typing'
    | 'being-edited'
    | 'stale-running'
    | 'attempts-exhausted'
    | 'pre-baseline'
    /** Deferred, but still inside its `agent:retry-after` window. */
    | 'retry-waiting'
}

const prop = (block: BlockView | undefined, key: string): unknown =>
  block?.properties?.[key]

export const isTerminalTask = (source: BlockView): boolean => {
  const status = prop(source, PROPS.status)
  return Boolean(prop(source, PROPS.reply)) || status === 'done' || status === 'error'
}

export const taskAttempts = (block: BlockView | undefined): number => {
  const value = prop(block, PROPS.attempts)
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

/** `running` entries older than this are treated as crashed-mid-run and
 *  re-queued on the next sweep. The daemon is the only writer of these
 *  properties, so a long-stale `running` can only mean a dead run: the
 *  window outlasts the longest allowed run plus its kill and final write. */
// A stale row retry reads any partial edits the abandoned run left in its subtree.
export const STALE_RUNNING_MS = MAX_RUN_TIMEOUT_MS + 5 * 60_000

export const hasFreshRunningClaim = (source: BlockView, nowMs: number): boolean => {
  const updatedAt = prop(source, PROPS.updatedAt)
  return prop(source, PROPS.status) === 'running' && typeof updatedAt === 'number' && nowMs - updatedAt < STALE_RUNNING_MS
}

/** A task is re-claimed at most this many times before it's parked as
 *  `error` — caps the requeue loop (and its bill) when something keeps
 *  crashing or the ambient channel session keeps dropping the event. */
export const MAX_ATTEMPTS = 3

/** An ask is a "go" for the text it was made with: the ask's own write and the
 *  editor's commit of the same text land within this of its stamp. A later
 *  edit means the user went on writing, so the ask stops overriding the hold. */
export const ASK_COVERS_EDIT_MS = 1_000

/** When a task a retryable infrastructure failure deferred may run again
 *  (epoch ms); 0 when it is not deferred. */
export const deferredUntil = (source: BlockView): number => {
  const stamp = prop(source, PROPS.retryAfter)
  return prop(source, PROPS.status) === 'queued' && typeof stamp === 'number' && Number.isFinite(stamp) && stamp > 0 ? stamp : 0
}

export const retryRequestedAt = (source: BlockView): number => {
  const stamp = prop(source, PROPS.retryAt)
  return typeof stamp === 'number' && Number.isFinite(stamp) ? stamp : 0
}

const requestCoversLatestEdit = (source: BlockView): boolean => {
  const retryAt = retryRequestedAt(source)
  const requestedAt = retryAt > 0 ? retryAt : prop(source, PROPS.askedAt)
  return typeof requestedAt === 'number'
    && (source.editedAtMs ?? Number.POSITIVE_INFINITY) <= requestedAt + ASK_COVERS_EDIT_MS
}

export interface PendingArgs {
  source: BlockView
  nowMs: number
  /** Minimum time since the last user edit before claiming. */
  settleMs?: number
  /** When the block is open in an editor on some client: that editor's
   *  latest write to its ui-state row. null/undefined = not being edited. */
  editingActiveAtMs?: number | null
  /** How long a block open in an editor is held once neither its text nor
   *  its editor has moved. */
  editHoldMs?: number
  /** Watcher's first-tick timestamp: unclaimed blocks last edited before
   *  it are pre-existing content, never tasks. null/undefined = no gate. */
  baselineMs?: number | null
}

/**
 * Should this backlink source become a task?
 * - never trigger on daemon-authored replies (`agent:reply`). Mentions
 *   NESTED under a reply are user-authored follow-ups and DO fire — loop
 *   safety comes from replies themselves being marked plus the MCP write
 *   tools refusing watcher-target links/ids, not from a blanket subtree ban;
 * - re-fire a `queued` task once its `agent:retry-after` is due. That's the
 *   deferral state a retryable infrastructure failure leaves behind, so it
 *   is pending-with-a-clock, NOT processed;
 * - skip anything already claimed, except a stale `running` (crashed or
 *   dropped run) which re-queues until MAX_ATTEMPTS, then parks;
 * - skip unclaimed blocks that predate the watcher baseline — pointing a
 *   watcher at an established page must not claim (and bill) its history;
 * - hold a block open in an editor until the cap since the text or the editor
 *   last moved, unless the user asked about the text as it stands;
 * - wait out the settle window so an edit's last write isn't missed.
 */
export const decidePending = ({source, nowMs, settleMs = 0, editingActiveAtMs = null, editHoldMs = 0, baselineMs}: PendingArgs): PendingDecision => {
  const status = prop(source, PROPS.status)
  if (prop(source, PROPS.reply)) return {pending: false, reason: 'is-reply'}
  if (status === 'done' || (status === 'error' && retryRequestedAt(source) <= 0)) {
    return {pending: false, reason: 'already-processed'}
  }
  if (hasFreshRunningClaim(source, nowMs)) return {pending: false, reason: 'already-processed'}
  if (status === 'running' && taskAttempts(source) >= MAX_ATTEMPTS) return {pending: false, reason: 'attempts-exhausted'}
  // A deferral waits out its clock unless a person asked for it now.
  if (deferredUntil(source) > nowMs && retryRequestedAt(source) <= 0) {
    return {pending: false, reason: 'retry-waiting'}
  }
  // `queued` is seen-but-unclaimed: it goes through every gate below.

  // Baseline gate only for UNCLAIMED blocks (a claim implies the block
  // already passed it). Unknown edit time counts as old: every real row
  // carries updated_at, and firing on "can't tell" is the direction
  // that claims — and bills — a page's entire history.
  if (status !== 'running' && typeof baselineMs === 'number'
    && !(typeof source.editedAtMs === 'number' && source.editedAtMs >= baselineMs)) {
    return {pending: false, reason: 'pre-baseline'}
  }

  const editedAgoMs = typeof source.editedAtMs === 'number' ? nowMs - source.editedAtMs : Number.POSITIVE_INFINITY
  if (typeof editingActiveAtMs === 'number' && !requestCoversLatestEdit(source)
    && Math.min(editedAgoMs, nowMs - editingActiveAtMs) < editHoldMs) {
    return {pending: false, reason: 'being-edited'}
  }
  if (editedAgoMs < settleMs) return {pending: false, reason: 'still-typing'}

  return {pending: true, reason: status === 'running' ? 'stale-running' : 'pending'}
}

/** Reference fields through which the app credits a block's contributors.
 *  Never a mention, so never something the write guard refuses either. */
export const ATTRIBUTION_FIELDS: ReadonlySet<string> = new Set(['attribution:creators', 'attribution:editors'])

/** A backlink is a mention unless attribution is its only reference to the
 *  target: were the target page the run's contributor, every block the run
 *  writes would summon it again. No reported fields counts as a mention. */
export const isMention = (sourceFields: readonly string[] | undefined): boolean =>
  !sourceFields?.length || sourceFields.some(field => !ATTRIBUTION_FIELDS.has(field))

/** Nearest ancestor session id (the "thread" a follow-up mention joins). */
export const findThreadSession = (source: BlockView, ancestors: BlockView[]): string | null => {
  for (const block of [source, ...ancestors]) {
    const session = prop(block, PROPS.session)
    if (typeof session === 'string' && session) return session
  }
  return null
}

// ----- query watchers -------------------------------------------------

// The query-row diff (`diffQueryRows`/`MAX_CURSOR_IDS` + its `QueryRow`/
// `QueryDiff` shapes) lives in the dependency-light `queryDiff.ts` so its
// fuzz suite can import the pure logic without dragging in this module's
// `./config.js` → `@knowledge-medium/agent-cli/*` chain (untracked dist,
// unresolvable on a pre-build CI runner — see queryDiff.ts). Re-exported
// here so the daemon's existing call sites keep their import surface.
export { diffQueryRows, MAX_CURSOR_IDS } from './queryDiff.js'
export type { QueryRow, QueryDiff } from './queryDiff.js'

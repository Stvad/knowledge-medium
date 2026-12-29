// Hand-written declarations for bd-github-sync.mjs (runtime must stay plain
// node-runnable JS — it is invoked as a Claude Code hook with no loader).
export declare const REPO: string
export declare const BEAD_ID: RegExp
export declare const extractBeadIds: (text: string) => string[]
export declare const matchesPrCommand: (cmd: string) => boolean
export declare const matchesCliPublish: (cmd: string) => boolean
export declare const matchesApiPublish: (cmd: string) => boolean
export declare const publishableKinds: (cmd: string) => Set<string>
export declare const matchesAnyPublish: (cmd: string) => boolean
export declare const isPostVerifiable: (cmd: string) => boolean
export declare const carriesPublishableText: (cmd: string) => boolean
export declare const tryRun: (file: string, args: string[], opts?: object) => string | null
export declare const preconditions: (root?: string | null) => { ok: boolean; reason?: string; root?: string; env?: Record<string, string | undefined> }
export declare const beadsDbRoot: () => string | null
export declare const bdRunnable: () => boolean
export declare const beadIssueLookup: (ids: string[]) => Map<string, number | null>
export declare const beadIdDenial: (ids: string[]) => string
export declare const fetchIssueInfo: (
  number: number,
) => { title: string; state: string; isPr: boolean } | 'not-found' | null
export declare const refsCap: (msLeft: number) => number
export declare const moreRefsNote: (total: number, cap: number) => string
export declare const issueRefsTable: (text: string, refs: number[], mode?: 'pre' | 'post') => string
export declare const allowsBeadIds: (cmd: string) => boolean
export declare const bodyFilePaths: (cmd: string) => string[]
export declare const resolveBodyPath: (p: string, cwd: string, home: string) => string
export declare const deriveLabelPriority: (labels: string[]) => number | null
export declare const issueNumberFromRef: (ref: string | null | undefined) => number | null
export declare const initializedDbRoot: () => string | null
export declare const extractIssueRefs: (text: string) => number[]
export declare const matchesCommitCommand: (cmd: string) => boolean
export declare const commitsInCommandPosition: (cmd: string) => boolean
export declare const matchesUnverifiableCommand: (cmd: string) => boolean
export declare const hasStdinBody: (cmd: string) => boolean
export declare const closeKeywordRefs: (text: string) => number[]
export declare const allowsIssueRefs: (cmd: string) => boolean
export declare const buildIssueRefsMessage: (
  refs: { number: number; info: { title: string; state: string; isPr: boolean } | 'not-found' | null }[],
  closeNums: Set<number>,
  mode?: 'pre' | 'post' | 'attested',
) => string

export interface BeadRow {
  id: string
  status: string
  priority: number
  external_ref?: string | null
  updated_at?: string
  title?: string
  description?: string
  assignee?: string
  issue_type?: string
  labels?: string[]
  closed_at?: string | null
  dependencies?: { type: string; depends_on_id: string }[]
}
export interface BeadComment {
  id: string
  text: string
  created_at: string
}
export declare const mirroredCommentIds: (bodies: string[]) => Set<string>
export declare const rewriteBeadIds: (
  text: string,
  numberByBeadId: Map<string, number>,
  holdIds: Set<string>,
) => { text: string; unmapped: string[]; leftover: string[] }
export declare const mirrorCommentBody: (
  comment: BeadComment,
  numberByBeadId: Map<string, number>,
  holdIds: Set<string>,
) => { body: string; unmapped: string[]; leftover: string[] }
export declare const planCommentMirror: (comments: BeadComment[], mirrored: Set<string>) => BeadComment[]
export interface IssueInfo {
  state: 'OPEN' | 'CLOSED'
  labels: string[]
  updatedAt?: string
  title?: string
  body?: string
  assignee?: string
  authorAssociation?: string
}
export declare const ADOPT_LABEL: string
export declare const pullWouldWrite: (bead: BeadRow, issue: IssueInfo) => boolean
export declare const bdVersion: (out: string | null | undefined) => string | null
export declare const SYNC_RUN_LOG: string
export declare const BUDGET_PER_MINT_OR_POST_MS: number
export declare const coveredMs: (intervals: [number, number][]) => number
export declare const spawnAsync: (
  file: string,
  args: readonly string[],
  opts?: { maxBuffer?: number; env?: NodeJS.ProcessEnv; verb?: string },
) => Promise<{ stdout: string; stderr: string; status?: number | null; error?: Error }>
export declare const settleAll: <T extends readonly unknown[]>(promises: T) => Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }>
export declare const inPool: <T>(items: T[], width: number, fn: (item: T) => Promise<unknown>) => Promise<void>
export declare const syncAlarm: (logText: string | null | undefined, isAlive?: (pid: number) => boolean, now?: number) => string
export declare const foldRunLog: (
  logText: string | null | undefined,
  isAlive?: (pid: number) => boolean,
  now?: number,
) => Record<string, unknown>[]
export declare const readSyncAlarm: (root: string) => string
export declare const planLossyReapplies: (
  beads: BeadRow[],
  issueByNumber: Map<number, IssueInfo>,
) => { id: string; number: number; losses: string[]; overwrites: string[] }[]
export declare const planPullSet: (
  beads: BeadRow[],
  issueByNumber: Map<number, IssueInfo>,
  excludedIds: Set<string>,
) => { pull: number[]; unadopted: number[] }
export declare const planCloseReconciliation: (
  beads: BeadRow[],
  issueByNumber: Map<number, IssueInfo>,
) => { id: string; number: number }[]
export declare const planClosePushes: (
  beads: BeadRow[],
  issueByNumber: Map<number, IssueInfo>,
  maxKnownIssueNumber: number,
) => { id: string; number: number }[]
export declare const planPriorityFixes: (
  preById: Map<string, BeadRow>,
  postBeads: BeadRow[],
  issueByNumber: Map<number, IssueInfo>,
) => { id: string; to: number }[]
export declare const buildDenyMessage: (
  mapped: { id: string; number: number }[],
  unmapped: string[],
) => string
export declare const planMintedRefs: (
  preBeads: BeadRow[],
  postBeads: BeadRow[],
) => { id: string; number: number }[]
export declare const planPrePullPush: (beads: BeadRow[], issueByNumber: Map<number, IssueInfo>) => string[]
export declare const pushBatches: (ids: string[], beads: BeadRow[]) => string[][]
export declare const planUnlandedPushes: (beads: BeadRow[], issueByNumber: Map<number, IssueInfo>) => { id: string; number: number }[]

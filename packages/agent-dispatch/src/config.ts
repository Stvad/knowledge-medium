/**
 * Daemon configuration. One JSON file defines the watchers (what to
 * watch in the graph) and how spawned agent runs are constrained.
 *
 * Default location: `<agent config dir>/agent-dispatch.json`, i.e. next
 * to the kmagent token store (~/.config/knowledge-medium/).
 */
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import { agentRuntimeConfigDir, isErrnoException } from '@knowledge-medium/agent-cli/config'
import { normalizeProfileName } from '@knowledge-medium/agent-cli/client'
import { WATCH_EVENTS_MAX_SETTLE_MS, WATCH_EVENTS_MAX_TABLES } from '@knowledge-medium/agent-cli/protocol'
import { isReadOnlySql } from '@knowledge-medium/agent-cli/mcpShared'

/** Block-property namespace the daemon owns. Kept short and stable —
 *  these live on user blocks and act as the durable task state. */
export const PROPS = {
  /** queued | running | done | error — presence means "seen"; `queued` is
   *  seen but not yet claimed, so it stays pending. A run that failed for a
   *  retryable infrastructure reason (runFailure.ts) goes back to `queued`
   *  with `agent:retry-after`, so an outage never parks a task as failed. */
  status: 'agent:status',
  /** Executor session/thread id (enables resume where supported). */
  session: 'agent:session',
  /** Structured runner options needed to reconstruct an interactive resume command. */
  resumeOptions: 'agent:resume-options',
  /** Watcher name that claimed the block. */
  watcher: 'agent:watcher',
  watcherKind: 'agent:watcher-kind',
  /** Executor that claimed the block, used by synced UI chips. */
  executor: 'agent:executor',
  /** Last status-transition timestamp (ms). */
  updatedAt: 'agent:updated-at',
  /** How many times this task has been claimed (stale-running requeues
   *  bump it; MAX_ATTEMPTS in watchers.ts caps the retry loop). */
  attempts: 'agent:attempts',
  /** Error message for status=error — and the deferral reason while
   *  status=queued, so a task waiting out an outage says WHY. */
  error: 'agent:error',
  /** Epoch-ms a `queued` (deferred) task may be re-attempted at. Written
   *  with the retryable-failure deferral; the gate lives in the graph, not
   *  in daemon memory, so a restart doesn't re-attempt the whole queue at
   *  once. Cleared on every other terminal write. */
  retryAfter: 'agent:retry-after',
  /** Marks daemon-authored reply blocks so watchers never re-trigger on them. */
  reply: 'agent:reply',
  /** Transient "what the run is doing right now" label (e.g. a tool
   *  name humanized by the runner's stream-json parser). Cleared
   *  (written as '') on every terminal status write so a stale label
   *  never outlives the run. */
  activity: 'agent:activity',
  /** Current activity start (ms epoch); 0 when activity is cleared. */
  activityAt: 'agent:activity-at',
  /** Cancellation REQUEST written by the UI (companion Stop action) on a
   *  running block. The daemon owns the child process, so it can't be
   *  killed from the app — this is the graph signal: the daemon sees it,
   *  aborts the run, parks the task `error: cancelled`, and clears this
   *  (written as '') on the terminal write so it never re-cancels a rerun. */
  cancel: 'agent:cancel',
  /** When the UI's Ask Agent gesture last fired: an explicit "go". */
  askedAt: 'agent:asked-at',
  /** When the UI requested a retry of the existing failed mention. */
  retryAt: 'agent:retry-at',
} as const

export type TaskStatus = 'queued' | 'running' | 'done' | 'error'
export type Executor = 'claude' | 'codex'

/** Ports `fetch` refuses outright (the WHATWG "bad port" list). `new URL`
 *  accepts them, so only the request fails — locally, identically, every
 *  time — and a per-delivery rejection reads as a transport outage: the
 *  task defers forever instead of saying the port is unusable. A fixed spec
 *  list is worth carrying to turn that into one error at wiring time. */
const FETCH_BLOCKED_PORTS: ReadonlySet<number> = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723,
  2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6679, 6697, 10080,
])
/** The longest `runner.timeoutMs` a watcher may set. The stale-running
 *  sweep window (STALE_RUNNING_MS, watchers.ts) is derived from it, so a
 *  live slow run is never concurrently re-claimed as crashed. */
export const MAX_RUN_TIMEOUT_MS = 60 * 60_000

const runnerBase = {
  /** Working directory for the spawned agent process. */
  cwd: z.string().optional(),
  model: z.string().optional(),
  /** Kill the agent run after this long. */
  timeoutMs: z.number().int().positive().max(MAX_RUN_TIMEOUT_MS).default(10 * 60_000),
}

const claudeEffortSchema = z.enum(['low', 'medium', 'high', 'xhigh', 'max'])

function isSingleClaudeToolRule(rule: string): boolean {
  const argumentStart = rule.indexOf('(')
  const toolName = argumentStart === -1 ? rule : rule.slice(0, argumentStart)
  if (!/^[^\s,()]+$/.test(toolName)) return false
  if (argumentStart === -1) return true

  let depth = 0
  for (let index = argumentStart; index < rule.length; index++) {
    if (rule[index] === '(') depth++
    if (rule[index] === ')') {
      depth--
      if (depth === 0) return index === rule.length - 1
    }
  }
  return false
}

const claudeToolRulesSchema = z.array(z.string().trim().refine(isSingleClaudeToolRule, {
  message: 'Expected one Claude tool rule per entry, such as Read or Bash(git *).',
}))

const claudeRunnerSchema = z.strictObject({
  executor: z.literal('claude'),
  ...runnerBase,
  /** `claude --effort`. If unset, Claude uses its default or a project/local setting. */
  effort: claudeEffortSchema.optional(),
  /** EXTRA --allowedTools entries beyond the km MCP graph tools and
   *  defaultAllowedTools. Empty by default, so mention tasks add no Bash
   *  and are graph-only when defaultAllowedTools is empty. */
  allowedTools: claudeToolRulesSchema.default([]),
  /** Non-builtin plugins this watcher's runs may load, as the
   *  `name@marketplace` source Claude reports (the `enabledPlugins` key in
   *  runner.cwd's settings). Their tools and MCP servers still need
   *  allowedTools / the dispatch MCP config like any other. */
  allowedPlugins: z.array(z.string().trim().regex(/^[^@\s]+@[^@\s]+$/, {
    message: 'Expected a plugin id as name@marketplace, such as code-guard@team-plugins.',
  })).default([]),
})

const codexSandboxSchema = z.enum(['read-only', 'workspace-write', 'danger-full-access'])
const codexApprovalPolicySchema = z.enum(['on-request', 'never'])
const codexApprovalsReviewerSchema = z.enum(['auto_review'])

const codexRunnerSchema = z.strictObject({
  executor: z.literal('codex'),
  ...runnerBase,
  /** Codex's own sandbox. Defaults to the historical dispatch posture:
   *  shell commands may read, but not write, the local filesystem. */
  sandbox: codexSandboxSchema.default('read-only'),
  /** Additional writable roots passed as `--add-dir`. Only meaningful
   *  once the sandbox can write. */
  addDirs: z.array(z.string()).default([]),
  /** Enables `[sandbox_workspace_write].network_access` for this run.
   *  Codex only exposes that network toggle for workspace-write. */
  networkAccess: z.boolean().default(false),
  /** Headless dispatch defaults to never asking. Codex exec ignores the
   *  interactive `-a` path; on-request is only supported when routed to
   *  the auto-review classifier via `approvalsReviewer: "auto_review"`. */
  approvalPolicy: codexApprovalPolicySchema.default('never'),
  approvalsReviewer: codexApprovalsReviewerSchema.optional(),
})

const runnerSchema = z.preprocess(
  value => value === undefined ? {executor: 'claude'} : value,
  z.discriminatedUnion('executor', [claudeRunnerSchema, codexRunnerSchema]),
).superRefine((runner, ctx) => {
  if (runner.executor !== 'codex') return
  if (runner.networkAccess && runner.sandbox !== 'workspace-write') {
    ctx.addIssue({
      code: 'custom',
      path: ['networkAccess'],
      message: 'networkAccess is only supported with sandbox="workspace-write"',
    })
  }
  if (runner.addDirs.length > 0 && runner.sandbox === 'read-only') {
    ctx.addIssue({
      code: 'custom',
      path: ['addDirs'],
      message: 'addDirs requires sandbox="workspace-write" or "danger-full-access"',
    })
  }
  if (runner.approvalPolicy !== 'never' && runner.approvalsReviewer !== 'auto_review') {
    ctx.addIssue({
      code: 'custom',
      path: ['approvalPolicy'],
      message: 'Codex exec only supports non-never approvalPolicy with approvalsReviewer="auto_review"',
    })
  }
  if (runner.approvalsReviewer === 'auto_review' && runner.approvalPolicy !== 'on-request') {
    ctx.addIssue({
      code: 'custom',
      path: ['approvalsReviewer'],
      message: 'approvalsReviewer="auto_review" requires approvalPolicy="on-request"',
    })
  }
})

export type Runner = z.infer<typeof runnerSchema>
export type ClaudeEffort = z.infer<typeof claudeEffortSchema>
export type CodexSandbox = z.infer<typeof codexSandboxSchema>
export type CodexApprovalPolicy = z.infer<typeof codexApprovalPolicySchema>
export type CodexApprovalsReviewer = z.infer<typeof codexApprovalsReviewerSchema>

const defaultSettleMs = 250
const defaultEditHoldMs = 120_000

const blockTiming = {
  /** Wait this long after a block's last change, so the final debounced
   *  write of an edit lands before the daemon snapshots the block. */
  settleMs: z.number().int().nonnegative()
    .max(WATCH_EVENTS_MAX_SETTLE_MS, `settleMs above ${WATCH_EVENTS_MAX_SETTLE_MS} (10min) is not supported`),
  /** A block still open in an editor is not claimed until it has gone
   *  unedited this long: the user may just be thinking, but a device that
   *  vanished mid-edit leaves its editing flag set forever. */
  editHoldMs: z.number().int().nonnegative(),
}

const watcherBase = {
  name: z.string().min(1),
  /** Keep a watcher parked in the config without registering it,
   *  blocking its target wikilinks, or spending on it. Disabled entries
   *  still parse as normal watchers so config drift is visible early. */
  disabled: z.boolean().default(false),
  /** Prompt template; see prompt.ts for available {{placeholders}}. */
  prompt: z.string().optional(),
  /** Runner-specific process config. Kept nested so Claude's
   *  allowlisted tools and Codex's sandbox/approval controls cannot
   *  silently apply to the wrong executor. */
  runner: runnerSchema,
  /** 'spawn' (default): one CLI run per task, full lifecycle
   *  handled by the daemon. 'channel' (EXPERIMENTAL, research-preview
   *  Claude Code channels): push the event into a persistent ambient
   *  session via the km MCP channel port; that session completes the
   *  lifecycle itself using the graph tools. */
  delivery: z.enum(['spawn', 'channel']).default('spawn'),
}

const backlinksWatcherSchema = z.strictObject({
  ...watcherBase,
  settleMs: blockTiming.settleMs.default(defaultSettleMs),
  editHoldMs: blockTiming.editHoldMs.default(defaultEditHoldMs),
  kind: z.literal('backlinks'),
  /** Page alias whose NEW backlinks become tasks (e.g. "claude"). */
  target: z.string().min(1),
  /** Resume the nearest ancestor thread session when present. */
  resume: z.boolean().default(true),
  /** Removed in 0.8.0: refused with a pointer to its replacements, since
   *  keeping the name would turn an old quiet period into the edit-hold cap. */
  quietMs: z.never({error: 'quietMs was removed in 0.8.0: use settleMs and editHoldMs (README "Upgrade to 0.8.0")'}).optional(),
  /** Show the reply being BUILT LIVE as the run streams, instead of posting
   *  it only once at the end. Orthogonal to `splitReply`: streaming just
   *  reconciles the reply subtree with the growing text on each tick (a
   *  block reply grows in place; a split reply threads out as it's written).
   *  Reconciles are throttled, but each is a synced graph mutation writing
   *  the diff, so leave this off where that churn matters. */
  streamReply: z.boolean().default(false),
  /** Shape the reply as a block HIERARCHY split along its markdown outline
   *  (nested bullets → child blocks, headings → nesting, code fences kept
   *  whole) instead of one big block. ON by default — a threaded reply reads
   *  far better in an outliner. Parsing + insertion happen APP-SIDE via the
   *  `reconcile-markdown-subtree` bridge command, so the split matches "paste
   *  as markdown" and the whole subtree lands in one transaction. Set `false`
   *  to keep the reply as a single block; a structureless reply lands as one
   *  block either way. The spawned run is nudged (see prompt.ts) to write a
   *  nested outline so the split threads naturally. Ignored for
   *  `delivery: 'channel'` (the ambient session posts its own reply). */
  splitReply: z.boolean().default(true),
  /** Keep a memory under the target page (memory.ts), injected into every
   *  run and kept by the run itself. Off for a watcher whose custom `prompt`
   *  should not write to the notes. */
  memory: z.boolean().default(true),
})

const queryWatcherSchema = z.strictObject({
  ...watcherBase,
  settleMs: blockTiming.settleMs.optional(),
  editHoldMs: blockTiming.editHoldMs.optional(),
  kind: z.literal('query'),
  /** Read-only SQL run through the bridge; rows must expose an `id`
   *  column — new ids (vs the state file) trigger a run. Enforced at
   *  parse time: the bridge's sql mode doesn't gate writes, so a
   *  mutating statement here would EXECUTE on every poll. */
  sql: z.string().min(1).refine(isReadOnlySql, {
    message: 'watcher SQL must be a single read-only statement (SELECT, or WITH without mutating keywords); it runs on every poll',
  }),
  params: z.array(z.unknown()).default([]),
  /** Cap on rows folded into one prompt; overflow is summarized. */
  maxRowsPerFire: z.number().int().positive().default(100),
  /** Tables whose changes re-run the query for PUSH detection (the
   *  in-tab watch-events registration; default: blocks). The polling
   *  sweep ignores this. */
  tables: z.array(z.string().min(1)).max(WATCH_EVENTS_MAX_TABLES).optional(),
  /** Run once per new row with retryable block lifecycle state. */
  rowTasks: z.boolean().default(false),
  /** Post each row task result as a reply block. */
  reply: z.boolean().default(true),
}).superRefine((watcher, ctx) => {
  if (!watcher.rowTasks) {
    for (const setting of ['settleMs', 'editHoldMs'] as const) {
      if (Object.hasOwn(watcher, setting)) {
        ctx.addIssue({code: 'custom', path: [setting], message: `${setting} requires rowTasks=true`})
      }
    }
  }
  if (watcher.rowTasks && watcher.delivery === 'channel') {
    ctx.addIssue({code: 'custom', path: ['delivery'], message: 'rowTasks requires delivery="spawn"; channel delivery cannot guarantee cancellation or retries'})
  }
}).transform(watcher => ({
  ...watcher,
  settleMs: watcher.settleMs ?? defaultSettleMs,
  editHoldMs: watcher.editHoldMs ?? defaultEditHoldMs,
}))

const rawWatcherSchema = z.discriminatedUnion('kind', [
  backlinksWatcherSchema,
  queryWatcherSchema,
])

type RawBacklinksWatcher = z.infer<typeof backlinksWatcherSchema>
type RawQueryWatcher = z.infer<typeof queryWatcherSchema>
type RawWatcher = z.infer<typeof rawWatcherSchema>

type ActiveWatcher<T extends {disabled: boolean}> = Omit<T, 'disabled'>

export type BacklinksWatcher = ActiveWatcher<RawBacklinksWatcher>
export type QueryWatcher = ActiveWatcher<RawQueryWatcher>
export type Watcher = BacklinksWatcher | QueryWatcher

const workspaceIdRequired = 'workspaceId is required: the id of the workspace this daemon acts on. List yours with `kmagent --profile <profile> sql all "SELECT id, name FROM workspaces"`.'

const rawConfigSchema = z.strictObject({
  /** Names this daemon among the daemons on one machine: its pidfile, state
   *  file, generated MCP config and push registration are named after it
   *  (instance.ts). Unset keeps the original names; set it on every config
   *  beyond the first. */
  instance: z.string().max(64).regex(/^[A-Za-z0-9_.-]+$/, 'instance may only contain letters, numbers, underscores, dots, and dashes').optional(),
  /** kmagent token profile the daemon pairs under. Keep it dedicated
   *  (not "default") so its access can be revoked independently.
   *  Validated here with the bridge client's own rules — an invalid
   *  name must be a CONFIG error (clean exit 0) rather than a later
   *  client throw that launchd restart-loops on. */
  profile: z.string().default('agent-dispatch').transform((name, ctx) => {
    try {
      return normalizeProfileName(name)
    } catch {
      ctx.addIssue({
        code: 'custom',
        message: 'profile names may only contain letters, numbers, underscores, dots, and dashes',
      })
      return z.NEVER
    }
  }),
  /** The workspace the daemon acts on. Every bridge call it and its runs
   *  make names it: one that named none would act on whichever workspace the
   *  user's focused app tab has open, and move as they navigate. Its writes
   *  run only while an app tab has this workspace open. */
  workspaceId: z.string({error: workspaceIdRequired}).trim().min(1, workspaceIdRequired),
  /** Sweep cadence. With push active (see `push`) this is only the
   *  correctness backstop — 30s is plenty; without push it is the
   *  detection latency, so keep it low. */
  pollIntervalMs: z.number().int().positive().default(5_000),
  /** Register in-tab watch-events watchers and react to their settle
   *  events immediately, demoting the poll to a slow sweep. Falls back
   *  to pure polling when the tab/bridge doesn't support it. */
  push: z.boolean().default(true),
  claudeBin: z.string().default('claude'),
  /** Path/name of the codex CLI, for watchers with `runner.executor: 'codex'`. */
  codexBin: z.string().default('codex'),
  /** Which account a run's tokens bill to. 'subscription' (default,
   *  safe): scrub known API-key/token/provider-reroute env vars from the
   *  child so an ambient key can't SILENTLY redirect an unattended
   *  daemon onto usage-based billing, leaving the CLI free to use its plan
   *  login (OAuth). 'api': deliberately opt IN to usage-based billing/credits —
   *  the scrub is skipped and the CLI uses whatever credential the env
   *  or login provides. Making it a config field (not an env accident)
   *  is the point: possible on purpose, hard by accident. Stored Claude/Codex
   *  credentials and Claude settings (including apiKeyHelper) can still
   *  select usage-based billing — see the startup log. */
  billing: z.enum(['subscription', 'api']).default('subscription'),
  /** Tools EVERY spawned Claude run may use, beyond the km MCP graph
   *  tools; per-watcher `runner.allowedTools` adds on top. Defaults to
   *  web research (WebSearch + WebFetch) — the common "look this up for
   *  me" mention needs it, and neither tool touches the local machine —
   *  and subagents (Agent), which get only the tools the run itself is
   *  offered.
   *  TRADE-OFF: WebFetch ingests arbitrary page text, so a
   *  prompt-injected page can steer a run that also holds graph WRITE
   *  tools — including exfiltrating note content through crafted fetch
   *  URLs. Accepted default here; set `defaultAllowedTools: []` to run
   *  Claude graph-only. */
  defaultAllowedTools: claudeToolRulesSchema.default(['WebSearch', 'WebFetch', 'Agent']),
  maxConcurrent: z.number().int().positive().default(4),
  /** Global spend circuit-breaker: at most this many run launches
   *  (spawns or channel deliveries) per rolling hour, across all
   *  watchers. Converts any trigger-loop bug from an unbounded bill
   *  into a bounded one. */
  runsPerHour: z.number().int().positive().default(45),
  /** Loopback port the dispatch channel MCP listener binds when the
   *  ambient session runs (watchers with delivery: 'channel' post here). */
  // Bounded AND not one fetch refuses, because both make `fetch` reject
  // locally on every delivery — which the retry path reads as a transport
  // outage and defers forever instead of saying the port is unusable.
  //
  // Validated HERE rather than where the sender is wired: a config error has
  // to surface as one (clean exit, no restart loop under launchd), and it
  // should be found while reading the config rather than after the bridge
  // preflight — including when no watcher uses channel delivery at all.
  channelPort: z.number().int().min(1).max(65_535)
    .refine(port => !FETCH_BLOCKED_PORTS.has(port), {
      message: 'channelPort is one fetch refuses to connect to — pick another',
    })
    .default(8790),
  /** State file for query-watcher cursors (backlink watchers keep
   *  their state as block properties in the graph itself). Unset, it is
   *  the instance's (instance.ts). */
  statePath: z.string().optional(),
  /** Names must be unique across the whole config: cursors, baselines,
   *  and in-flight run keys are all keyed by watcher name, so even a
   *  disabled watcher reserves its name against accidental state reuse. */
  watchers: z.array(rawWatcherSchema).default([]),
}).superRefine((config, ctx) => {
  const duplicateName = duplicateWatcherName(config.watchers)
  if (duplicateName) {
    ctx.addIssue({
      code: 'custom',
      path: ['watchers'],
      message: `duplicate watcher name "${duplicateName}" — cursors and baselines are keyed by watcher name, so each watcher needs its own even when disabled`,
    })
  }
  config.watchers.forEach((watcher, index) => {
    if (watcher.delivery === 'channel' && watcher.runner.executor !== 'claude') {
      ctx.addIssue({
        code: 'custom',
        path: ['watchers', index, 'delivery'],
        message: 'delivery="channel" requires runner.executor="claude"; Codex has no channel transport',
      })
    }
  })
})

export const defaultConfigPath = () =>
  path.join(agentRuntimeConfigDir(), 'agent-dispatch.json')

const expandHome = (value: string) =>
  value === '~' || value.startsWith('~/')
    ? path.join(os.homedir(), value.slice(1))
    : value

const duplicateWatcherName = (watchers: RawWatcher[]): string | null => {
  const seen = new Set<string>()
  for (const watcher of watchers) {
    if (seen.has(watcher.name)) return watcher.name
    seen.add(watcher.name)
  }
  return null
}

const toActiveWatcher = (rawWatcher: RawWatcher): Watcher => {
  const {disabled, ...watcher} = rawWatcher
  void disabled
  const runner = watcher.runner
  return {
    ...watcher,
    runner: {
      ...runner,
      cwd: runner.cwd ? expandHome(runner.cwd) : runner.cwd,
      ...(runner.executor === 'codex'
        ? {addDirs: runner.addDirs.map(expandHome)}
        : {}),
    },
  }
}

export const configSchema = rawConfigSchema.transform(config => {
  const activeWatchers = config.watchers.filter(watcher => !watcher.disabled)
  return {
    ...config,
    /** Raw watcher-entry count before `disabled` filtering. The daemon
     *  needs this to distinguish an empty config from a deliberately
     *  parked all-disabled config, while runtime consumers still see
     *  only active watchers in `watchers`. */
    configuredWatcherCount: config.watchers.length,
    statePath: config.statePath ? expandHome(config.statePath) : config.statePath,
    watchers: activeWatchers.map(toActiveWatcher),
  }
})

export type DaemonConfig = z.infer<typeof configSchema>

export const parseConfig = (raw: unknown): DaemonConfig =>
  configSchema.parse(raw)

export const loadConfig = async (configPath = defaultConfigPath()): Promise<DaemonConfig> => {
  let raw: string
  try {
    raw = await fs.readFile(configPath, 'utf8')
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') {
      throw new Error(
        `No agent-dispatch config at ${configPath}. Create it first — see packages/agent-dispatch/README.md for the format.`,
        {cause: error},
      )
    }
    throw error
  }
  return parseConfig(JSON.parse(raw))
}

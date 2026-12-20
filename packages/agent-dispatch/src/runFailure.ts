/**
 * Classify a FAILED executor run: did the task fail, or did we fail to
 * attempt it? A run that never reached the model (out of credits, expired
 * login, rate limited, network down, the CLI missing) is retryable: the
 * engine defers the task instead of parking it as `error`.
 *
 * Only text the CLI itself produced is matched (stderr, and the structured
 * error of a failed transcript), never the assistant's answer. Anything
 * unrecognised is a task failure, so a misread falls back to parking.
 */

import type { AgentRunResult } from './runner.js'

export type RunFailureKind = 'credits' | 'rate-limit' | 'auth' | 'network' | 'executor' | 'task'

export type RunFailureSignals = Pick<AgentRunResult, 'stderr' | 'failureText'>

export interface RunFailureClass {
  kind: RunFailureKind
  /** The cause is infrastructure, not the task. */
  retryable: boolean
  /** For the daemon log and the block's `agent:error`. */
  label: string
}

export const RUN_FAILURE_LABELS: Record<RunFailureKind, string> = {
  credits: 'out of credits / usage limit reached',
  'rate-limit': 'rate limited',
  auth: 'executor is not authenticated',
  network: 'network or upstream failure',
  executor: 'executor CLI could not be started',
  task: 'run failed',
}

/** A status code counts only next to a word saying it is one: a bare `429`
 *  turns up in plenty of unrelated text. */
const statusCode = (codes: string) =>
  new RegExp(String.raw`(?:status|code|http|error)\D{0,12}\b(?:${codes})\b`, 'i')

/** First match wins, so the most actionable cause is reported. Never a bare
 *  "limit reached": the CLIs also print "Context limit reached" and "Budget
 *  limit reached", which are task failures. */
const RETRYABLE_SIGNALS: ReadonlyArray<{kind: Exclude<RunFailureKind, 'task'>, pattern: RegExp}> = [
  {
    kind: 'credits',
    pattern: /usage limit reached|hit your (?:usage |session |weekly |\d+-hour )?limit|monthly spend limit|out of (?:usage |extra usage|extra )?credits|out of (?:extra )?usage|requires usage credits|credit balance (?:is )?too low|insufficient[_ ]quota|quota exceeded|billing[_ ]?hard[_ ]?limit|reached its spend limit/i,
  },
  {kind: 'rate-limit', pattern: /rate[_ -]?limit|too many requests|overloaded|at capacity|temporarily limiting requests|experiencing high demand|(?:flex|policy-restricted) capacity (?:is )?unavailable/i},
  {kind: 'rate-limit', pattern: statusCode('429|529')},
  {
    kind: 'auth',
    pattern: /authentication[_ ]error|failed to authenticate|invalid api key|unauthorized|oauth token (?:has )?expired|please run \/login|run `?claude (?:auth )?login|(?:not|must be) logged in|credentials? (?:have )?expired|refresh token|access token could not be refreshed|log out and sign in again/i,
  },
  {kind: 'auth', pattern: statusCode('401|403')},
  {
    kind: 'network',
    pattern: /\b(?:ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH)\b|socket hang up|fetch failed|getaddrinfo|network (?:error|is unreachable|unreachable)|waiting for network|connection failed|tcp connect error|stream disconnected before completion(?!: Incomplete response)|request timed out|connection (?:error|refused|reset|timed out)|bad gateway|service unavailable|gateway time-?out|upstream connect error|target client is not currently connected|timed out waiting for runtime command/i,
  },
  {kind: 'network', pattern: statusCode('500|502|503|504')},
  {kind: 'executor', pattern: /spawn\S* \S+ ENOENT|command not found|is not recognized as an internal or external command/i},
]

/** A timed-out run is classified like any other (codex waits out a dropped
 *  network until it times out); the engine replays only a run with no model
 *  output. The structured cause wins; stderr is the fallback. */
export const classifyRunFailure = ({stderr, failureText}: RunFailureSignals): RunFailureClass => {
  const text = failureText.trim() || stderr
  for (const {kind, pattern} of RETRYABLE_SIGNALS) {
    if (pattern.test(text)) return {kind, retryable: true, label: RUN_FAILURE_LABELS[kind]}
  }
  return {kind: 'task', retryable: false, label: RUN_FAILURE_LABELS.task}
}

/** Lane pause by consecutive infrastructure failures (1-based). Capped at
 *  five minutes: the next run after a pause costs a spawn and no tokens, and
 *  the cap bounds how long an untouched queue waits once the cause is fixed. */
export const RETRY_BACKOFF_MS = [30_000, 60_000, 120_000, 300_000] as const

export const retryBackoffMs = (consecutiveFailures: number): number =>
  RETRY_BACKOFF_MS[Math.min(Math.max(consecutiveFailures, 1), RETRY_BACKOFF_MS.length) - 1]

/** Classify a thrown error (a spawn failure, an unreachable bridge or
 *  channel listener) by its message. */
export const classifyThrown = (message: string): RunFailureClass =>
  classifyRunFailure({stderr: message, failureText: ''})

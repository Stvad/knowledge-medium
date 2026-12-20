import {describe, expect, it} from 'vitest'
import {classifyRunFailure, classifyThrown, RETRY_BACKOFF_MS, retryBackoffMs, type RunFailureSignals} from '../src/runFailure'

const signals = (overrides: Partial<RunFailureSignals> = {}): RunFailureSignals => ({
  stderr: '',
  failureText: '',
  exitCode: 1,
  timedOut: false,
  ...overrides,
})

describe('classifyRunFailure', () => {
  it.each([
    ['a spent subscription', 'Claude AI usage limit reached|1800003600', 'credits'],
    ['spent API credits', 'API Error: 400 Your credit balance is too low to access the Anthropic API', 'credits'],
    ['a spent codex plan', "You've hit your usage limit. Try again later.", 'credits'],
    ['a rate limit', 'API Error: rate_limit_error — please retry', 'rate-limit'],
    ['an overloaded upstream', 'Error: Overloaded', 'rate-limit'],
    ['a 429', 'request failed with status code 429', 'rate-limit'],
    ['an expired login', 'OAuth token has expired. Please run /login', 'auth'],
    // Verbatim from a claude CLI whose subscription login aged out.
    ['a login past its time limit', 'Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again, or use `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN for unattended jobs', 'auth'],
    ['a missing key', 'authentication_error: invalid api key', 'auth'],
    ['DNS failure', 'FetchError: getaddrinfo ENOTFOUND api.anthropic.com', 'network'],
    ['a dropped connection', 'Error: socket hang up', 'network'],
    ['a bad gateway', 'upstream error: 502 Bad Gateway', 'network'],
    ['a missing executor binary', 'Error: spawn claude ENOENT', 'executor'],
    // Strings in the claude 2.1 and codex 0.177 binaries.
    ['a spent plan', "You've hit your limit · resets 4pm", 'credits'],
    ['spent usage credits', "You're out of usage credits", 'credits'],
    ['a codex login that cannot refresh', 'Your access token could not be refreshed. Please log out and sign in again.', 'auth'],
    ['a dropped codex stream', 'stream disconnected before completion: error sending request', 'network'],
    ['a model at capacity', 'Selected model is at capacity. Please try a different model.', 'rate-limit'],
    ['spent API credits, current wording', 'Credit balance too low · Add funds: https://example.invalid', 'credits'],
    ['spent extra usage', "You're out of extra usage", 'credits'],
    ['a model that needs credits', 'Fable 5 requires usage credits', 'credits'],
    ['a channel spend limit', "You've hit your channel's monthly spend limit.", 'credits'],
    ['server-side throttling', 'Server is temporarily limiting requests (not your usage limit)', 'rate-limit'],
    ['a 429 the CLI states as a status', 'Request rejected (status 429)', 'rate-limit'],
  ])('treats %s as retryable (%s → %s)', (_name, stderr, kind) => {
    expect(classifyRunFailure(signals({stderr}))).toMatchObject({kind, retryable: true})
  })

  it('reads the structured failure message, not just stderr', () => {
    // codex writes its cause to stdout (turn.failed) and its stderr is
    // often unrelated update noise; claude puts it on the result line.
    expect(classifyRunFailure(signals({
      stderr: 'note: a new version of codex is available\n',
      failureText: 'stream error: You have hit your usage limit.',
    }))).toMatchObject({kind: 'credits', retryable: true})
  })

  it('is a TASK failure when the executor ran and the task itself went wrong', () => {
    expect(classifyRunFailure(signals({
      failureText: 'Error: the file you asked me to read does not exist',
    }))).toEqual({kind: 'task', retryable: false, label: 'run failed'})
  })

  it('is a TASK failure when the run produced nothing to go on', () => {
    expect(classifyRunFailure(signals({exitCode: 2}))).toMatchObject({kind: 'task', retryable: false})
  })

  it('classifies a timeout by its cause like any failure', () => {
    // codex waits out a dropped network until it times out; the engine
    // replays only a run that produced no model output.
    expect(classifyRunFailure(signals({timedOut: true, failureText: 'Reconnecting... waiting for network (Connection failed: error sending request)'})))
      .toMatchObject({kind: 'network', retryable: true})
    expect(classifyRunFailure(signals({timedOut: true}))).toMatchObject({kind: 'task', retryable: false})
  })

  it('never reads the assistant\'s own words — only CLI-produced text', () => {
    // The guard is structural: `failureText` is empty for a successful run
    // (runner.ts / codexRunner.ts gate it on !ok), so a reply ABOUT rate
    // limits cannot reach the classifier. This pins the contract that the
    // classifier is given no other text channel to be fooled through.
    expect(Object.keys(signals()).sort()).toEqual(['exitCode', 'failureText', 'stderr', 'timedOut'])
  })

  it('does not read a bare ENOENT as a missing executor', () => {
    // A codex run with shell access can print ENOENT for its own reasons;
    // only the spawn-error SHAPE means "the CLI itself isn't there".
    expect(classifyRunFailure(signals({stderr: "cat: notes.md: ENOENT, no such file or directory"})))
      .toMatchObject({kind: 'task', retryable: false})
  })

  it('does not fire on a bare number that merely looks like a status code', () => {
    expect(classifyRunFailure(signals({failureText: 'processed 429 rows, then crashed'})))
      .toMatchObject({kind: 'task', retryable: false})
  })

  it('lets the structured cause overrule unrelated stderr noise', () => {
    // codexRunner folds its real message in FRONT of a stderr it documents
    // as carrying update notices. Classifying the concatenation let an
    // updater's "network error" upgrade a permanent task failure to
    // retryable — and a task that can only ever fail then re-ran forever.
    expect(classifyRunFailure(signals({
      failureText: 'file does not exist: /tmp/nope',
      stderr: 'file does not exist: /tmp/nope\nupdate check failed: network error',
    }))).toMatchObject({kind: 'task', retryable: false})
  })

  it('still falls back to stderr when the run produced no structured message', () => {
    // A process that dies before emitting one, and the spawn-error throws.
    expect(classifyRunFailure(signals({failureText: '', stderr: 'spawn claude ENOENT'})))
      .toMatchObject({kind: 'executor', retryable: true})
  })

  it('reads the bridge\'s disconnected-client wording', () => {
    // The bridge answers 503 with this body when the paired app tab drops,
    // and the client throws the body alone — the status is gone by the time
    // the text reaches the classifier, so the wording is the only handle.
    expect(classifyRunFailure(signals({stderr: 'Target client is not currently connected.'})))
      .toMatchObject({kind: 'network', retryable: true})
  })

  it.each(['channel listener replied 401', 'Context limit reached', 'Budget limit reached (--max-budget-usd)'])(
    'keeps %j a task failure', stderr => {
      expect(classifyRunFailure(signals({stderr}))).toMatchObject({kind: 'task', retryable: false})
    },
  )
})

describe('a missing working directory is not the missing-binary transient', () => {
  it('stays terminal, though node reports it with the same ENOENT', () => {
    // Deferred, it would never succeed and would pause the shared lane each time.
    expect(classifyRunFailure(signals({stderr: 'working directory does not exist: /nope'})))
      .toMatchObject({kind: 'task', retryable: false})
  })

  it('leaves the real missing-binary case retryable', () => {
    // The launchd-PATH transient this daemon exists to survive.
    expect(classifyRunFailure(signals({stderr: 'spawn claude ENOENT'})))
      .toMatchObject({kind: 'executor', retryable: true})
  })
})

describe('classifyThrown', () => {
  it.each([
    ['a missing binary', 'spawn claude ENOENT', 'executor'],
    ['a bridge command that timed out', 'Timed out waiting for runtime command get-subtree', 'network'],
    ['a closed channel listener', 'fetch failed', 'network'],
  ])('defers %s', (_name, message, kind) => {
    expect(classifyThrown(message)).toMatchObject({kind, retryable: true})
  })
})

describe('retryBackoffMs', () => {
  it('grows with consecutive failures and then holds at the cap', () => {
    expect([1, 2, 3, 4, 5, 50].map(retryBackoffMs))
      .toEqual([30_000, 60_000, 120_000, 300_000, 300_000, 300_000])
  })

  it('clamps a nonsense count to the first step instead of returning undefined', () => {
    expect(retryBackoffMs(0)).toBe(RETRY_BACKOFF_MS[0])
  })
})

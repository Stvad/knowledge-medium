import {describe, expect, it} from 'vitest'
import {classifyRunFailure, classifyThrown, retryBackoffMs} from '../src/runFailure'

const stderrOnly = (stderr: string) => classifyRunFailure({stderr, failureText: ''})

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
    ['a disconnected app tab', 'Target client is not currently connected.', 'network'],
    ['a bridge command that timed out', 'Timed out waiting for runtime command get-subtree', 'network'],
    ['a bridge the daemon cannot reach', 'fetch failed', 'network'],
    ['a missing executor binary', 'Error: spawn claude ENOENT', 'executor'],
    // Strings in the claude 2.1 and codex 0.177 binaries.
    ['a spent plan', "You've hit your limit · resets 4pm", 'credits'],
    ['spent usage credits', "You're out of usage credits", 'credits'],
    ['spent API credits, current wording', 'Credit balance too low · Add funds: https://example.invalid', 'credits'],
    ['spent extra usage', "You're out of extra usage", 'credits'],
    ['a model that needs credits', 'Fable 5 requires usage credits', 'credits'],
    ['a channel spend limit', "You've hit your channel's monthly spend limit.", 'credits'],
    ['a model at capacity', 'Selected model is at capacity. Please try a different model.', 'rate-limit'],
    ['server-side throttling', 'Server is temporarily limiting requests (not your usage limit)', 'rate-limit'],
    ['a 429 the CLI states as a status', 'Request rejected (status 429)', 'rate-limit'],
    ['a codex login that cannot refresh', 'Your access token could not be refreshed. Please log out and sign in again.', 'auth'],
    ['a dropped codex stream', 'stream disconnected before completion: idle timeout waiting for SSE', 'network'],
    ['a five-hour plan limit', "You've hit your 5-hour limit · resets 1:11pm (status 429)", 'credits'],
    ['a weekly plan limit', "You've hit your weekly limit · resets Dec 23 (status 429)", 'credits'],
    ['codex under load', 'We’re currently experiencing high demand, which may cause temporary errors.', 'rate-limit'],
    ['codex out of flex capacity', 'Flex capacity unavailable.', 'rate-limit'],
    ['a key without access, by status', 'API Error: 403 Your API key does not have permission to use the specified resource. (status 403)', 'auth'],
    ['no login at all', 'Not logged in · Please run /login', 'auth'],
    ['a server error, by status', 'API Error: 500 Internal server error. This is a server-side issue (status 500)', 'network'],
    ['an API that never answered', 'Request timed out. Check your internet connection and proxy settings', 'network'],
    ['codex waiting out the network', 'Reconnecting... waiting for network (Connection failed: error sending request)', 'network'],
  ])('defers %s', (_name, stderr, kind) => {
    expect(stderrOnly(stderr)).toMatchObject({kind, retryable: true})
  })

  it.each([
    ['a task error', 'Error: the file you asked me to read does not exist'],
    ['no output at all', ''],
    // Only the spawn-error shape means the CLI itself is missing.
    ['an ENOENT from the task', 'cat: notes.md: ENOENT, no such file or directory'],
    ['a missing working directory', 'working directory does not exist: /nope'],
    ['a number that only looks like a status', 'processed 429 rows, then crashed'],
    ['a channel listener refusal', 'channel listener replied 401'],
    ['a full context', 'Context limit reached'],
    ['a spent run budget', 'Budget limit reached (--max-budget-usd)'],
    ['a codex reply the content filter cut off', 'stream disconnected before completion: Incomplete response returned, reason: content_filter'],
  ])('keeps %s a task failure', (_name, stderr) => {
    expect(stderrOnly(stderr)).toMatchObject({kind: 'task', retryable: false})
  })

  it('reads the structured cause over stderr, and falls back to stderr without one', () => {
    expect(classifyRunFailure({
      stderr: 'note: a new version of codex is available\n',
      failureText: 'stream error: You have hit your usage limit.',
    })).toMatchObject({kind: 'credits'})
    expect(classifyRunFailure({
      failureText: 'file does not exist: /tmp/nope',
      stderr: 'update check failed: network error',
    })).toMatchObject({kind: 'task', retryable: false})
  })
})

it('classifies a thrown error by its message', () => {
  expect(classifyThrown('spawn claude ENOENT')).toMatchObject({kind: 'executor', retryable: true})
})

it('lengthens the pause with consecutive failures, up to a cap', () => {
  expect([1, 2, 3, 4, 5, 50].map(retryBackoffMs)).toEqual([30_000, 60_000, 120_000, 300_000, 300_000, 300_000])
})

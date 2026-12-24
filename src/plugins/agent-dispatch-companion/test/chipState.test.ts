// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { activityStateFor, chipActivityDetails, chipStateFor, chipTitle, compactActivityLabel, elapsedLabel, isDeferredRetry } from '../chipState.ts'
import { contentWithAgentMention } from '../askAgent.ts'

const chipTitleFor = (properties: Record<string, unknown>, nowMs = 1_000_000): string => {
  const chip = chipStateFor(properties)!
  return chipTitle(chip, activityStateFor(chip, nowMs), nowMs)
}

describe('chipStateFor', () => {
  it('returns null without a agent:status (including reply blocks and junk values)', () => {
    expect(chipStateFor(undefined)).toBeNull()
    expect(chipStateFor({})).toBeNull()
    expect(chipStateFor({'agent:reply': true})).toBeNull()
    expect(chipStateFor({'agent:status': 'garbage'})).toBeNull()
    expect(chipStateFor({'agent:status': 42})).toBeNull()
  })

  it('maps the daemon lifecycle states with their metadata', () => {
    expect(chipStateFor({
      'agent:status': 'running',
      'agent:updated-at': 1_000,
      'agent:attempts': 2,
    })).toEqual({kind: 'running', executor: 'claude', executorLabel: 'Claude', updatedAtMs: 1_000, attempts: 2, errorMessage: '', retryAfterMs: null, activity: '', activityAtMs: null, cancelling: false})

    expect(chipStateFor({'agent:status': 'done'})).toMatchObject({kind: 'done', attempts: 1})
    expect(chipStateFor({
      'agent:status': 'error',
      'agent:error': 'timed out after 600s',
    })).toMatchObject({kind: 'error', errorMessage: 'timed out after 600s'})
    expect(chipStateFor({
      'agent:status': 'running',
      'agent:activity': 'km: search',
      'agent:activity-at': 2_000,
    })).toMatchObject({kind: 'running', activity: 'km: search', activityAtMs: 2_000})
  })

  it('sanitizes malformed metadata instead of propagating it', () => {
    expect(chipStateFor({
      'agent:status': 'running',
      'agent:updated-at': 'yesterday',
      'agent:attempts': -3,
      'agent:activity': 42,
    })).toEqual({kind: 'running', executor: 'claude', executorLabel: 'Claude', updatedAtMs: null, attempts: 1, errorMessage: '', retryAfterMs: null, activity: '', activityAtMs: null, cancelling: false})
  })

  it('uses the persisted executor to label non-Claude runs', () => {
    expect(chipStateFor({'agent:status': 'running', 'agent:executor': 'codex'}))
      .toMatchObject({executor: 'codex', executorLabel: 'Codex'})
    expect(chipTitleFor({'agent:status': 'done', 'agent:executor': 'codex'}))
      .toContain('Codex replied')
  })

  it('reads a deferral only off a queued task with a due time, and says why it waits', () => {
    const deferred = {'agent:status': 'queued', 'agent:retry-after': 1_090_000, 'agent:error': 'executor is not authenticated — waiting to retry'}
    expect(isDeferredRetry(chipStateFor(deferred)!)).toBe(true)
    expect(chipTitleFor(deferred)).toBe('Claude could not run — executor is not authenticated — waiting to retry · retrying in 90s')
    expect(chipTitleFor({...deferred, 'agent:retry-after': 900_000})).toMatch(/· retrying$/)
    // A queued task waiting its turn, and a stale stamp on a finished one, are not deferrals.
    expect(isDeferredRetry(chipStateFor({'agent:status': 'queued'})!)).toBe(false)
    expect(isDeferredRetry(chipStateFor({'agent:status': 'queued', 'agent:retry-after': 0})!)).toBe(false)
    expect(isDeferredRetry(chipStateFor({'agent:status': 'done', 'agent:retry-after': 1_090_000})!)).toBe(false)
  })

  it('flags cancelling only for a running chip with a truthy agent:cancel', () => {
    expect(chipStateFor({'agent:status': 'running', 'agent:cancel': Date.now()})).toMatchObject({cancelling: true})
    expect(chipStateFor({'agent:status': 'running'})).toMatchObject({cancelling: false})
    // A leftover agent:cancel on a non-running block must not be surfaced —
    // the daemon only honors it while status is 'running'.
    expect(chipStateFor({'agent:status': 'done', 'agent:cancel': Date.now()})).toMatchObject({cancelling: false})
  })
})

describe('activityStateFor', () => {
  const now = 1_000_000

  it('warns only for km steps after the strict bridge-relative threshold', () => {
    const km = chipStateFor({
      'agent:status': 'running',
      'agent:activity': 'km: comments',
      'agent:activity-at': now - 20_000,
    })!
    expect(activityStateFor(km, now)).toMatchObject({ageLabel: '20s', stalled: false})
    expect(activityStateFor(km, now + 1)).toMatchObject({ageLabel: '21s', stalled: true})

    const other = chipStateFor({
      'agent:status': 'running',
      'agent:activity': 'Searching the web',
      'agent:activity-at': now - 10 * 60_000,
    })!
    expect(activityStateFor(other, now)).toMatchObject({ageLabel: '10m', stalled: false})
    expect(activityStateFor(other, now + 1)).toMatchObject({stalled: false})
    expect(chipTitle(other, activityStateFor(other, now + 1), now + 1)).not.toContain('No progress')
  })

  it('returns no step age for missing, invalid, zero, or empty activity', () => {
    for (const activityAt of [undefined, 'now', '1000', Number.NaN, Number.POSITIVE_INFINITY, 0, -1]) {
      const chip = chipStateFor({
        'agent:status': 'running',
        'agent:activity': 'km: comments',
        ...(activityAt === undefined ? {} : {'agent:activity-at': activityAt}),
      })!
      expect(chip.activityAtMs).toBeNull()
      expect(activityStateFor(chip, now)).toBeNull()
    }
    const noActivity = chipStateFor({'agent:status': 'running', 'agent:activity-at': now - 90_000})!
    expect(activityStateFor(noActivity, now)).toBeNull()
  })

  it('clamps future timestamps to zero age and suppresses warnings while cancelling or not running', () => {
    const future = chipStateFor({
      'agent:status': 'running',
      'agent:activity': 'km: comments',
      'agent:activity-at': now + 90_000,
    })!
    expect(activityStateFor(future, now)).toMatchObject({ageLabel: '0s', stalled: false})

    const cancelling = chipStateFor({
      'agent:status': 'running', 'agent:activity': 'km: comments',
      'agent:activity-at': now - 120_000, 'agent:cancel': true,
    })!
    expect(activityStateFor(cancelling, now)).toBeNull()
    for (const status of ['queued', 'done', 'error'] as const) {
      const chip = chipStateFor({
        'agent:status': status, 'agent:activity': 'km: comments',
        'agent:activity-at': now - 120_000,
      })!
      expect(activityStateFor(chip, now)).toBeNull()
    }
  })
})

describe('chipTitle', () => {
  it('surfaces the error message and retry attempts', () => {
    expect(chipTitleFor({'agent:status': 'error', 'agent:error': 'exit 1: boom'}))
      .toContain('exit 1: boom')
    expect(chipTitleFor({'agent:status': 'running', 'agent:attempts': 3}))
      .toContain('attempt 3')
  })

  it('appends the activity label for a running chip when present', () => {
    const withActivity = chipTitleFor({'agent:status': 'running', 'agent:activity': 'Searching the web'})
    expect(withActivity).toContain('Searching the web')
    const withoutActivity = chipTitleFor({'agent:status': 'running'})
    expect(withoutActivity).not.toContain('—')
  })

  it('says why a queued chip is waiting when the daemon gave a reason', () => {
    expect(chipTitleFor({'agent:status': 'queued', 'agent:activity': 'waiting for the run already going in this thread'}))
      .toBe('Queued for Claude — waiting for the run already going in this thread')
    expect(chipTitleFor({'agent:status': 'queued'})).toBe('Queued for Claude')
  })

  it('says a running chip is being cancelled, since the pill has no room for the executor then', () => {
    expect(chipTitleFor({'agent:status': 'running', 'agent:cancel': 1}))
      .toBe('Cancelling the Claude run')
  })
})

describe('compactActivityLabel and chipActivityDetails', () => {
  it('maps known activities compactly and keeps unknown km tools neutral', () => {
    expect(compactActivityLabel('km: get_block')).toBe('Reading')
    expect(compactActivityLabel('km: update_block')).toBe('Writing')
    expect(compactActivityLabel('km: search')).toBe('Search')
    expect(compactActivityLabel('Searching the web')).toBe('Search')
    expect(compactActivityLabel('Fetching a page')).toBe('Fetching')
    expect(compactActivityLabel('Thinking')).toBe('Thinking')
    expect(compactActivityLabel('Running a command')).toBe('Running')
    expect(compactActivityLabel('km: future_tool')).toBe('Working')
    expect(compactActivityLabel('km: constructor')).toBe('Working')
  })

  it('keeps total time available before the first step and omits it without a claim timestamp', () => {
    expect(chipTitleFor({'agent:status': 'running', 'agent:updated-at': 88_000}, 100_000))
      .toContain('Working · 12s total')
    const withoutClaim = chipStateFor({
      'agent:status': 'running', 'agent:activity': 'Thinking', 'agent:activity-at': 97_000,
    })!
    expect(chipActivityDetails(withoutClaim, activityStateFor(withoutClaim, 100_000), 100_000))
      .toBe('Thinking · 3s on this step')
  })

  it('labels step and total durations separately, omitting an absent step age', () => {
    const chip = chipStateFor({
      'agent:status': 'running',
      'agent:updated-at': 88_000,
      'agent:activity': 'km: get_block',
      'agent:activity-at': 97_000,
    })!
    expect(chipActivityDetails(chip, activityStateFor(chip, 100_000), 100_000))
      .toBe('Reading: km: get_block · 3s on this step · 12s total')
    const withoutStepStart = chipStateFor({
      'agent:status': 'running',
      'agent:updated-at': 90_000,
      'agent:activity': 'km: future_tool',
    })!
    expect(chipActivityDetails(withoutStepStart, activityStateFor(withoutStepStart, 100_000), 100_000))
      .toBe('Working: km: future_tool · 10s total')
  })
})

describe('elapsedLabel', () => {
  it('steps up a unit before the number reaches three digits', () => {
    expect(elapsedLabel(0)).toBe('0s')
    expect(elapsedLabel(99)).toBe('99s')
    expect(elapsedLabel(100)).toBe('2m')
    expect(elapsedLabel(99 * 60)).toBe('99m')
    expect(elapsedLabel(99.5 * 60)).toBe('2h')
    expect(elapsedLabel(5 * 3600)).toBe('5h')
  })

  it('stays three characters wide for any run shorter than 100 hours', () => {
    for (let seconds = 0; seconds < 99 * 3600; seconds += 7) {
      expect(elapsedLabel(seconds).length).toBeLessThanOrEqual(3)
    }
  })
})

describe('contentWithAgentMention', () => {
  it('appends the mention once, preserving existing content', () => {
    expect(contentWithAgentMention('')).toBe('[[claude]]')
    expect(contentWithAgentMention('summarize this  ')).toBe('summarize this [[claude]]')
    expect(contentWithAgentMention('already [[claude]] here')).toBe('already [[claude]] here')
    expect(contentWithAgentMention('case [[CLAUDE]] variant')).toBe('case [[CLAUDE]] variant')
  })
})

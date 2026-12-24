import {describe, expect, it} from 'vitest'
import {
  decidePending,
  diffQueryRows,
  findThreadSession,
  isMention,
  MAX_ATTEMPTS,
  MAX_CURSOR_IDS,
  STALE_RUNNING_MS,
  type BlockView,
} from '../src/watchers'
import {PROPS} from '../src/config'

const NOW = 1_800_000_000_000

const block = (overrides: Partial<BlockView> = {}): BlockView => ({
  id: 'block-1',
  content: '[[claude]] do the thing',
  properties: {},
  ...overrides,
})

describe('decidePending', () => {
  it('marks an unseen mention block as pending', () => {
    expect(decidePending({source: block(), nowMs: NOW}))
      .toEqual({pending: true, reason: 'pending'})
  })

  it.each(['done', 'error'] as const)('skips blocks already claimed with status=%s', status => {
    const source = block({properties: {[PROPS.status]: status}})
    expect(decidePending({source, nowMs: NOW}).pending).toBe(false)
  })

  describe('a task deferred after a retryable infrastructure failure', () => {
    const deferred = (retryAfter: unknown, extra: Record<string, unknown> = {}) =>
      block({properties: {[PROPS.status]: 'queued', [PROPS.retryAfter]: retryAfter, ...extra}})

    it('waits out agent:retry-after, then is pending like any queued task', () => {
      expect(decidePending({source: deferred(NOW + 30_000), nowMs: NOW})).toEqual({pending: false, reason: 'retry-waiting'})
      expect(decidePending({source: deferred(NOW), nowMs: NOW})).toEqual({pending: true, reason: 'pending'})
    })

    it('runs at once when a person asked for a retry', () => {
      expect(decidePending({source: deferred(NOW + 30_000, {[PROPS.retryAt]: NOW - 1}), nowMs: NOW}))
        .toEqual({pending: true, reason: 'pending'})
    })

    it('treats an unreadable retry-after as due rather than stranding the task', () => {
      for (const retryAfter of [undefined, 0, 'soon', Number.NaN]) {
        expect(decidePending({source: deferred(retryAfter), nowMs: NOW}).pending).toBe(true)
      }
    })
  })

  it('keeps a queued block pending, behind the same edit gates as an unclaimed one', () => {
    const queued = block({properties: {[PROPS.status]: 'queued'}})
    expect(decidePending({source: queued, nowMs: NOW})).toEqual({pending: true, reason: 'pending'})

    const typing = block({properties: {[PROPS.status]: 'queued'}, editedAtMs: NOW - 100})
    expect(decidePending({source: typing, nowMs: NOW, settleMs: 5_000}).reason).toBe('still-typing')
  })

  it('skips a fresh running block but re-queues a stale one (crashed run)', () => {
    const fresh = block({properties: {[PROPS.status]: 'running', [PROPS.updatedAt]: NOW - 1_000}})
    expect(decidePending({source: fresh, nowMs: NOW}).pending).toBe(false)

    const stale = block({properties: {[PROPS.status]: 'running', [PROPS.updatedAt]: NOW - STALE_RUNNING_MS}})
    expect(decidePending({source: stale, nowMs: NOW}))
      .toEqual({pending: true, reason: 'stale-running'})
  })

  it.each([undefined, String(NOW)])('treats a running claim with invalid timestamp %s as stale', updatedAt => {
    const source = block({properties: {[PROPS.status]: 'running', [PROPS.updatedAt]: updatedAt}})
    expect(decidePending({source, nowMs: NOW}).pending).toBe(true)
  })

  it('parks stale-running blocks once attempts are exhausted (caps the requeue/bill loop)', () => {
    const source = block({properties: {
      [PROPS.status]: 'running',
      [PROPS.updatedAt]: NOW - STALE_RUNNING_MS,
      [PROPS.attempts]: MAX_ATTEMPTS,
    }})
    expect(decidePending({source, nowMs: NOW}))
      .toEqual({pending: false, reason: 'attempts-exhausted'})
  })

  it('never triggers on daemon-authored replies, but DOES fire for user follow-ups nested under one', () => {
    const reply = block({properties: {[PROPS.reply]: true}})
    expect(decidePending({source: reply, nowMs: NOW}).reason).toBe('is-reply')

    // A mention typed under Claude's reply is a user-authored follow-up;
    // the old blanket "inside-reply" ban blocked the most natural thread
    // placement.
    const followUp = block({id: 'follow-up', parentId: 'reply-1'})
    expect(decidePending({source: followUp, nowMs: NOW}).pending).toBe(true)
  })

  it('waits out the settle window so an in-flight edit is not claimed', () => {
    const typing = block({editedAtMs: NOW - 500})
    expect(decidePending({source: typing, nowMs: NOW, settleMs: 1_000}))
      .toEqual({pending: false, reason: 'still-typing'})

    const settled = block({editedAtMs: NOW - 1_500})
    expect(decidePending({source: settled, nowMs: NOW, settleMs: 1_000}).pending).toBe(true)

    // No edit timestamp available → don't block on it.
    expect(decidePending({source: block(), nowMs: NOW, settleMs: 1_000}).pending).toBe(true)
  })

  describe('a block open in an editor', () => {
    // The editor's last write to its ui-state row: focus moves, caret moves.
    const hold = {settleMs: 1_000, editHoldMs: 120_000, nowMs: NOW, editingActiveAtMs: NOW - 5_000}

    it('holds past the settle window while the user pauses to think', () => {
      expect(decidePending({...hold, source: block({editedAtMs: NOW - 60_000})}))
        .toEqual({pending: false, reason: 'being-edited'})
    })

    it('fires as soon as the block leaves the editor', () => {
      expect(decidePending({...hold, editingActiveAtMs: null, source: block({editedAtMs: NOW - 1_500})}).pending).toBe(true)
    })

    it('holds an old mention the user has just gone back into', () => {
      expect(decidePending({...hold, source: block({editedAtMs: NOW - 600_000})}).reason).toBe('being-edited')
    })

    it('gives up once neither the text nor the editor has moved for the cap', () => {
      const idle = {...hold, editingActiveAtMs: NOW - 120_000}
      expect(decidePending({...idle, source: block({editedAtMs: NOW - 130_000})}).pending).toBe(true)
      // A device that vanished mid-edit leaves its flag set forever.
      expect(decidePending({...idle, editingActiveAtMs: NOW - 30 * 86_400_000, source: block({editedAtMs: NOW - 130_000})}).pending)
        .toBe(true)
    })

    it('holds while the text moves, even if the editor has not written lately', () => {
      expect(decidePending({...hold, editingActiveAtMs: NOW - 200_000, source: block({editedAtMs: NOW - 1_500})}).reason)
        .toBe('being-edited')
    })

    it('holds a mention of unknown edit time only while the editor is active', () => {
      expect(decidePending({...hold, source: block()}).reason).toBe('being-edited')
      expect(decidePending({...hold, editingActiveAtMs: null, source: block()}).pending).toBe(true)
    })

    it('an ask overrides the hold for the text it was made with, but not the settle window', () => {
      const asked = {[PROPS.askedAt]: NOW - 60_000}
      expect(decidePending({...hold, source: block({properties: asked, editedAtMs: NOW - 60_000})}).pending).toBe(true)
      expect(decidePending({...hold, source: block({properties: asked, editedAtMs: NOW - 59_500})}).pending).toBe(true)
      expect(decidePending({...hold, source: block({properties: {[PROPS.askedAt]: NOW - 500}, editedAtMs: NOW - 500})}).reason)
        .toBe('still-typing')
    })

    it('an ask stops overriding the hold once the user writes on', () => {
      const asked = {[PROPS.askedAt]: NOW - 600_000}
      expect(decidePending({...hold, source: block({properties: asked, editedAtMs: NOW - 60_000})}).reason).toBe('being-edited')
    })

    it('holds nothing that is not a pending mention', () => {
      const claimed = block({properties: {[PROPS.status]: 'done'}, editedAtMs: NOW - 500})
      expect(decidePending({...hold, source: claimed}).reason).toBe('already-processed')
      const preBaseline = block({editedAtMs: NOW - 10_000})
      expect(decidePending({...hold, source: preBaseline, baselineMs: NOW - 5_000}).reason).toBe('pre-baseline')
    })
  })

  it('ignores foreign statuses (does not choke on user-set values)', () => {
    const source = block({properties: {[PROPS.status]: 'weird-user-value'}})
    expect(decidePending({source, nowMs: NOW}).pending).toBe(true)
  })

  it('skips unclaimed blocks last edited before the watcher baseline (history is not a backlog)', () => {
    const old = block({editedAtMs: NOW - 60_000})
    expect(decidePending({source: old, nowMs: NOW, baselineMs: NOW - 30_000}))
      .toEqual({pending: false, reason: 'pre-baseline'})

    const edited = block({editedAtMs: NOW - 10_000})
    expect(decidePending({source: edited, nowMs: NOW, baselineMs: NOW - 30_000}).pending).toBe(true)
  })

  it('with a baseline set, an UNKNOWN edit time is treated as old (firing on "cannot tell" is the billed direction)', () => {
    expect(decidePending({source: block(), nowMs: NOW, baselineMs: NOW - 30_000}))
      .toEqual({pending: false, reason: 'pre-baseline'})
  })

  it('the baseline never gates claimed lifecycle: a stale running block still re-queues', () => {
    const stale = block({
      editedAtMs: NOW - STALE_RUNNING_MS * 2,
      properties: {[PROPS.status]: 'running', [PROPS.updatedAt]: NOW - STALE_RUNNING_MS},
    })
    expect(decidePending({source: stale, nowMs: NOW, baselineMs: NOW}))
      .toEqual({pending: true, reason: 'stale-running'})
  })
})

describe('isMention', () => {
  it('excludes a backlink only when attribution is its sole reference', () => {
    expect(isMention(['attribution:creators', 'attribution:editors'])).toBe(false)
    expect(isMention(['', 'attribution:editors'])).toBe(true)
    expect(isMention(['assignee'])).toBe(true)
  })

  it('counts a backlink with no reported fields as a mention', () => {
    expect(isMention([])).toBe(true)
    expect(isMention(undefined)).toBe(true)
  })
})

describe('findThreadSession', () => {
  it('prefers the source block session, then the nearest ancestor', () => {
    const source = block({properties: {[PROPS.session]: 'sess-self'}})
    const near = block({id: 'a', properties: {[PROPS.session]: 'sess-near'}})
    const far = block({id: 'b', properties: {[PROPS.session]: 'sess-far'}})

    expect(findThreadSession(source, [near, far])).toBe('sess-self')
    expect(findThreadSession(block(), [near, far])).toBe('sess-near')
    expect(findThreadSession(block(), [])).toBeNull()
  })

  it('ignores empty/non-string session values', () => {
    const source = block({properties: {[PROPS.session]: ''}})
    const ancestor = block({id: 'a', properties: {[PROPS.session]: 42}})
    expect(findThreadSession(source, [ancestor])).toBeNull()
  })
})

describe('diffQueryRows', () => {
  it('establishes a baseline on first run without firing', () => {
    const diff = diffQueryRows([{id: 'a'}, {id: 'b'}], null)
    expect(diff.newRows).toEqual([])
    expect(diff.seenIds).toEqual(['a', 'b'])
  })

  it('fires only for ids not previously seen', () => {
    const diff = diffQueryRows([{id: 'a'}, {id: 'c', extra: 1}], ['a', 'b'])
    expect(diff.newRows).toEqual([{id: 'c', extra: 1}])
    // Cursor is a set; ordering is eviction priority (visible ids last).
    expect([...diff.seenIds].sort()).toEqual(['a', 'b', 'c'])
  })

  it('keeps the cursor a UNION: rows rotating out of a LIMIT window are not re-fired on re-entry', () => {
    // 'a' leaves the result set (e.g. LIMIT window rotation)…
    const rotatedOut = diffQueryRows([{id: 'b'}, {id: 'c'}], ['a', 'b'])
    expect(rotatedOut.newRows).toEqual([{id: 'c'}])
    expect(rotatedOut.seenIds).toContain('a')

    // …and re-enters later: must NOT fire (and bill) again.
    const rotatedBack = diffQueryRows([{id: 'a'}, {id: 'b'}], rotatedOut.seenIds)
    expect(rotatedBack.newRows).toEqual([])
  })

  it('bounds the cursor, forgetting oldest ids first', () => {
    const prev = Array.from({length: MAX_CURSOR_IDS}, (_, index) => `old-${index}`)
    const diff = diffQueryRows([{id: 'brand-new'}], prev)
    expect(diff.seenIds).toHaveLength(MAX_CURSOR_IDS)
    expect(diff.seenIds.at(-1)).toBe('brand-new')
    expect(diff.seenIds).not.toContain('old-0')
  })

  it('never evicts currently-visible ids from the cursor (they would re-fire next poll)', () => {
    const prev = Array.from({length: MAX_CURSOR_IDS}, (_, index) => `old-${index}`)
    // Half the old ids still visible + an equal batch of new ids — the
    // total is exactly the cap, so this is NOT oversized, but a naive
    // append+slice would evict visible old ids from the front.
    const rows = [
      ...Array.from({length: MAX_CURSOR_IDS / 2}, (_, index) => ({id: `old-${index}`})),
      ...Array.from({length: MAX_CURSOR_IDS / 2}, (_, index) => ({id: `new-${index}`})),
    ]
    const diff = diffQueryRows(rows, prev)
    expect(diff.newRows).toHaveLength(MAX_CURSOR_IDS / 2)
    expect(diff.seenIds).toContain('old-0')
    // A re-poll of the identical result set must fire nothing.
    expect(diffQueryRows(rows, diff.seenIds).newRows).toEqual([])
  })

  it('refuses to diff an oversized result set instead of flapping the cursor window', () => {
    const rows = Array.from({length: MAX_CURSOR_IDS + 1}, (_, index) => ({id: `r-${index}`}))

    // First run: the full set can't be baselined — stay unbaselined, fire nothing.
    const first = diffQueryRows(rows, null)
    expect(first.oversized).toBe(true)
    expect(first.newRows).toEqual([])

    // Later runs: keep the existing cursor untouched, fire nothing —
    // a truncated-window diff would mark dropped ids "new" every tick.
    const later = diffQueryRows(rows, ['r-0'])
    expect(later.oversized).toBe(true)
    expect(later.newRows).toEqual([])
    expect(later.seenIds).toEqual(['r-0'])
  })

  it('counts and skips rows without a stable id', () => {
    const diff = diffQueryRows([{id: 'a'}, {name: 'no-id'}, 42], [])
    expect(diff.newRows).toEqual([{id: 'a'}])
    expect(diff.invalidRows).toBe(2)
  })
})

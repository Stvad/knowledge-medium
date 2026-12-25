// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { closeComposer, openComposer, updateComposer } from '@/plugins/annotations/uiStore'
import { withMirrorRunLock } from '@/plugins/db-mirror/runLock'
import { holdTab, holdTabWhile, isTabHeld } from '../tabHold'
import { showProgress } from '../toast'

vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), {loading: vi.fn(() => 'id'), success: vi.fn(), error: vi.fn(), dismiss: vi.fn()}),
}))

afterEach(() => { expect(isTabHeld()).toBe(false) })

describe('holdTab', () => {
  it('holds until every holder has released, however often one does', () => {
    const first = holdTab()
    const second = holdTab()
    first()
    first()
    expect(isTabHeld()).toBe(true)
    second()
    expect(isTabHeld()).toBe(false)
  })

  it('releases when the work fails', async () => {
    await expect(holdTabWhile(async () => { throw new Error('nope') })).rejects.toThrow('nope')
    expect(isTabHeld()).toBe(false)
  })
})

describe('what holds the tab', () => {
  it.each<['done' | 'fail', string]>([['done', 'Finished'], ['fail', 'Failed']])(
    'a progress job, until it reports %s', (outcome, message) => {
      const progress = showProgress('Working…')
      expect(isTabHeld()).toBe(true)
      progress[outcome](message)
      expect(isTabHeld()).toBe(false)
    })

  it.each(['draft', 'replacement'] as const)('an edit suggestion once its %s is typed', field => {
    openComposer('key', 'target', {quote: 'text'} as Parameters<typeof openComposer>[2])
    expect(isTabHeld()).toBe(false)

    updateComposer('key', {[field]: 'typed'})
    expect(isTabHeld()).toBe(true)

    closeComposer('key')
    expect(isTabHeld()).toBe(false)
  })

  it('a database mirror run', async () => {
    expect(await withMirrorRunLock('notes.db', async () => isTabHeld())).toBe(true)
  })
})

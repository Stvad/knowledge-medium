// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { closeConversionFlow, openConversionFlow } from '@/components/workspace/conversion/conversionFlowStore'
import { closeComposer, openComposer } from '@/plugins/annotations/uiStore'
import { withMirrorRunLock } from '@/plugins/db-mirror/runLock'
import { __resetDialogsForTests, getDialogQueue, openDialog } from '../dialogs'
import { holdTab, holdTabWhile, isTabHeld } from '../tabHold'
import { showProgress } from '../toast'

vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), {loading: vi.fn(() => 'id'), success: vi.fn(), error: vi.fn(), dismiss: vi.fn()}),
}))

afterEach(() => {
  __resetDialogsForTests()
  expect(isTabHeld()).toBe(false)
})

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

const anchor = {quote: 'text'} as Parameters<typeof openComposer>[2]

describe('what holds the tab', () => {
  it.each<[string, () => () => void]>([
    ['an open dialog', () => {
      void openDialog(() => null)
      return () => getDialogQueue()[0].finalize(null)
    }],
    ['a job that finishes', () => {
      const progress = showProgress('Working…')
      return () => progress.done()
    }],
    ['a job that fails', () => {
      const progress = showProgress('Working…')
      return () => progress.fail('No')
    }],
    ['the conversion flow', () => {
      openConversionFlow({userId: 'u', workspaceId: 'w', workspaceName: null})
      openConversionFlow({userId: 'u', workspaceId: 'w2', workspaceName: null})
      return closeConversionFlow
    }],
    ['an edit suggestion being written', () => {
      openComposer('key', 'target', anchor)
      openComposer('key', 'target', anchor)
      return () => closeComposer('key')
    }],
  ])('%s', (_, begin) => {
    const end = begin()
    expect(isTabHeld()).toBe(true)
    end()
    expect(isTabHeld()).toBe(false)
  })

  it('a database mirror run', async () => {
    expect(await withMirrorRunLock('notes.db', async () => isTabHeld())).toBe(true)
  })
})

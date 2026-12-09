// @vitest-environment happy-dom
/**
 * Integration test for the global prompt surface — the reconciliation the
 * reported bug lived in: enabling/dismissing one extension's prompt must act
 * on THAT extension only, and a dismissal must persist.
 *
 * We drive the real `ExtensionPromptSurface` mount against the real approval
 * store (via context) and the real dismissal singleton, mocking only the
 * leaf effects (toast rendering, approval write, runtime refresh) so we can
 * observe which extension each call targets.
 */
import {render, waitFor} from '@testing-library/react'
import {act} from 'react'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {
  ExtensionApprovalStatusProvider,
  ExtensionApprovalStatusStore,
} from '@/extensions/extensionApprovalStatus.js'
import {markUnderReview} from '@/extensions/extensionsUnderReview.js'
import {extensionPromptDismissals} from '../dismissals.js'
import {ExtensionPromptSurface} from '../index.js'
import {extensionPromptStore} from '../store.js'
import type {ToastOptions} from '@/utils/toast.js'

const showInfo = vi.hoisted(() => vi.fn())
const dismissToast = vi.hoisted(() => vi.fn())
vi.mock('@/utils/toast.js', () => ({showInfo, dismissToast}))

const approveExtensionHere = vi.hoisted(() => vi.fn().mockResolvedValue(true))
vi.mock('@/extensions/approveExtensionHere.js', () => ({approveExtensionHere}))

const refreshAppRuntime = vi.hoisted(() => vi.fn())
vi.mock('@/facets/runtimeEvents.js', () => ({refreshAppRuntime}))

const repo = {} as never
vi.mock('@/context/repo.js', () => ({useRepo: () => repo}))

/** The options passed to the most recent showInfo for a given toast id. */
const optsFor = (blockId: string): ToastOptions => {
  const call = [...showInfo.mock.calls]
    .reverse()
    .find((c) => c[1]?.id === `ext-approval:${blockId}`)
  if (!call) throw new Error(`no toast shown for ${blockId}`)
  return call[1] as ToastOptions
}

/** Click a toast's action button with a fake event (as sonner would), and
 *  return the event so the caller can assert `preventDefault` — the mechanism
 *  that keeps the toast open instead of letting sonner dismiss it. */
const clickAction = (blockId: string): {preventDefault: ReturnType<typeof vi.fn>} => {
  const event = {preventDefault: vi.fn()}
  optsFor(blockId).action?.onClick(event)
  return event
}

const renderSurface = (store: ExtensionApprovalStatusStore) =>
  render(
    <ExtensionApprovalStatusProvider store={store}>
      <ExtensionPromptSurface />
    </ExtensionApprovalStatusProvider>,
  )

describe('ExtensionPromptSurface', () => {
  beforeEach(() => {
    localStorage.clear()
    extensionPromptDismissals.reloadFromStorage()
    vi.clearAllMocks()
  })
  afterEach(() => vi.restoreAllMocks())

  it('shows one keyed toast per pending extension', async () => {
    const store = new ExtensionApprovalStatusStore()
    store.report('matrix', {kind: 'needs-approval', name: 'Matrix', liveSource: 'SRC', liveHash: 'hm'})
    store.report('readwise', {
      kind: 'update-available',
      name: 'Readwise',
      liveSource: 'SRC', liveHash: 'hr',
      approvedHash: 'h0',
    })
    renderSurface(store)

    await waitFor(() => {
      expect(showInfo).toHaveBeenCalledWith(
        expect.stringContaining('Matrix'),
        expect.objectContaining({id: 'ext-approval:matrix'}),
      )
      expect(showInfo).toHaveBeenCalledWith(
        expect.stringContaining('Readwise'),
        expect.objectContaining({id: 'ext-approval:readwise'}),
      )
    })
    // The needs-approval primary is "Enable"; the update one is "Update".
    expect(optsFor('matrix').action?.label).toBe('Enable')
    expect(optsFor('readwise').action?.label).toBe('Update')
  })

  it('offers Pin imports and forwards the revision displayed by the toast', async () => {
    const store = new ExtensionApprovalStatusStore()
    const prompt = {
      kind: 'imports-unpinned' as const, name: 'Fixture', liveSource: 'source', liveHash: 'hash', hasStaticUnpinnedImports: true,
    }
    store.report('fixture', prompt)
    renderSurface(store)
    await waitFor(() => expect(optsFor('fixture').action?.label).toBe('Pin imports'))
    expect(showInfo).toHaveBeenLastCalledWith(expect.not.stringContaining('Use a static import'), expect.anything())
    await act(async () => { clickAction('fixture') })
    expect(approveExtensionHere).toHaveBeenCalledWith(repo, 'fixture', expect.objectContaining(prompt))
  })

  it('explains how to pin a dynamic-only import without offering a broken action', async () => {
    const store = new ExtensionApprovalStatusStore()
    store.report('fixture', {
      kind: 'imports-unpinned', name: 'Fixture', liveSource: 'source', liveHash: 'hash', hasStaticUnpinnedImports: false,
    })
    renderSurface(store)

    await waitFor(() => expect(showInfo).toHaveBeenCalledWith(expect.stringContaining('Use a static import'), expect.anything()))
    expect(optsFor('fixture').action).toBeUndefined()
  })

  it('adds the live import warning to an existing Update toast for the same revision', async () => {
    const store = new ExtensionApprovalStatusStore()
    const revision = {kind: 'update-available' as const, name: 'Fixture', liveSource: 'source', liveHash: 'hash', approvedHash: 'old'}
    store.report('fixture', revision)
    renderSurface(store)
    await waitFor(() => expect(optsFor('fixture').action?.label).toBe('Update'))
    expect(showInfo).toHaveBeenLastCalledWith(expect.not.stringContaining('loads imports from a live URL'), expect.anything())

    act(() => store.report('fixture', {...revision, importsUnpinned: true}))
    await waitFor(() => expect(showInfo).toHaveBeenLastCalledWith(expect.stringContaining('older approved version loads imports from a live URL'), expect.anything()))
    expect(optsFor('fixture').action?.label).toBe('Update')
  })

  it('dismissing one extension hides ONLY it, and persists — the repro', async () => {
    const store = new ExtensionApprovalStatusStore()
    store.report('matrix', {kind: 'needs-approval', name: 'Matrix', liveSource: 'SRC', liveHash: 'hm'})
    store.report('readwise', {kind: 'needs-approval', name: 'Readwise', liveSource: 'SRC', liveHash: 'hr'})
    renderSurface(store)

    await waitFor(() => expect(showInfo).toHaveBeenCalledTimes(2))

    // Click "Dismiss" on Matrix's toast.
    act(() => optsFor('matrix').cancel?.onClick())

    // Matrix's toast is torn down; Readwise's is not.
    await waitFor(() =>
      expect(dismissToast).toHaveBeenCalledWith('ext-approval:matrix'),
    )
    expect(dismissToast).not.toHaveBeenCalledWith('ext-approval:readwise')

    // The dismissal is persisted for Matrix only (survives a reload).
    expect(extensionPromptDismissals.isDismissed('matrix', 'hm')).toBe(true)
    expect(extensionPromptDismissals.isDismissed('readwise', 'hr')).toBe(false)

    // Design C: Matrix still sits in the chip's published set (a quiet row),
    // now flagged dismissed — the toast is gone but it stays discoverable.
    const published = extensionPromptStore.getSnapshot()
    expect(published.find((p) => p.blockId === 'matrix')).toMatchObject({
      dismissed: true,
    })
    expect(published.find((p) => p.blockId === 'readwise')).toMatchObject({
      dismissed: false,
    })
  })

  it('dismisses open toasts when the surface unmounts (plugin toggled off)', async () => {
    const store = new ExtensionApprovalStatusStore()
    store.report('matrix', {kind: 'needs-approval', name: 'Matrix', liveSource: 'SRC', liveHash: 'hm'})
    store.report('readwise', {kind: 'needs-approval', name: 'Readwise', liveSource: 'SRC', liveHash: 'hr'})
    const {unmount} = renderSurface(store)

    await waitFor(() => expect(showInfo).toHaveBeenCalledTimes(2))

    act(() => unmount())

    // Infinite-duration toasts live in Sonner's portal, so unmount must tear
    // them down explicitly or they'd linger after the plugin is disabled.
    expect(dismissToast).toHaveBeenCalledWith('ext-approval:matrix')
    expect(dismissToast).toHaveBeenCalledWith('ext-approval:readwise')
  })

  it('Enable approves the clicked extension by its own blockId', async () => {
    const store = new ExtensionApprovalStatusStore()
    store.report('matrix', {kind: 'needs-approval', name: 'Matrix', liveSource: 'SRC', liveHash: 'hm'})
    store.report('readwise', {kind: 'needs-approval', name: 'Readwise', liveSource: 'SRC', liveHash: 'hr'})
    renderSurface(store)

    await waitFor(() => expect(showInfo).toHaveBeenCalledTimes(2))

    let event!: {preventDefault: ReturnType<typeof vi.fn>}
    await act(async () => {
      event = clickAction('matrix')
      await Promise.resolve()
    })

    // preventDefault keeps the toast open; we own dismissal (via the refresh).
    expect(event.preventDefault).toHaveBeenCalledTimes(1)
    expect(approveExtensionHere).toHaveBeenCalledWith(repo, 'matrix', expect.objectContaining({name: 'Matrix', liveSource: 'SRC', liveHash: 'hm'}))
    expect(approveExtensionHere).not.toHaveBeenCalledWith(
      repo,
      'readwise',
      expect.anything(),
    )
    await waitFor(() => expect(refreshAppRuntime).toHaveBeenCalledTimes(1))
  })

  it('keeps the toast open (no re-show, no dismiss) when the approval fails', async () => {
    approveExtensionHere.mockResolvedValueOnce(false)
    const store = new ExtensionApprovalStatusStore()
    store.report('matrix', {kind: 'needs-approval', name: 'Matrix', liveSource: 'SRC', liveHash: 'hm'})
    renderSurface(store)

    await waitFor(() => expect(showInfo).toHaveBeenCalledTimes(1))

    // preventDefault keeps the toast mounted, so a failed approval needs no
    // re-show (re-showing under the same id loses sonner's ~200ms id-removal
    // race). The toast just stays as the retry affordance.
    let event!: {preventDefault: ReturnType<typeof vi.fn>}
    await act(async () => {
      event = clickAction('matrix')
      await Promise.resolve()
    })

    expect(event.preventDefault).toHaveBeenCalledTimes(1)
    expect(refreshAppRuntime).not.toHaveBeenCalled()
    // No teardown and no re-show — the single original toast is left in place.
    expect(dismissToast).not.toHaveBeenCalledWith('ext-approval:matrix')
    expect(
      showInfo.mock.calls.filter((c) => c[1]?.id === 'ext-approval:matrix'),
    ).toHaveLength(1)
  })

  it('hides an extension’s toast while its review dialog is open, and brings it back when declined', async () => {
    const store = new ExtensionApprovalStatusStore()
    store.report('matrix', {kind: 'needs-approval', name: 'Matrix', liveSource: 'SRC', liveHash: 'hm'})
    store.report('readwise', {kind: 'needs-approval', name: 'Readwise', liveSource: 'SRC', liveHash: 'hr'})
    renderSurface(store)
    await waitFor(() => expect(showInfo).toHaveBeenCalledTimes(2))

    let release!: () => void
    act(() => { release = markUnderReview('matrix') })
    await waitFor(() => expect(dismissToast).toHaveBeenCalledWith('ext-approval:matrix'))
    expect(dismissToast).not.toHaveBeenCalledWith('ext-approval:readwise')

    act(() => release())
    await waitFor(() =>
      expect(showInfo.mock.calls.filter((c) => c[1]?.id === 'ext-approval:matrix')).toHaveLength(2),
    )
  })
})

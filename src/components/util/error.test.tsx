// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ErrorBoundary } from 'react-error-boundary'

// The sentinel's fallback (LocalDbCorruptionFallback) pulls in Login hooks +
// recovery plumbing; stub them so this test stays about the routing path.
vi.mock('@/components/Login.js', () => ({
  useSignOut: () => vi.fn(),
  useIsLocalOnly: () => false,
  useUser: () => ({id: 'user-1', name: 'Alice'}),
}))
vi.mock('@/utils/localDbRecovery.js', () => ({
  downloadLocalDbBackup: vi.fn(),
  resetLocalDatabase: vi.fn(),
  listWorkspacesOnDevice: vi.fn(),
}))

import { BootstrapErrorFallback, LocalDbCorruptionSentinel } from './error'
import { downloadLocalDbBackup, listWorkspacesOnDevice } from '@/utils/localDbRecovery.js'
import { rememberWorkspace } from '@/utils/lastWorkspace.js'
import {
  __resetLocalDbCorruptionSignalForTest,
  reportRuntimeLocalDbCorruption,
} from '@/data/localDbCorruptionSignal.js'

afterEach(() => {
  __resetLocalDbCorruptionSignalForTest()
  cleanup()
  vi.clearAllMocks()
})

describe('LocalDbCorruptionSentinel', () => {
  it('renders nothing until a runtime corruption is reported', () => {
    render(
      <ErrorBoundary FallbackComponent={BootstrapErrorFallback}>
        <LocalDbCorruptionSentinel />
        <div>app content</div>
      </ErrorBoundary>,
    )
    expect(screen.getByText('app content')).toBeTruthy()
  })

  it('routes a reported runtime corruption into the recovery UI via the boundary', () => {
    // Keep the expected React error-boundary console.error from cluttering output.
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    render(
      <ErrorBoundary FallbackComponent={BootstrapErrorFallback}>
        <LocalDbCorruptionSentinel />
        <div>app content</div>
      </ErrorBoundary>,
    )

    act(() => {
      reportRuntimeLocalDbCorruption(
        'user-1',
        new Error('powersync_control: internal SQLite call returned CORRUPT'),
      )
    })

    // App content is gone; the corruption recovery UI (not the generic fallback)
    // is shown — identified by its unique heading.
    expect(screen.queryByText('app content')).toBeNull()
    expect(screen.getByText('Local database problem')).toBeTruthy()
    spy.mockRestore()
  })
})

describe('the error page of a workspace that will not open', () => {
  const Broken = () => { throw new Error('expected array, got string') }
  const reload = vi.fn()

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(window.location, 'reload').mockImplementation(reload)
    vi.mocked(listWorkspacesOnDevice).mockResolvedValue([{id: 'ws-broken', name: 'Broken'}, {id: 'ws-other', name: 'Other'}])
  })
  afterEach(() => {
    vi.restoreAllMocks()
    window.history.replaceState(null, '', '#')
    localStorage.clear()
  })

  const renderPage = () => render(
    <ErrorBoundary FallbackComponent={BootstrapErrorFallback}><Broken/></ErrorBoundary>,
  )

  it.each([
    ['named by the address', () => window.history.replaceState(null, '', '#ws-broken/page')],
    ['remembered', () => rememberWorkspace('ws-broken')],
  ])('offers every other workspace on the device when the broken one is %s, and opens the one picked', async (_, arrange) => {
    arrange()
    renderPage()

    fireEvent.click(await screen.findByRole('button', {name: 'Other'}))
    expect(screen.queryByRole('button', {name: 'Broken'})).toBeNull()
    expect(window.location.hash).toBe('#ws-other')
    expect(reload).toHaveBeenCalledOnce()
  })

  it('still offers its other actions when the workspaces cannot be listed', async () => {
    vi.mocked(listWorkspacesOnDevice).mockRejectedValue(new Error('no database'))
    renderPage()
    await act(async () => {})
    expect(screen.queryByText('Open another workspace')).toBeNull()
    expect(screen.getByRole('button', {name: 'Reload'})).toBeTruthy()
  })

  it('exports a backup of the local database', async () => {
    vi.mocked(downloadLocalDbBackup).mockResolvedValue({filename: 'notes.db', size: 1024 * 1024})
    renderPage()
    fireEvent.click(screen.getByRole('button', {name: 'Export a backup'}))
    await waitFor(() => expect(screen.getByText(/Download started for notes\.db/)).toBeTruthy())
    expect(downloadLocalDbBackup).toHaveBeenCalledWith('user-1')
  })

  it('says what signing out and clearing browser data do', () => {
    renderPage()
    expect(screen.getByText(/Signing out keeps this device's data/)).toBeTruthy()
    expect(screen.getByText(/edits that aren't uploaded yet/)).toBeTruthy()
  })
})

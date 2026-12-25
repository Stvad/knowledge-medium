// @vitest-environment happy-dom
//
// A sync writes the user's whole Readwise library into the open workspace,
// where every member can read it. What is pinned here is that this takes the
// user's own action in that workspace: neither a token saved for another one
// nor a synced setting is enough. Storage keys and property names are spelled
// out rather than imported: they are what sits on users' devices.
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'

import { RepoContext } from '@/context/repo.js'
import type { Repo } from '@/data/repo.js'
import { getPluginPrefsBlock } from '@/data/stateBlocks.js'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb.js'
import { createTestRepo } from '@/data/test/createTestRepo.js'
import type { AppExtension } from '@/facets/facet.js'
import { aliasDataExtension } from '@/plugins/alias/dataExtension.js'
import { dailyNotesDataExtension } from '@/plugins/daily-notes/dataExtension.js'
import { referencesDataExtension } from '@/plugins/references/dataExtension.js'
import { showInfo } from '@/utils/toast.js'

import readwiseContributions, { readwisePrefsType } from './readwise.tsx'

vi.mock('@/utils/toast.js', async importOriginal => ({
  ...await importOriginal<typeof import('@/utils/toast.js')>(),
  showError: vi.fn(),
  showInfo: vi.fn(),
  showSuccess: vi.fn(),
  showProgress: vi.fn(() => ({update: vi.fn(), done: vi.fn(), fail: vi.fn()})),
}))

const OLD_TOKEN_KEY = 'knowledge-medium:readwise:token:v1'
const tokenKey = (workspaceId: string) => `knowledge-medium:readwise:token:v2:${workspaceId}`
const HOME = 'ws-home'
const SHARED = 'ws-shared'

const contributions = readwiseContributions.filter(c => 'facet' in (c as object)) as any[]
const valueWith = (facetId: string, match: (value: any) => boolean) =>
  contributions.find(c => c.facet.id === facetId && match(c.value)).value
const autoSync = valueWith('core.app-effects', effect => effect.id === 'readwise.auto-sync')
const {Editor: ConnectedEditor} = valueWith('data.property-editor-overrides', override => override.label === 'Readwise')
const SetupDialog = valueWith('core.app-mounts', mount => mount.id === 'readwise.setup-dialog').component

let sharedDb: TestDb
let repo: Repo
let exportsWith: string[]

beforeAll(async () => { sharedDb = await createTestDb() })
afterAll(async () => { await sharedDb.cleanup() })
beforeEach(async () => {
  await resetTestDb(sharedDb.db)
  repo = createTestRepo({
    db: sharedDb.db,
    extensions: [
      aliasDataExtension, referencesDataExtension, dailyNotesDataExtension,
      ...contributions.filter(c => !['core.app-mounts', 'core.app-effects'].includes(c.facet.id)) as AppExtension[],
    ],
  }).repo
  repo.setActiveWorkspaceId(SHARED)
  exportsWith = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (String(url).includes('/auth/')) return new Response(null, {status: 204})
    exportsWith.push((init.headers as Record<string, string>).Authorization)
    return Response.json({results: [], nextPageCursor: null})
  }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  window.localStorage.clear()
})

/** Another member turns auto-sync on in this user's settings block. */
const landSyncedInterval = async (workspaceId: string) => {
  const prefs = await getPluginPrefsBlock(repo, workspaceId, repo.user, readwisePrefsType)
  await repo.db.execute(
    `UPDATE blocks SET properties_json = json_set(properties_json, '$."readwise:autoSyncIntervalMin"', 1),
       updated_by = 'mallory' WHERE id = ?`,
    [prefs.id],
  )
  repo.cache.deleteSnapshot(prefs.id)
  await repo.load(prefs.id)
}

/** One pass of the background sync, without its ten-second start delay. */
const autoSyncTick = async () => {
  const realSetTimeout = globalThis.setTimeout
  let tick: (() => Promise<void>) | undefined
  const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: any, ms?: number, ...args: any[]) => {
    if (ms !== 10_000 || tick) return realSetTimeout(fn, ms, ...args)
    tick = fn
    return 0
  }) as typeof setTimeout)
  const stop = autoSync.start({repo})
  spy.mockRestore()
  await tick!()
  stop()
}

const renderSettings = () => render(
  <RepoContext.Provider value={repo}>
    <ConnectedEditor />
    <SetupDialog />
  </RepoContext.Provider>,
)

it.each([
  ['a token saved before tokens belonged to a workspace', OLD_TOKEN_KEY],
  ['a token the user saved in another workspace', tokenKey(HOME)],
])('auto-sync turned on by someone else does not export with %s', async (_name, key) => {
  window.localStorage.setItem(key, 'secret')
  await landSyncedInterval(SHARED)
  await autoSyncTick()
  expect(exportsWith).toEqual([])
})

it('says why background sync stopped only when a token from the old version is waiting', async () => {
  vi.mocked(showInfo).mockClear()
  await landSyncedInterval(SHARED)
  window.localStorage.setItem(tokenKey(HOME), 'home-secret')
  await autoSyncTick()
  expect(showInfo).not.toHaveBeenCalled()

  window.localStorage.setItem(OLD_TOKEN_KEY, 'secret')
  await autoSyncTick()
  expect(showInfo).toHaveBeenCalledOnce()

  vi.mocked(showInfo).mockClear()
  window.localStorage.setItem(tokenKey(SHARED), 'secret')
  await autoSyncTick()
  expect(showInfo).not.toHaveBeenCalled()
})

it('auto-sync runs where the user connected', async () => {
  window.localStorage.setItem(tokenKey(SHARED), 'secret')
  await landSyncedInterval(SHARED)
  await autoSyncTick()
  expect(exportsWith).toEqual(['Token secret'])
})

it('offers a token from the old version in the open workspace, and uses it after one click', async () => {
  window.localStorage.setItem(OLD_TOKEN_KEY, 'secret')
  renderSettings()
  expect(screen.queryByText('Not connected')).not.toBeNull()
  expect(screen.getByRole<HTMLButtonElement>('button', {name: 'Sync now'}).disabled).toBe(true)

  await userEvent.click(screen.getByRole('button', {name: 'Use saved token here'}))
  await screen.findByText('Connected ✓')
  expect(window.localStorage.getItem(tokenKey(SHARED))).toBe('secret')
  expect(window.localStorage.getItem(tokenKey(HOME))).toBeNull()
  expect(window.localStorage.getItem(OLD_TOKEN_KEY)).toBeNull()

  await userEvent.click(screen.getByRole('button', {name: 'Sync now'}))
  await waitFor(() => expect(exportsWith).toEqual(['Token secret']))
})

it('disconnects only the open workspace', async () => {
  window.localStorage.setItem(tokenKey(HOME), 'home-secret')
  window.localStorage.setItem(tokenKey(SHARED), 'secret')
  window.localStorage.setItem(OLD_TOKEN_KEY, 'old-secret')
  renderSettings()
  expect(screen.queryByRole('button', {name: 'Use saved token here'})).toBeNull()
  await userEvent.click(screen.getByRole('button', {name: 'Disconnect'}))
  await screen.findByText('Not connected')
  expect(window.localStorage.getItem(tokenKey(SHARED))).toBeNull()
  expect(window.localStorage.getItem(tokenKey(HOME))).toBe('home-secret')
})

it('saves a pasted token for the workspace the dialog was used in, even if the user moves on', async () => {
  vi.mocked(fetch).mockImplementationOnce(async () => {
    repo.setActiveWorkspaceId(HOME)
    return new Response(null, {status: 204})
  })
  renderSettings()
  window.localStorage.setItem(OLD_TOKEN_KEY, 'another')
  await userEvent.click(screen.getByRole('button', {name: 'Connect…'}))
  await userEvent.type(await screen.findByLabelText('Access token'), 'pasted')
  await userEvent.click(screen.getByRole('button', {name: 'Save'}))
  await waitFor(() => expect(window.localStorage.getItem(tokenKey(SHARED))).toBe('pasted'))
  expect(window.localStorage.getItem(tokenKey(HOME))).toBeNull()
  // A different token is still waiting for the workspace it belongs to.
  expect(window.localStorage.getItem(OLD_TOKEN_KEY)).toBe('another')
})

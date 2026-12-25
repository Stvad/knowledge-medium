// @vitest-environment happy-dom
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { toast } from 'sonner'
import type { BaseShortcutDependencies } from '@/shortcuts/types'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import type { Repo } from '@/data/repo'
import { holdFilePicker } from '@/test/filePicker'
import { importRoamAction } from '../action'

const EXPORT = JSON.stringify([
  {title: 'Imported page', uid: 'page-uid', children: [{uid: 'child-uid', string: 'imported text'}]},
])

let shared: TestDb
let repo: Repo
beforeAll(async () => { shared = await createTestDb() })
beforeEach(async () => {
  await resetTestDb(shared.db)
  ;({repo} = createTestRepo({db: shared.db, user: {id: 'user-1'}}))
  repo.setActiveWorkspaceId('ws-a')
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => {
  repo.stopSyncObserver()
  vi.restoreAllMocks()
})
afterAll(async () => { await shared.cleanup() })

const openPicker = () => holdFilePicker(() => importRoamAction({repo}).handler({} as BaseShortcutDependencies, undefined as never))
const importedInto = async () => (await shared.db.getAll<{workspace_id: string}>(
  `SELECT DISTINCT workspace_id FROM blocks WHERE content IN ('Imported page', 'imported text')`,
)).map(row => row.workspace_id)

it('imports into the workspace the import was started in', async () => {
  const done = vi.spyOn(toast, 'success')
  const {choose} = openPicker()
  choose(new File([EXPORT], 'import.json'))
  await vi.waitFor(() => expect(done).toHaveBeenCalled(), {timeout: 10_000})
  expect(await importedInto()).toEqual(['ws-a'])
}, 20_000)

it('refuses, and says so, when another workspace was opened while the picker was up', async () => {
  const failed = vi.spyOn(toast, 'error')
  const {choose} = openPicker()
  repo.setActiveWorkspaceId('ws-b')
  choose(new File([EXPORT], 'import.json'))
  await vi.waitFor(() => expect(failed).toHaveBeenCalled(), {timeout: 10_000})
  expect(failed.mock.calls[0]![0]).toContain('switched workspaces')
  expect(await importedInto()).toEqual([])
}, 20_000)

it('opens no picker without a workspace to import into', () => {
  repo.setActiveWorkspaceId(null)
  const failed = vi.spyOn(toast, 'error')
  expect(openPicker).toThrow('no file picker was opened')
  expect(failed).toHaveBeenCalled()
})

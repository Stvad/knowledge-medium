// @vitest-environment happy-dom
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { toast } from 'sonner'
import type { ActionConfig, BaseShortcutDependencies } from '@/shortcuts/types'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import type { Repo } from '@/data/repo'
import { getDefaultActions } from '@/shortcuts/defaultShortcuts'
import { holdFilePicker } from '@/test/filePicker'

const DOCUMENT = JSON.stringify({blocks: [{id: 'imported', orderKey: 'a0', content: 'imported text'}]})

let shared: TestDb
let repo: Repo
beforeAll(async () => { shared = await createTestDb() })
beforeEach(async () => {
  await resetTestDb(shared.db)
  ;({repo} = createTestRepo({db: shared.db, user: {id: 'user-1'}}))
  repo.setActiveWorkspaceId('ws-a')
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  repo.stopSyncObserver()
  vi.restoreAllMocks()
})
afterAll(async () => { await shared.cleanup() })

const openPicker = () => {
  const action = getDefaultActions({repo}).find(({id}) => id === 'import_document') as ActionConfig
  return holdFilePicker(() => action.handler({} as BaseShortcutDependencies, undefined as never))
}
const importedInto = async () => (await shared.db.getAll<{workspace_id: string}>(
  `SELECT workspace_id FROM blocks WHERE content = 'imported text'`,
)).map(row => row.workspace_id)

it('imports into the workspace the import was started in', async () => {
  const {choose} = openPicker()
  choose(new File([DOCUMENT], 'import.json'))
  await vi.waitFor(async () => expect(await importedInto()).toEqual(['ws-a']))
})

it('refuses, and says so, when another workspace was opened while the picker was up', async () => {
  const failed = vi.spyOn(toast, 'error')
  const {choose} = openPicker()
  repo.setActiveWorkspaceId('ws-b')
  choose(new File([DOCUMENT], 'import.json'))
  await vi.waitFor(() => expect(failed).toHaveBeenCalled())
  expect(failed.mock.calls[0]![0]).toContain('switched workspaces')
  expect(await importedInto()).toEqual([])
})

it('opens no picker without a workspace to import into', () => {
  repo.setActiveWorkspaceId(null)
  const failed = vi.spyOn(toast, 'error')
  expect(openPicker).toThrow('no file picker was opened')
  expect(failed).toHaveBeenCalled()
})

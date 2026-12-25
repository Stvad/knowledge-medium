import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { ensurePowerSyncReady } from './repoProvider'

const log = vi.hoisted(() => [] as string[])

vi.mock('@powersync/web', async importOriginal => ({
  ...await importOriginal<typeof import('@powersync/web')>(),
  WASQLiteOpenFactory: class { openDB() { return {} } },
  PowerSyncDatabase: class {
    private readonly file: string
    constructor({database}: {database: {dbFilename: string}}) { this.file = database.dbFilename }
    async init() { log.push(`open ${this.file}`) }
    async disconnect() { log.push(`disconnect ${this.file}`) }
  },
}))
vi.mock('./internals/poolInstrumentation.js', () => ({instrumentAdapter: (adapter: unknown) => adapter}))
vi.mock('./internals/initializeClientDatabase.js', async importOriginal => ({
  ...await importOriginal<typeof import('./internals/initializeClientDatabase.js')>(),
  initializeClientDatabase: async () => {},
}))
vi.mock('@/data/internals/initialDownload.js', () => ({trackInitialDownload: () => {}}))
vi.mock('@/data/localDbVfs.js', async importOriginal => ({
  ...await importOriginal<typeof import('@/data/localDbVfs.js')>(),
  resolveLocalDbVfs: async () => 'OPFSCoopSyncVFS',
  prepareLocalDbForVfs: async () => {},
  readLocalDbFileSizes: async () => ({}),
}))
vi.mock('@/data/localDbStorage.js', () => ({
  dbFilenameForUser: (userId: string) => userId,
  recordPreviewDatabaseForReaper: async () => {},
}))
vi.mock('@/utils/dbForensicsHooks.js', () => ({
  captureDbOpenCorruption: () => {}, recordForensicSessionStart: () => {}, watchForRuntimeCorruption: () => {},
}))
vi.mock('@/services/powersync.js', () => ({
  hasRemoteSyncConfig: true,
  createWorkspaceConnector: (userId: string) => ({userId}),
  connectWorkspaceSync: async (_db: unknown, userId: string, connector: {userId: string}) => {
    log.push(`connect ${userId} as ${connector.userId}`)
  },
}))

describe('switching accounts without a reload', () => {
  beforeAll(() => { vi.stubGlobal('navigator', {storage: {getDirectory: async () => ({})}}) })
  afterAll(() => { vi.unstubAllGlobals() })

  it.each([
    ['another synced account', true, ['open synced', 'disconnect a', 'connect synced as synced']],
    ['a local-only session', false, ['open local', 'disconnect a']],
  ])('stops the previous account syncing when the next is %s', async (_next, remote, after) => {
    await ensurePowerSyncReady('a', true)
    await vi.waitFor(() => expect(log).toContain('connect a as a'))
    log.length = 0

    await ensurePowerSyncReady(remote ? 'synced' : 'local', remote)

    await vi.waitFor(() => expect(log).toEqual(after))
    log.length = 0
  })
})

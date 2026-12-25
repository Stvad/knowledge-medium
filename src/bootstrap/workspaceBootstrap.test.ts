// @vitest-environment happy-dom
/**
 * Bootstrap-level pin for the one contract this module owes the user above all
 * others: the workspace OPENS.
 *
 * `bootstrapWorkspace` awaits `repo.ensureSystemPages` on the critical path
 * with no catch, so anything that rejects there is fatal to workspace open —
 * no error surface, no partial degradation, the app simply does not come up.
 */

import { toast } from 'sonner'
import * as kernelPage from '@/data/kernelPage'
import * as panelLayoutProjection from '@/utils/panelLayoutProjection'
import {migrationsPageBlockId} from '@/data/migrationsPage'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { propertiesPageBlockId } from '@/data/propertiesPage'
import { typesPageBlockId } from '@/data/typesPage'
import { recentsPageBlockId } from '@/data/recentsPage'
import { systemPagesFacet, typeSeedsFacet } from '@/data/facets'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { Repo } from '@/data/repo'
import { dailyNotesDataExtension } from '@/plugins/daily-notes/dataExtension'
import { ChangeScope } from '@/data/api'
import { PLAINTEXT_ALIAS_SEATS } from '@/data/test/plaintextAliasSeats'
import { ALIAS_SEAT_PROBE_SLOTS, computeAliasSeatId, ensureAliasTarget } from '@/data/targets'
import { storeWorkspaceKey } from '@/data/test/e2eeFixtures'
import { getWorkspaceKeyStore } from '@/sync/keys/keyStore'
import { setModePin } from '@/sync/keys/modePin'
import { propertyChildNamespaceInTx } from '@/data/internals/propertyChildMint'
import {
  getPluginPrefsBlock, layoutSessionBlockIdForKey, layoutSessionsContainerBlockId, pluginPrefsBlockId,
  stateChildBlockId, userPageBlockId,
} from '@/data/stateBlocks'
import { keybindingsPrefsType } from '@/plugins/keybindings-settings/config'
import { bootstrapWorkspace } from './workspaceBootstrap.ts'

const WS = 'ws-bootstrap'

let sharedDb: TestDb
let repo: Repo

beforeAll(async () => { sharedDb = await createTestDb() })
afterAll(async () => { await sharedDb.cleanup() })
const startRepo = () => {
  repo = createTestRepo({
    db: sharedDb.db,
    user: {id: 'user-1'},
    extensions: [dailyNotesDataExtension, typeSeedsFacet.of(keybindingsPrefsType, {source: 'test'})],
  }).repo
  repo.setActiveWorkspaceId(WS)
}
beforeEach(async () => {
  await resetTestDb(sharedDb.db)
  startRepo()
})

// The deferred work `bootstrapWorkspace` schedules is released by the global
// `testRepoScope` hooks, which unpin and drain every Repo built during a test.

const open = (workspaceId = WS) => bootstrapWorkspace({
  repo,
  workspaceId,
  freshlyCreated: false,
  requestedHash: `#${workspaceId}`,
  requestedWorkspaceId: workspaceId,
})

describe('bootstrapWorkspace', () => {
  it('opens a children-backed workspace with definition readiness before its writes', async () => {
    await sharedDb.db.execute(
      `INSERT INTO workspaces (id, name, owner_user_id, create_time, update_time,
        encryption_mode, properties_migration) VALUES (?, 'test', 'user-1', 1, 1, 'none', 'children')`,
      [WS],
    )

    const session = await open()

    expect(await repo.load(session.id)).toBeTruthy()
    const propertiesPage = await repo.load(propertiesPageBlockId(WS))
    expect(propertiesPage?.content).toBe('Properties')
    const fields = await sharedDb.db.getAll<{reference_target_id: string}>(
      'SELECT reference_target_id FROM blocks WHERE parent_id = ? AND is_field_form = 1 AND deleted = 0',
      [propertiesPage!.id],
    )
    const names = Object.keys(propertiesPage!.properties)
    expect(names.length).toBeGreaterThan(0)
    for (const name of names) {
      const definition = repo.propertySchemaResolverFor(WS).resolve(name)
      expect(definition.status).toBe('resolved')
      if (definition.status !== 'resolved') throw new Error(`missing definition for ${name}`)
      expect(fields).toContainEqual({reference_target_id: definition.schema.fieldId})
    }
  })

  it('opens the workspace even when a system page cannot be materialized', async () => {
    // What still reaches here now that a contested alias is yielded rather than
    // thrown: a foreign row at the derived id, or an ordinary bug in a
    // transpiled extension. Either one, uncaught, stops the app coming up.
    repo.setRuntimeContributions(systemPagesFacet, 'test-pages', [
      {spec: {namespace: '22222222-2222-4222-8222-222222222222', alias: 'Broken page', markerType: null}, eager: true},
    ])
    const original = kernelPage.getOrCreateKernelPage
    const create = vi.spyOn(kernelPage, 'getOrCreateKernelPage').mockImplementation((repo, ws, spec, options) =>
      spec.alias === 'Broken page' ? Promise.reject(new Error('transient')) : original(repo, ws, spec, options))
    vi.spyOn(console, 'error').mockImplementation(() => {})

    const layoutSession = await open()

    create.mockRestore()
    expect(layoutSession.id).toBeTruthy()
    expect(await repo.load(migrationsPageBlockId(WS))).toBeNull()
    // Its siblings materialized alongside the failure, rather than being
    // stranded by it.
    expect((await repo.load(propertiesPageBlockId(WS)))?.content).toBe('Properties')
    expect((await repo.load(typesPageBlockId(WS)))?.content).toBe('Types')
    expect((await repo.load(recentsPageBlockId(WS)))?.content).toBe('Recents')
  })

  it('leaves an encrypted workspace ready for a page created inside a transaction', async () => {
    // Such a writer cannot read `K_id` under the write lock, so it depends on
    // the workspace's alias-seat namespace having been resolved on open.
    const encrypted = 'ws-bootstrap-e2ee'
    repo.setActiveWorkspaceId(encrypted)
    await sharedDb.db.execute(
      `INSERT INTO workspaces (id, name, owner_user_id, create_time, update_time,
        encryption_mode, properties_migration) VALUES (?, 'test', 'user-1', 1, 1, 'e2ee', 'cell')`,
      [encrypted],
    )
    setModePin('user-1', encrypted, 'e2ee')
    await storeWorkspaceKey('user-1', encrypted)
    try {
      await open(encrypted)

      // The resolve is not awaited by `open`, so the first attempt can beat it.
      let minted = ''
      await vi.waitFor(() => repo.tx(async tx => {
        minted = (await ensureAliasTarget(tx, repo, 'Private page', encrypted)).id
      }, {scope: ChangeScope.BlockDefault, description: 'create page'}))
      const publicSlots = Array.from({length: ALIAS_SEAT_PROBE_SLOTS},
        (_, index) => computeAliasSeatId(PLAINTEXT_ALIAS_SEATS, 'Private page', encrypted, index))
      expect(publicSlots).not.toContain(minted)
    } finally {
      localStorage.clear()
      await getWorkspaceKeyStore().delete('user-1', encrypted)
    }
  })

  it('resolves an encrypted workspace\'s property-child namespace on open', async () => {
    // A property write inside a transaction cannot read `K_id` either; without
    // this it would mint every field row at a random id.
    const encrypted = 'ws-bootstrap-e2ee-props'
    repo.setActiveWorkspaceId(encrypted)
    await sharedDb.db.execute(
      `INSERT INTO workspaces (id, name, owner_user_id, create_time, update_time,
        encryption_mode, properties_migration) VALUES (?, 'test', 'user-1', 1, 1, 'e2ee', 'cell')`,
      [encrypted],
    )
    setModePin('user-1', encrypted, 'e2ee')
    await storeWorkspaceKey('user-1', encrypted)
    try {
      await open(encrypted)

      // Not awaited by `open`, so poll for it.
      await vi.waitFor(async () => {
        let namespace: string | null = null
        await repo.tx(async tx => { namespace = await propertyChildNamespaceInTx(tx, encrypted) },
          {scope: ChangeScope.BlockDefault, description: 'probe'})
        // HMAC(K_id, 'km/property-child-ns/v1') for `storeWorkspaceKey`'s default key.
        expect(namespace).toBe('096acf4c-89fd-4e56-8595-c23d6801e6da')
      })
    } finally {
      localStorage.clear()
      await getWorkspaceKeyStore().delete('user-1', encrypted)
    }
  })

  it('opens an encrypted workspace even when its key store never answers', async () => {
    // IndexedDB can hang rather than fail, and the alias-seat namespace is
    // the one key read on this path.
    const encrypted = 'ws-bootstrap-e2ee-hung'
    repo.setActiveWorkspaceId(encrypted)
    await sharedDb.db.execute(
      `INSERT INTO workspaces (id, name, owner_user_id, create_time, update_time,
        encryption_mode, properties_migration) VALUES (?, 'test', 'user-1', 1, 1, 'e2ee', 'cell')`,
      [encrypted],
    )
    setModePin('user-1', encrypted, 'e2ee')
    const hung = vi.spyOn(getWorkspaceKeyStore(), 'get').mockReturnValue(new Promise(() => {}))
    try {
      expect((await open(encrypted)).id).toBeTruthy()
      expect(hung).toHaveBeenCalled()
    } finally {
      localStorage.clear()
    }
  })
})

/** A co-member's raw write reaches this device with only its JSON syntax
 *  checked, so every row the boot reads can hold a value of the wrong shape. */
describe('bootstrapWorkspace over malformed synced rows', () => {
  const sessionId = () => layoutSessionBlockIdForKey(WS, 'user-1', repo.client.baseLayoutSessionId)
  const EXTRA_ROW = 'extra-panel-row'
  /** What the boot logs when it opens the workspace without its layout. */
  const layoutFailure = () => [expect.stringContaining('applying the layout failed'), expect.any(Error)] as const

  const storedProperties = async (id: string): Promise<string> =>
    (await sharedDb.db.get<{properties_json: string}>('SELECT properties_json FROM blocks WHERE id = ?', [id])).properties_json

  /** Overwrite the row as a synced one would be, then start over as a reload does. */
  const plantAndReload = async (id: string, propertiesJson: string, deleted = 0) => {
    await repo.awaitProcessors()
    await sharedDb.db.writeTransaction(tx =>
      tx.execute('UPDATE blocks SET properties_json = ?, deleted = ? WHERE id = ?', [propertiesJson, deleted, id]))
    expect(await storedProperties(id)).toBe(propertiesJson)
    startRepo()
  }

  let logged: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    logged = vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => { vi.restoreAllMocks() })

  it.each([
    ['a string alias', '{"alias":"x"}'],
    ['a non-string alias', '{"alias":[1]}'],
    ['a string types list', '{"alias":["user-1"],"types":"user","user:id":"user-1"}'],
    ['a numeric user id', '{"alias":["user-1"],"types":["user"],"user:id":5}'],
    ['no property bag', 'null'],
  ])('opens when the user page holds %s, and leaves the row alone', async (_, propertiesJson) => {
    await open()
    const userPage = userPageBlockId(WS, 'user-1')
    await plantAndReload(userPage, propertiesJson)

    expect((await open()).id).toBeTruthy()
    expect(await storedProperties(userPage)).toBe(propertiesJson)
  })

  it.each([
    ['a contested alias', '{"alias":["Properties"],"types":"x"}', []],
    ['a contested string alias', '{"alias":"Properties"}', []],
    ['a contested alias in an object', '{"alias":{"a":"Properties","b":"Mine"},"types":"x"}', ['Mine']],
    ['a contested alias among its own', '{"alias":["Mine",5,"Properties","user-1"],"types":"x"}', ['Mine', 5, 'user-1']],
    ['a string types list', '{"alias":["user-1"],"types":"x"}', ['user-1']],
    ['no property bag', 'null', undefined],
  ])('opens when the user page is deleted and holds %s, dropping only that alias', async (_, propertiesJson, kept) => {
    await open()
    const userPage = userPageBlockId(WS, 'user-1')
    await plantAndReload(userPage, propertiesJson, 1)

    expect((await open()).id).toBeTruthy()
    expect((await repo.load(userPage))?.id).toBe(userPage)
    expect((JSON.parse(await storedProperties(userPage)) as {alias?: unknown} | null)?.alias).toEqual(kept)
  })

  it('opens when a nested value on the deleted user page collides with an alias by its JSON text', async () => {
    const {id: landing} = await open()
    const userPage = userPageBlockId(WS, 'user-1')
    await repo.awaitProcessors()
    const taken = '["x",1.0]'
    await sharedDb.db.writeTransaction(tx =>
      tx.execute(`UPDATE blocks SET properties_json = json_set(properties_json, '$.alias', json_array(?)) WHERE id = ?`, [taken, landing]))
    await plantAndReload(userPage, `{"alias":["Mine",${taken}],"types":"x"}`, 1)

    expect((await open()).id).toBeTruthy()
    expect((JSON.parse(await storedProperties(userPage)) as {alias: unknown}).alias).toEqual(['Mine'])
  })

  it('opens when the deleted user page is malformed and filed under a deleted block', async () => {
    await open()
    const userPage = userPageBlockId(WS, 'user-1')
    await repo.tx(tx => tx.create({id: 'folder', workspaceId: WS, parentId: null, orderKey: 'z0', content: 'Folder'}),
      {scope: ChangeScope.BlockDefault})
    await repo.mutate.move({id: userPage, parentId: 'folder', position: {kind: 'last'}})
    await repo.mutate.delete({id: 'folder'})
    await plantAndReload(userPage, '{"alias":["user-1"],"types":"x"}', 1)

    expect((await open()).id).toBeTruthy()
    expect(await repo.load(userPage)).toMatchObject({deleted: false, parentId: null})
  })

  it('leaves a deleted user page that another workspace holds deleted', async () => {
    await open()
    const userPage = userPageBlockId(WS, 'user-1')
    await repo.awaitProcessors()
    await sharedDb.db.writeTransaction(tx =>
      tx.execute('UPDATE blocks SET workspace_id = ?, deleted = 1 WHERE id = ?', ['ws-other', userPage]))
    startRepo()

    await expect(open()).rejects.toThrow('belongs to another workspace')
    expect(await repo.load(userPage)).toBeNull()
  })

  it.each([
    ['ui-state', () => stateChildBlockId(userPageBlockId(WS, 'user-1'), 'ui-state')],
    ['sessions container', () => layoutSessionsContainerBlockId(WS, 'user-1')],
  ])('opens when the %s row holds no property bag', async (_, idOf) => {
    await open()
    await plantAndReload(idOf(), 'null')
    expect((await open()).id).toBeTruthy()
  })

  it.each([
    ['a string types list', '{"types":"x"}'],
    ['a numeric target', '{"topLevelBlockId":5}'],
    ['a numeric view mode', '{"topLevelBlockId":"kept-target","panelViewMode":5}'],
    ['no property bag', 'null'],
  ])('opens when a row under the layout session holds %s', async (_, propertiesJson) => {
    await open()
    await repo.tx(tx => tx.create({
      id: EXTRA_ROW, workspaceId: WS, parentId: sessionId(), orderKey: 'z0', content: '',
    }), {scope: ChangeScope.UiState})
    await plantAndReload(EXTRA_ROW, propertiesJson)

    expect((await open()).id).toBe(sessionId())
    expect(await storedProperties(EXTRA_ROW)).toBe(propertiesJson)
    expect(logged).not.toHaveBeenCalledWith(...layoutFailure())
  })

  it.each([
    ['a numeric active pane', '{"activePanelId":5}'],
    ['no property bag', 'null'],
  ])('opens when the layout session row holds %s', async (_, propertiesJson) => {
    await open()
    await plantAndReload(sessionId(), propertiesJson)
    expect((await open()).id).toBe(sessionId())
    expect(logged).not.toHaveBeenCalledWith(...layoutFailure())
  })

  it('opens when the saved layout cannot be applied', async () => {
    vi.spyOn(panelLayoutProjection, 'applyCurrentLayoutUrl').mockRejectedValue(new Error('bad arrangement'))
    const shown = vi.spyOn(toast, 'error').mockReturnValue(1)
    expect((await open()).id).toBe(sessionId())
    expect(logged).toHaveBeenCalledWith(...layoutFailure())
    expect(shown.mock.lastCall![0]).toContain('panes could not be restored')
  })

  it.each([['live', 0], ['deleted', 1]])('resolves a %s preferences row whose types list is malformed', async (_, deleted) => {
    await open()
    await getPluginPrefsBlock(repo, WS, repo.user, keybindingsPrefsType)
    const prefs = pluginPrefsBlockId(WS, 'user-1', keybindingsPrefsType.id)
    await plantAndReload(prefs, '{"types":"x"}', deleted)

    expect((await getPluginPrefsBlock(repo, WS, repo.user, keybindingsPrefsType)).id).toBe(prefs)
    expect((await repo.load(prefs))?.id).toBe(prefs)
    expect(await storedProperties(prefs)).toBe('{"types":"x"}')
  })
})

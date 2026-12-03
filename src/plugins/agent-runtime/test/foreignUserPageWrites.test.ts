// @vitest-environment node
//
// An agent acting for one member may not write inside another member's user
// page (their Preferences, ui-state, and anything else under it): every write
// verb, against a real Repo with every static data extension.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { ChangeScope } from '@/data/api'
import { USER_TYPE } from '@/data/blockTypes'
import { USER_PREFS_PATH_PART } from '@/data/userPrefs'
import { ensureUserPageInTx, pluginPrefsBlockId, stateChildBlockId, userPageBlockId } from '@/data/stateBlocks'
import type { Repo } from '@/data/repo'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { staticDataExtensions } from '@/extensions/staticDataExtensions'
import { executeCommand } from '../commands'
import { agentTxOptions } from '../agentWrites'
import { createTestAgentContext } from './createTestAgentContext'
import type { AgentRuntimeContext } from '../protocol'

const WS = 'ws-1'
const ME = {id: 'user-1', name: 'Alice'}
const OTHER = {id: 'user-2', name: 'Bob'}

const OWN_PAGE = userPageBlockId(WS, ME.id)
const OWN_PREFS = stateChildBlockId(OWN_PAGE, USER_PREFS_PATH_PART)
const OTHER_PAGE = userPageBlockId(WS, OTHER.id)
const OTHER_PREFS = stateChildBlockId(OTHER_PAGE, USER_PREFS_PATH_PART)

const OWN_LEAF = '3f2a9c1b-0000-4000-8000-000000000001'
const OTHER_LEAF = '3f2a9c1b-0000-4000-8000-000000000002'
const OTHER_LEAF_2 = '3f2a9c1b-0000-4000-8000-000000000003'
const NOTES = '3f2a9c1b-0000-4000-8000-000000000004'
const NOTE = '3f2a9c1b-0000-4000-8000-000000000005'

const REFUSED = /inside another member's user page/

let sharedDb: TestDb
let repo: Repo
let context: AgentRuntimeContext

beforeAll(async () => { sharedDb = await createTestDb() })
afterAll(async () => { await sharedDb.cleanup() })
beforeEach(async () => {
  await resetTestDb(sharedDb.db)
  repo = createTestRepo({db: sharedDb.db, user: ME, newId: () => crypto.randomUUID()}).repo.withTxContext({contributorId: null})
  context = createTestAgentContext(repo, WS, [staticDataExtensions])
  const snapshot = repo.snapshotTypeRegistries()
  // Not an agent write: how each member's own client bootstraps its page.
  await repo.tx(async tx => {
    for (const user of [ME, OTHER]) await ensureUserPageInTx(tx, WS, user, snapshot)
    const rows = [
      {id: OWN_PREFS, parentId: OWN_PAGE, content: 'Preferences'},
      {id: OWN_LEAF, parentId: OWN_PREFS, content: 'own pref'},
      {id: OTHER_PREFS, parentId: OTHER_PAGE, content: 'Preferences'},
      {id: OTHER_LEAF, parentId: OTHER_PREFS, content: 'their pref', orderKey: 'a0'},
      {id: OTHER_LEAF_2, parentId: OTHER_PREFS, content: 'their other pref', orderKey: 'a1'},
      {id: NOTES, parentId: null, content: 'Notes'},
      {id: NOTE, parentId: NOTES, content: 'a note'},
    ]
    for (const row of rows) {
      await tx.create({workspaceId: WS, orderKey: 'a0', ...row})
    }
  }, {scope: ChangeScope.BlockDefault, description: 'seed'})
})

const run = (command: Record<string, unknown>) =>
  executeCommand({commandId: 'c', contributorId: null, ...command} as never, context)

const row = (id: string) =>
  sharedDb.db.get<{content: string, parent_id: string | null, order_key: string, deleted: number}>(
    'SELECT content, parent_id, order_key, deleted FROM blocks WHERE id = ?', [id])

const liveChildCount = async (parentId: string) =>
  (await sharedDb.db.get<{n: number}>(
    'SELECT count(*) AS n FROM blocks WHERE parent_id = ? AND deleted = 0', [parentId])).n

describe('agent writes inside another member\'s user page', () => {
  it('update-block on their preference is refused', async () => {
    await expect(run({type: 'update-block', id: OTHER_LEAF, content: 'rewritten'})).rejects.toThrow(REFUSED)
    expect((await row(OTHER_LEAF)).content).toBe('their pref')
  })

  it('update-block on the acting member\'s own preference goes through', async () => {
    await run({type: 'update-block', id: OWN_LEAF, content: 'rewritten'})
    expect((await row(OWN_LEAF)).content).toBe('rewritten')
  })

  it('update-block on their user page itself is refused', async () => {
    await expect(run({type: 'update-block', id: OTHER_PAGE, content: 'Mallory'})).rejects.toThrow(REFUSED)
    expect((await row(OTHER_PAGE)).content).toBe(OTHER.name)
  })

  it('stripping the user type from their page is refused', async () => {
    await expect(run({type: 'update-block', id: OTHER_PAGE, properties: {}, replaceProperties: true}))
      .rejects.toThrow(REFUSED)
    const types = await sharedDb.db.getAll('SELECT 1 FROM block_types WHERE block_id = ? AND type = ?', [OTHER_PAGE, USER_TYPE])
    expect(types).toHaveLength(1)
  })

  it('edit-block is refused', async () => {
    await expect(run({type: 'edit-block', id: OTHER_LEAF, old: 'their', new: 'my'})).rejects.toThrow(REFUSED)
    expect((await row(OTHER_LEAF)).content).toBe('their pref')
  })

  it('delete-block is refused', async () => {
    await expect(run({type: 'delete-block', id: OTHER_LEAF})).rejects.toThrow(REFUSED)
    expect((await row(OTHER_LEAF)).deleted).toBe(0)
  })

  it('restore-block is refused', async () => {
    await repo.tx(tx => tx.delete(OTHER_LEAF), {scope: ChangeScope.BlockDefault, description: 'their own delete'})
    await expect(run({type: 'restore-block', id: OTHER_LEAF})).rejects.toThrow(REFUSED)
    expect((await row(OTHER_LEAF)).deleted).toBe(1)
  })

  it('reordering within their page is refused', async () => {
    await expect(run({type: 'move-block', id: OTHER_LEAF, parentId: OTHER_PREFS, position: {kind: 'last'}}))
      .rejects.toThrow(REFUSED)
    expect((await row(OTHER_LEAF)).order_key).toBe('a0')
  })

  it('moving a block OUT of their page is refused', async () => {
    await expect(run({type: 'move-block', id: OTHER_LEAF, parentId: NOTES, position: {kind: 'last'}}))
      .rejects.toThrow(REFUSED)
    expect((await row(OTHER_LEAF)).parent_id).toBe(OTHER_PREFS)
  })

  it('an agent move that keeps its order key is refused', async () => {
    // Every verb's move also mints an order key; a raw agent tx need not.
    await expect(repo.tx(tx => tx.move(NOTE, {parentId: OTHER_PREFS, orderKey: 'a0'}), agentTxOptions('move-block')))
      .rejects.toThrow(REFUSED)
    expect((await row(NOTE)).parent_id).toBe(NOTES)
  })

  it('moving a block INTO their page is refused', async () => {
    await expect(run({type: 'move-block', id: NOTE, parentId: OTHER_PREFS, position: {kind: 'last'}}))
      .rejects.toThrow(REFUSED)
    expect((await row(NOTE)).parent_id).toBe(NOTES)
  })

  it('append-markdown under their preference is refused', async () => {
    await expect(run({type: 'append-markdown', target: OTHER_LEAF, markdown: '- planted'})).rejects.toThrow(REFUSED)
    expect(await liveChildCount(OTHER_LEAF)).toBe(0)
  })

  it('create-block under their preference is refused', async () => {
    await expect(run({type: 'create-block', parentId: OTHER_LEAF, content: 'planted'})).rejects.toThrow(REFUSED)
    expect(await liveChildCount(OTHER_LEAF)).toBe(0)
  })

  it('reconcile-markdown-subtree under their preference is refused', async () => {
    await expect(run({type: 'reconcile-markdown-subtree', parentId: OTHER_LEAF, markdown: '- planted', key: 'k'}))
      .rejects.toThrow(REFUSED)
    expect(await liveChildCount(OTHER_LEAF)).toBe(0)
  })

  it('a write under their page is refused when the page is nested under another block', async () => {
    await repo.tx(tx => tx.move(OTHER_PAGE, {parentId: NOTES, orderKey: 'a1'}), {scope: ChangeScope.BlockDefault})
    await expect(run({type: 'update-block', id: OTHER_LEAF, content: 'rewritten'})).rejects.toThrow(REFUSED)
    expect((await row(OTHER_LEAF)).content).toBe('their pref')
  })

  it('a parent cycle elsewhere does not stall an agent write', async () => {
    // Sync can land a cycle that local writes would refuse.
    await sharedDb.db.execute('UPDATE blocks SET parent_id = ? WHERE id = ?', [NOTE, NOTES])
    await run({type: 'update-block', id: NOTE, content: 'edited'})
    expect((await row(NOTE)).content).toBe('edited')
  }, 10_000)

  it('deleting the user type\'s value child in a child-backed workspace is refused', async () => {
    const ws = 'ws-children'
    await sharedDb.db.execute(
      `INSERT INTO workspaces (id, name, owner_user_id, create_time, update_time, encryption_mode, wk_canary, properties_migration)
       VALUES (?, 'children', ?, 1, 1, 'none', NULL, 'children')`, [ws, ME.id])
    const childRepo = createTestRepo({db: sharedDb.db, user: ME, newId: () => crypto.randomUUID()}).repo.withTxContext({contributorId: null})
    const childContext = createTestAgentContext(childRepo, ws, [staticDataExtensions])
    await childRepo.tx(tx => ensureUserPageInTx(tx, ws, OTHER, childRepo.snapshotTypeRegistries()),
      {scope: ChangeScope.BlockDefault, description: 'seed'})
    await childRepo.awaitProcessors()
    const page = userPageBlockId(ws, OTHER.id)
    // The page's `types` field row holds one value child per type.
    const {id: userTypeValue} = await sharedDb.db.get<{id: string}>(
      `SELECT value.id FROM blocks value JOIN blocks field ON value.parent_id = field.id
        WHERE field.parent_id = ? AND value.content = ? AND value.deleted = 0`, [page, USER_TYPE])

    await expect(executeCommand({commandId: 'c', contributorId: null, type: 'delete-block', id: userTypeValue} as never, childContext))
      .rejects.toThrow(REFUSED)
    expect((await row(userTypeValue)).deleted).toBe(0)
  }, 20_000)

  it('deleting a block their page references goes through, and the reference is inlined there', async () => {
    await repo.tx(tx => tx.update(OTHER_LEAF, {content: `see ((${NOTE}))`}), {scope: ChangeScope.BlockDefault})
    await run({type: 'delete-block', id: NOTE})
    expect((await row(NOTE)).deleted).toBe(1)
    expect((await row(OTHER_LEAF)).content).not.toContain(NOTE)
  })

  it('a write that is not an agent write is left alone', async () => {
    await repo.tx(tx => tx.update(OTHER_LEAF, {content: 'their own edit'}), {scope: ChangeScope.BlockDefault})
    expect((await row(OTHER_LEAF)).content).toBe('their own edit')
  })
})

// A member's state blocks are found by derived id, and their client adopts
// whatever row sits there — so an agent may not create one first.
describe('agent creates at a derived id', () => {
  const plantedPrefs = pluginPrefsBlockId(WS, OTHER.id, 'some-plugin')

  it('create-block refuses a derived id', async () => {
    await expect(run({type: 'create-block', content: 'planted', data: {id: plantedPrefs}}))
      .rejects.toThrow(/derived \(UUID v5\) id/)
    expect(await sharedDb.db.getOptional('SELECT 1 FROM blocks WHERE id = ?', [plantedPrefs])).toBeNull()
  })

  it('install-extension refuses a derived id for a new block', async () => {
    await expect(run({type: 'install-extension', source: 'export default []', id: plantedPrefs, reload: false}))
      .rejects.toThrow(/derived \(UUID v5\) id/)
    expect(await sharedDb.db.getOptional('SELECT 1 FROM blocks WHERE id = ?', [plantedPrefs])).toBeNull()
  })

  it('create-block still takes a random id', async () => {
    const id = crypto.randomUUID()
    await run({type: 'create-block', content: 'mine', data: {id}})
    expect((await row(id)).content).toBe('mine')
  })
})

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { ChangeScope } from '@/data/api'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo, childIdsOf } from '@/data/test/createTestRepo'
import { Repo } from '@/data/repo'
import { showPropertiesProp } from '@/data/properties'
import { consumePendingPropertyCreateRequest } from '@/utils/propertyNavigation'
import {
  canConvertEmptyChildBlockToProperty,
  convertEmptyChildBlockToProperty,
} from '@/utils/propertyCreation'

describe('convertEmptyChildBlockToProperty', () => {
  let sharedDb: TestDb
  let h: TestDb
  let repo: Repo

  beforeAll(async () => { sharedDb = await createTestDb() })
  afterAll(async () => { await sharedDb.cleanup() })
  beforeEach(async () => {
    await resetTestDb(sharedDb.db)
    h = sharedDb
    repo = createTestRepo({
      db: h.db,
      user: {id: 'user-1'},
      newId: () => crypto.randomUUID(),
      startSyncObserver: false,
    }).repo
    repo.setActiveWorkspaceId('ws-1')

    await repo.tx(async tx => {
      await tx.create({
        id: 'parent',
        workspaceId: 'ws-1',
        parentId: null,
        orderKey: 'a0',
        content: 'Parent',
      })
      await tx.create({
        id: 'child',
        workspaceId: 'ws-1',
        parentId: 'parent',
        orderKey: 'a0',
      })
    }, {scope: ChangeScope.BlockDefault, description: 'create property conversion fixture'})
  })

  afterEach(async () => {
    consumePendingPropertyCreateRequest('parent')
  })

  it('turns an empty child block into a pending property creation on its parent', async () => {
    const converted = await convertEmptyChildBlockToProperty(repo.block('child'), repo)

    expect(converted).toBe(true)
    expect(repo.block('parent').peekProperty(showPropertiesProp)).toBe(true)
    expect(consumePendingPropertyCreateRequest('parent')).toMatchObject({
      blockId: 'parent',
      initialName: '',
    })
    expect(repo.block('child').peek()).toBeNull()
    expect(repo.block('child').peekRaw()?.deleted).toBe(true)
  })

  // A sync arrival or another tab: written raw, so no processor repairs it
  // before the assertion. It lands AFTER the early check has read `child` as
  // empty, so only a re-check inside the deleting tx can see it.
  it.each([
    ['a child', `INSERT INTO blocks (id, workspace_id, parent_id, order_key, content, properties_json,
         created_at, updated_at, user_updated_at, created_by, updated_by, deleted)
       VALUES ('late-child', 'ws-1', 'child', 'a0', 'arrived late', '{}', 0, 0, 0, 'u', 'u', 0)`],
    ['a property', `UPDATE blocks SET properties_json = '{"note":"arrived late"}' WHERE id = 'child'`],
  ])('refuses when %s lands between the emptiness check and the delete', async (_name, rawWrite) => {
    // The handle is the one the gesture's early check will load: same args,
    // so the same cached handle.
    const handle = repo.query.childIds({id: 'child', propertyChildren: 'all'})
    const load = handle.load.bind(handle)
    let raced = false
    handle.load = async () => {
      const ids = await load()
      if (!raced) {
        raced = true
        await h.db.writeTransaction(async tx => {
          await tx.execute(rawWrite)
        })
      }
      return ids
    }

    const converted = await convertEmptyChildBlockToProperty(repo.block('child'), repo)

    expect(raced).toBe(true)
    expect(converted).toBe(false)
    expect(await h.db.get('SELECT deleted FROM blocks WHERE id = ?', ['child'])).toEqual({deleted: 0})
    expect(repo.block('parent').peekProperty(showPropertiesProp)).toBeUndefined()
    expect(consumePendingPropertyCreateRequest('parent')).toBeUndefined()
  })

  it('refuses on a read-only repo', async () => {
    // The keydown guard checks this too, but the predicate is exported and the
    // conversion is destructive, so it owes its own refusal.
    const readOnly = {...repo, isReadOnly: true} as unknown as Repo

    expect(await canConvertEmptyChildBlockToProperty(repo.block('child'), readOnly)).toBeNull()
    expect(await convertEmptyChildBlockToProperty(repo.block('child'), readOnly)).toBe(false)
    expect(repo.block('child').peek()?.deleted).toBe(false)
  })

  it('does not convert a block that owns child content', async () => {
    await repo.mutate.createChild({parentId: 'child', id: 'grandchild'})

    const converted = await convertEmptyChildBlockToProperty(repo.block('child'), repo)

    expect(converted).toBe(false)
    expect(repo.block('parent').peekProperty(showPropertiesProp)).toBeUndefined()
    expect(repo.block('child').peek()?.deleted).toBe(false)
  })

  it('does not convert a block that owns property content (would delete its data)', async () => {
    // A block with properties but empty content and no VISIBLE children. In a
    // child-backed workspace its property field/value rows are hidden from the
    // visible childIds facade the guard reads, so converting would `delete()`
    // the block and strand/soft-delete that property data (incl. value-row
    // comments). Guarding on the properties cell is flip-independent — the same
    // block in a non-flipped workspace holds the data in its cell and must be
    // protected too.
    await repo.tx(tx => tx.update('child', {properties: {note: 'kept'}}),
      {scope: ChangeScope.BlockDefault})

    const converted = await convertEmptyChildBlockToProperty(repo.block('child'), repo)

    expect(converted).toBe(false)
    expect(repo.block('parent').peekProperty(showPropertiesProp)).toBeUndefined()
    expect(repo.block('child').peek()?.deleted).toBe(false)
  })

  it('does not convert a block whose only children are HIDDEN property rows with an empty cell', async () => {
    // The state a forced find-replace / broken value-row edit leaves in a
    // child-backed workspace: a live field row + value child under `child`, but
    // PROJECT has dropped the cell key because the value stopped decoding. The
    // visible childIds facade hides the field row (§9) AND `data.properties` is
    // empty, so both the cell guard and a visible-only child check would pass —
    // the STRUCTURAL child list is what protects the field/value rows (and any
    // value-row comments) from being subtree-deleted by the conversion.
    const FIELD_DEF = '99999999-9999-4999-8999-999999999999'
    await h.db.execute(
      `INSERT OR REPLACE INTO workspaces
         (id, name, owner_user_id, create_time, update_time, encryption_mode, wk_canary, properties_migration)
       VALUES ('ws-1', 'ws', 'user-1', 1, 1, 'none', NULL, 'children')`,
    )
    await repo.tx(async tx => {
      await tx.create({
        id: FIELD_DEF, workspaceId: 'ws-1', parentId: null, orderKey: 'zz',
        content: 'note', properties: {types: ['property-schema']},
      })
      await tx.create({
        id: 'field', workspaceId: 'ws-1', parentId: 'child',
        referenceTargetId: FIELD_DEF, orderKey: 'a0', content: `::((${FIELD_DEF}))`,
      })
      await tx.create({
        id: 'value', workspaceId: 'ws-1', parentId: 'field', orderKey: 'a0',
        content: 'kept',
      })
    }, {scope: ChangeScope.BlockDefault})

    // The field row is hidden from the visible facade and the cell is empty:
    // exactly the both-look-empty state the fix must still refuse.
    expect(await childIdsOf(repo, 'child')).toEqual([])
    expect(repo.block('child').peek()?.properties).toEqual({})

    const converted = await convertEmptyChildBlockToProperty(repo.block('child'), repo)

    expect(converted).toBe(false)
    expect(repo.block('child').peek()?.deleted).toBe(false)
    expect(repo.block('field').peek()?.deleted).toBe(false)
    expect(repo.block('value').peek()?.deleted).toBe(false)
  })
})

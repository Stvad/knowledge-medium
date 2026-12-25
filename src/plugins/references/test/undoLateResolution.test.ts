// @vitest-environment node
/**
 * Undo of an edit whose property value names a page that did not resolve until
 * after the edit committed. The late resolution writes the owner's cell in a
 * transaction of its own, which the undo entry does not hold.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChangeScope, defineProperty, type Tx } from '@/data/api'
import { projectedPropertyDefinitionsFacet } from '@/data/facets'
import { kernelValuePresetCoresById } from '@/data/kernelValuePresetCores'
import { propertyFieldContent } from '@/data/propertyChildren'
import type { Repo } from '@/data/repo'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { aliasDataExtension } from '@/plugins/alias/dataExtension'
import { dailyNotesDataExtension } from '@/plugins/daily-notes/dataExtension'
import { referencesDataExtension } from '../dataExtension.ts'

const WS = 'ws-1'
const SCOPE = {scope: ChangeScope.BlockDefault}
const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const BAR = uuid(1)
const OWNER = uuid(2)
const LINKS_FIELD = uuid(902)
const ASSIGNEE_FIELD = uuid(901)

const links = defineProperty('links', {
  codec: kernelValuePresetCoresById.refList.build({}), defaultValue: [] as never, changeScope: ChangeScope.BlockDefault,
})
const assignee = defineProperty('assignee', {
  codec: kernelValuePresetCoresById.ref.build({}), defaultValue: '' as never, changeScope: ChangeScope.BlockDefault,
})

let h: TestDb
let repo: Repo
beforeAll(async () => { h = await createTestDb() })
afterAll(async () => { await h.cleanup() })
beforeEach(async () => {
  await resetTestDb(h.db)
  await h.db.execute(
    `INSERT INTO workspaces
       (id, name, owner_user_id, create_time, update_time, encryption_mode, wk_canary, properties_migration)
     VALUES (?, 'ws', 'user-1', 1, 1, 'none', NULL, 'children')`, [WS])
  repo = createTestRepo({
    db: h.db, user: {id: 'user-1'},
    extensions: [dailyNotesDataExtension, referencesDataExtension, aliasDataExtension],
  }).repo
  repo.setActiveWorkspaceId(WS)
  repo.setRuntimeContributions(projectedPropertyDefinitionsFacet, 'test', ([
    [LINKS_FIELD, links], [ASSIGNEE_FIELD, assignee],
  ] as const).map(([fieldId, schema]) => ({
    metadata: {
      fieldId, workspaceId: WS, createdAt: 1, name: schema.name,
      changeScope: schema.changeScope, hidden: false, origin: 'user' as const,
    },
    schema,
  })), {workspaceId: WS})
  await repo.whenPropertyDefinitionsReady(WS)
  // Late resolution only runs once the per-open pass has.
  vi.useFakeTimers()
  repo.scheduleReferenceTargetDerivePass(WS)
  await vi.runAllTimersAsync()
  vi.useRealTimers()
  await repo.awaitReferenceTargetDerive()
  await repo.tx(async tx => {
    await tx.create({id: BAR, workspaceId: WS, parentId: null, orderKey: 'a0', content: 'Bar', properties: {alias: ['Bar']}})
    await tx.create({id: OWNER, workspaceId: WS, parentId: null, orderKey: 'a1', content: 'owner'})
  }, SCOPE)
})

const cell = async (name: string): Promise<unknown> =>
  (JSON.parse((await h.db.get<{p: string}>('SELECT properties_json AS p FROM blocks WHERE id = ?', [OWNER])).p) as Record<string, unknown>)[name]

const newPageId = async (): Promise<string | undefined> =>
  (await h.db.getOptional<{id: string}>(`SELECT id FROM blocks WHERE content = 'New' AND deleted = 0`))?.id

const valueRow = () => h.db.get<{id: string; parent_id: string}>(
  `SELECT v.id, v.parent_id FROM blocks v JOIN blocks f ON v.parent_id = f.id WHERE f.parent_id = ? AND v.deleted = 0`, [OWNER])

/** Commit `edit`, and wait until the page it names has reached the owner's cell. */
const editAndResolve = async (name: string, edit: (tx: Tx) => Promise<unknown>): Promise<void> => {
  repo.undoManager.clear()
  await repo.tx(async tx => { await edit(tx) }, SCOPE)
  await vi.waitFor(async () => {
    const id = await newPageId()
    expect(id).toBeDefined()
    expect([await cell(name)].flat()).toContain(id)
  }, {timeout: 5_000})
}

describe('undo of a value whose page resolved later', {timeout: 20_000}, () => {
  it.each([
    ['with the owner\'s text in the same edit', true],
    ['on its own', false],
  ])('drops a list member added %s', async (_, editsOwner) => {
    await repo.tx(tx => tx.setProperty(OWNER, links, [BAR] as never), SCOPE)
    const {parent_id: fieldRow} = await valueRow()
    await editAndResolve('links', async tx => {
      await tx.create({workspaceId: WS, parentId: fieldRow, orderKey: 'z', content: '[[New]]'})
      if (editsOwner) await tx.update(OWNER, {content: 'owner [[Bar]]'})
    })

    expect(await repo.undo()).toBe(true)

    expect(await cell('links')).toEqual([BAR])
  })

  it('drops the member beside one this device cannot read yet', async () => {
    await repo.tx(tx => tx.setProperty(OWNER, links, [BAR] as never), SCOPE)
    const {parent_id: fieldRow} = await valueRow()
    // Raw, as sync applies it: a page of that name has not arrived.
    await h.db.writeTransaction(tx => tx.execute(
      `INSERT INTO blocks (id, workspace_id, parent_id, order_key, content, properties_json, references_json,
         created_at, updated_at, user_updated_at, created_by, updated_by, deleted)
       VALUES (?, ?, ?, 'y', '[[Elsewhere]]', '{}', '[]', 1, 1, 1, 'user-1', 'user-1', 0)`,
      [uuid(77), WS, fieldRow]))
    await editAndResolve('links', tx =>
      tx.create({workspaceId: WS, parentId: fieldRow, orderKey: 'z', content: '[[New]]'}))

    expect(await repo.undo()).toBe(true)

    expect(await cell('links')).toEqual([BAR])
  })

  it('puts back a scalar the edit replaced', async () => {
    await repo.tx(tx => tx.setProperty(OWNER, assignee, BAR as never), SCOPE)
    const {id} = await valueRow()
    await editAndResolve('assignee', async tx => {
      await tx.update(id, {content: '[[New]]'})
      await tx.update(OWNER, {content: 'owner ((' + BAR + '))'})
    })

    expect(await repo.undo()).toBe(true)

    expect(await cell('assignee')).toBe(BAR)
  })

  it('unsets a property whose rows the edit created', async () => {
    await editAndResolve('assignee', async tx => {
      const fieldRow = await tx.create({
        workspaceId: WS, parentId: OWNER, orderKey: 'a0', content: propertyFieldContent(ASSIGNEE_FIELD),
      })
      await tx.create({workspaceId: WS, parentId: fieldRow, orderKey: 'a0', content: '[[New]]'})
    })

    expect(await repo.undo()).toBe(true)

    expect(await cell('assignee')).toBeUndefined()
  })

  it('leaves another cell that disagrees with its rows as it was', async () => {
    await repo.tx(tx => tx.setProperty(OWNER, links, [BAR] as never), SCOPE)
    await editAndResolve('assignee', async tx => {
      const fieldRow = await tx.create({
        workspaceId: WS, parentId: OWNER, orderKey: 'z', content: propertyFieldContent(ASSIGNEE_FIELD),
      })
      await tx.create({workspaceId: WS, parentId: fieldRow, orderKey: 'a0', content: '[[New]]'})
    })
    await h.db.execute(`UPDATE blocks SET properties_json = json_set(properties_json, '$.links', json('[]')) WHERE id = ?`, [OWNER])

    expect(await repo.undo()).toBe(true)

    expect(await cell('assignee')).toBeUndefined()
    expect(await cell('links')).toEqual([])
  })
})

it('undo moves a property off the empty page it removes, before its references are derived', async () => {
  const note = uuid(3)
  await repo.tx(async tx => {
    await tx.setProperty(OWNER, assignee, BAR as never)
    await tx.create({id: note, workspaceId: WS, parentId: null, orderKey: 'a2', content: 'see [[Bar]]'})
  }, SCOPE)
  await repo.awaitProcessors()
  repo.undoManager.clear()
  await repo.tx(tx => tx.delete(BAR), SCOPE)
  await repo.tx(tx => tx.update(note, {content: 'see [[Bar]], edited'}), SCOPE)
  await repo.awaitProcessors()
  const {id: empty} = await h.db.get<{id: string}>(`SELECT id FROM blocks WHERE content = 'Bar' AND parent_id IS NULL AND deleted = 0`)
  expect(empty).not.toBe(BAR)
  // Raw: the value names the page, and only its owner's cell shows it so far.
  const {id: value} = await valueRow()
  await h.db.writeTransaction(async tx => {
    await tx.execute(`UPDATE blocks SET content = '[[Bar]]', reference_target_id = ?, references_json = ? WHERE id = ?`,
      [empty, JSON.stringify([{id: empty, alias: 'Bar'}]), value])
    await tx.execute(`UPDATE blocks SET properties_json = json_set(properties_json, '$.assignee', ?), references_json = '[]'
      WHERE id = ?`, [empty, OWNER])
  })

  expect(await repo.undo()).toBe(true)
  expect(await repo.undo()).toBe(true)

  expect(await cell('assignee')).toBe(BAR)
}, 20_000)

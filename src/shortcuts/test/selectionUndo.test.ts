// @vitest-environment node
/** A structural gesture on a selection is one undo step, however many blocks it writes. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChangeScope } from '@/data/api'
import { isCollapsedProp } from '@/data/properties'
import type { Repo } from '@/data/repo'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { bindBlockActionContext, createSharedBlockActions, type BlockAction } from '@/shortcuts/blockActions'
import { ActionContextTypes, type ActionTrigger } from '@/shortcuts/types'
import { applyToAllBlocksInSelection, type ApplyToAllOptions } from '@/shortcuts/utils'

const WS = 'ws-selection-undo'
const BLOCKS = {scope: ChangeScope.BlockDefault}

let db: TestDb
let repo: Repo
beforeAll(async () => { db = await createTestDb() })
afterAll(async () => { await db.cleanup() })

beforeEach(async () => {
  await resetTestDb(db.db)
  ;({repo} = createTestRepo({db: db.db}))
  repo.setActiveWorkspaceId(WS)
  await repo.tx(async tx => {
    const add = (id: string, parentId: string | null, orderKey: string) =>
      tx.create({id, workspaceId: WS, parentId, orderKey, content: id})
    await add('page', null, 'a0')
    await add('top', 'page', 'a0')
    for (const [n, id] of ['a', 'b', 'c', 'd'].entries()) await add(id, 'top', `a${n}`)
    await add('last', 'page', 'a1')
  }, BLOCKS)
  repo.undoManager.clear()
})

const rows = () => db.db.getAll(
  'SELECT id, parent_id, order_key, content, properties_json, deleted FROM blocks ORDER BY id')
const children = (id: string) => repo.query.childIds({id, propertyChildren: 'none'}).load()
const undoSteps = () => repo.undoManager.depths(ChangeScope.BlockDefault).undo

const onSelection = async (action: BlockAction, ids: readonly string[], options?: ApplyToAllOptions) => {
  await applyToAllBlocksInSelection(bindBlockActionContext(ActionContextTypes.NORMAL_MODE, action), options)
    .handler({
      selectedBlocks: ids.map(id => repo.block(id)), anchorBlock: null, uiStateBlock: repo.block('page'), scopeRootId: 'page',
    }, {} as ActionTrigger)
}

describe('one undo takes back a gesture on a selection, and one redo repeats it', () => {
  it.each([
    ['indent', 'indentBlock', undefined, ['b', 'c', 'd'], async () => expect(await children('a')).toEqual(['b', 'c', 'd'])],
    ['outdent', 'outdentBlock', {applyInReverseOrder: true}, ['b', 'c'], async () => expect(await children('page')).toEqual(['top', 'b', 'c', 'last'])],
    ['move up', 'moveBlockUp', undefined, ['c', 'd'], async () => expect(await children('top')).toEqual(['a', 'c', 'd', 'b'])],
    ['move down', 'moveBlockDown', {applyInReverseOrder: true}, ['a', 'b'], async () => expect(await children('top')).toEqual(['c', 'a', 'b', 'd'])],
    ['collapse', 'toggleBlockCollapse', undefined, ['a', 'b', 'c'], () => {
      for (const id of ['a', 'b', 'c']) expect(repo.block(id).peekProperty(isCollapsedProp)).toBe(true)
    }],
  ] as const)('%s', async (_name, action, options, selected, landed) => {
    const before = await rows()

    await onSelection(createSharedBlockActions({repo})[action], selected, options)

    await landed()
    expect(undoSteps()).toBe(1)
    const after = await rows()
    expect(await repo.undo()).toBe(true)
    expect(await rows()).toEqual(before)
    expect(await repo.redo()).toBe(true)
    expect(await rows()).toEqual(after)
  })
})

it('moves the blocks it can when one is refused, still as one step', async () => {
  const before = await rows()

  // `top` is a direct child of the page this surface shows, so it cannot outdent.
  await onSelection(createSharedBlockActions({repo}).outdentBlock, ['top', 'b', 'last', 'c'], {applyInReverseOrder: true})

  expect(await children('page')).toEqual(['top', 'b', 'c', 'last'])
  expect(undoSteps()).toBe(1)
  expect(await repo.undo()).toBe(true)
  expect(await rows()).toEqual(before)
})

it('stops at a block that fails, and one undo takes back the ones before it', async () => {
  const before = await rows()
  const {toggleBlockCollapse} = createSharedBlockActions({repo})
  const failsOnC: BlockAction = {
    ...toggleBlockCollapse,
    handler: vi.fn<BlockAction['handler']>(async (deps, trigger) => {
      if (deps.block.id === 'c') throw new Error('no such luck')
      await toggleBlockCollapse.handler(deps, trigger)
    }),
  }

  await expect(onSelection(failsOnC, ['a', 'b', 'c', 'd'])).rejects.toThrow('no such luck')

  expect(failsOnC.handler).toHaveBeenCalledTimes(3)
  expect(repo.block('b').peekProperty(isCollapsedProp)).toBe(true)
  expect(await repo.undo()).toBe(true)
  expect(await rows()).toEqual(before)
})

it('leaves later edits to the same blocks as steps of their own', async () => {
  await onSelection(createSharedBlockActions({repo}).indentBlock, ['b', 'c'])
  await repo.block('b').setContent('edited')

  expect(undoSteps()).toBe(2)
  await repo.undo()
  expect(await children('a')).toEqual(['b', 'c'])
})

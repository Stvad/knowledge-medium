// @vitest-environment node
/**
 * Core `moveBlocksTo` behavior: one transaction of `core.move` calls
 * (all-or-nothing, one undo entry), a block moved with its ancestor, and
 * the cycle backstop for a destination inside the movers' own subtree.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { CycleError, ChangeScope } from '@/data/api'
import { Repo } from '@/data/repo'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { moveBlocksInTx } from '@/data/mutators'
import { keyBetween } from '@/data/orderKey'
import { isCollapsedProp } from '@/data/properties.js'
import { moveBlocksTo } from './moveBlocks.ts'

const WS = 'ws-1'

let sharedDb: TestDb
let repo: Repo
beforeAll(async () => { sharedDb = await createTestDb() })
afterAll(async () => { await sharedDb.cleanup() })

beforeEach(async () => {
  lastKeyByParent.clear()
  await resetTestDb(sharedDb.db)
  repo = createTestRepo({ db: sharedDb.db, user: { id: 'user-1' } }).repo
  repo.setActiveWorkspaceId(WS)
})

/** Seed a block directly (ungrouped tx) so seeding never lands in the
 *  undo stack the tests assert against. Order keys are GENERATED via
 *  `keyBetween` rather than hand-written: hand-written stand-ins like
 *  'a0' are rejected by the real base62 format on any path that
 *  validates them (moving to the workspace root enumerates and
 *  re-keys its siblings, and blew up on exactly that). */
const lastKeyByParent = new Map<string, string | null>()

const seed = async (
  id: string,
  parentId: string | null,
  content = id,
): Promise<void> => {
  const bucket = parentId ?? '\u0000root'
  const orderKey = keyBetween(lastKeyByParent.get(bucket) ?? null, null)
  lastKeyByParent.set(bucket, orderKey)
  await repo.tx(async tx => {
    await tx.create({ id, workspaceId: WS, parentId, orderKey, content })
  }, { scope: ChangeScope.BlockDefault, description: `seed ${id}` })
}

const childIds = async (parentId: string): Promise<string[]> => {
  const rows = await repo.db.getAll<{ id: string }>(
    'SELECT id FROM blocks WHERE parent_id = ? AND deleted = 0 ORDER BY order_key, id',
    [parentId],
  )
  return rows.map(r => r.id)
}

const parentOf = async (id: string): Promise<string | null> => {
  const row = await repo.db.getOptional<{ parent_id: string | null }>(
    'SELECT parent_id FROM blocks WHERE id = ?',
    [id],
  )
  return row?.parent_id ?? null
}

const INTO_DEST = {parentId: 'dest', position: {kind: 'last'}} as const

const depths = () => repo.undoManager.depths(ChangeScope.BlockDefault)

describe('moveBlocksTo', () => {
  it('moves N blocks contiguously under the destination, preserving input order', async () => {
    await seed('dest', null)
    await seed('src', null)
    await seed('c1', 'src')
    await seed('c2', 'src')
    await seed('c3', 'src')
    // A pre-existing child of dest, so "contiguous" is actually exercised
    // rather than trivially true of an empty destination.
    await seed('already-there', 'dest')

    const result = await moveBlocksTo(repo, ['c2', 'c1', 'c3'], INTO_DEST)

    expect(result).toEqual({ movedIds: ['c2', 'c1', 'c3'] })
    expect(await childIds('dest')).toEqual(['already-there', 'c2', 'c1', 'c3'])
    expect(await childIds('src')).toEqual([])
  })

  it('prunes a descendant when both it and its ancestor are in the set', async () => {
    await seed('dest', null)
    await seed('a', null)
    await seed('b', 'a') // child of a

    const result = await moveBlocksTo(repo, ['a', 'b'], INTO_DEST)

    // Only 'a' actually moves; 'b' rides along as a's child, not as a
    // separate move.
    expect(result).toEqual({ movedIds: ['a'] })
    expect(await childIds('dest')).toEqual(['a'])
    expect(await parentOf('b')).toBe('a')
  })

  it.each([
    ['ancestor first', ['a', 'b', 'c']],
    ['descendant first', ['c', 'b', 'a']],
  ])('keeps a block nested that was just moved under another in the set (%s)', async (_, ids) => {
    await seed('dest', null)
    for (const id of ['a', 'between', 'b', 'c']) await seed(id, null)
    // The cache still shows b and c at the root, as after a write from elsewhere.
    await sharedDb.db.execute(`UPDATE blocks SET parent_id = 'a' WHERE id = 'between'`)
    await sharedDb.db.execute(`UPDATE blocks SET parent_id = 'between' WHERE id IN ('b', 'c')`)
    expect(repo.block('b').peek()!.parentId).toBeNull()

    expect(await moveBlocksTo(repo, ids, INTO_DEST)).toEqual({ movedIds: ['a'] })

    expect(await childIds('dest')).toEqual(['a'])
    expect(await childIds('between')).toEqual(['b', 'c'])
  })

  it.each([
    ['in one', 'x'],
    ['under one', 'y'],
  ])('moves a block %s out of a corrupt parent cycle', async (_, id) => {
    await seed('dest', null)
    await seed('x', null)
    await seed('loop', 'x')
    await seed('y', 'x')
    await sharedDb.db.execute(`UPDATE blocks SET parent_id = 'loop' WHERE id = 'x'`)

    expect(await moveBlocksTo(repo, [id], INTO_DEST)).toEqual({ movedIds: [id] })
    expect(await parentOf(id)).toBe('dest')
  })

  it('reads the ancestors siblings share once', async () => {
    await seed('dest', null)
    await seed('top', null)
    await seed('src', 'top')
    for (const id of ['c1', 'c2', 'c3']) await seed(id, 'src')

    await repo.tx(async tx => {
      const get = vi.spyOn(tx, 'get')
      await moveBlocksInTx(tx, ['c1', 'c2', 'c3'], INTO_DEST)
      expect(get.mock.calls.filter(([id]) => id === 'top')).toHaveLength(1)
    }, {scope: ChangeScope.BlockDefault})
  })

  it('moves a block named twice once', async () => {
    await seed('dest', null)
    await seed('a', null)
    expect(await moveBlocksTo(repo, ['a', 'a'], INTO_DEST)).toEqual({ movedIds: ['a'] })
    expect(await childIds('dest')).toEqual(['a'])
  })

  it('one undo entry reverts the whole batch', async () => {
    await seed('dest', null)
    await seed('src', null)
    await seed('c1', 'src')
    await seed('c2', 'src')
    repo.undoManager.clear()

    await moveBlocksTo(repo, ['c1', 'c2'], INTO_DEST)

    expect(depths()).toEqual({ undo: 1, redo: 0 })
    expect(await childIds('dest')).toEqual(['c1', 'c2'])

    expect(await repo.undo()).toBe(true)
    expect(await childIds('src')).toEqual(['c1', 'c2'])
    expect(await childIds('dest')).toEqual([])
  })

  it.each(['before', 'after'] as const)('writes nothing for a block dropped %s itself', async kind => {
    await seed('src', null)
    await seed('c1', 'src')
    // Tied with c1, which placing anything beside c1 would re-key.
    await repo.tx(async tx => {
      const {orderKey} = (await tx.get('c1'))!
      await tx.create({id: 'c2', workspaceId: WS, parentId: 'src', orderKey, content: 'c2'})
    }, {scope: ChangeScope.BlockDefault})
    repo.undoManager.clear()

    await moveBlocksTo(repo, ['c1'], {parentId: 'src', position: {kind, siblingId: 'c1'}})

    expect(depths()).toEqual({ undo: 0, redo: 0 })
    expect(await childIds('src')).toEqual(['c1', 'c2'])
  })

  it('moves nothing for an empty run', async () => {
    await seed('dest', null)
    await repo.tx(tx => moveBlocksInTx(tx, [], INTO_DEST), {scope: ChangeScope.BlockDefault})
    expect(await childIds('dest')).toEqual([])
  })

  it('leaves the first block as it is when the run is dropped beside it', async () => {
    await seed('src', null)
    for (const id of ['c1', 'c2', 'c3']) await seed(id, 'src')
    const before = repo.block('c1').peekRaw()

    await moveBlocksTo(repo, ['c1', 'c3'], {parentId: 'src', position: {kind: 'after', siblingId: 'c1'}})

    expect(await childIds('src')).toEqual(['c1', 'c3', 'c2'])
    expect(repo.block('c1').peekRaw()).toEqual(before)
  })

  it('refuses an anchor that is not under the destination, even one that is moving', async () => {
    await seed('dest', null)
    await seed('src', null)
    await seed('c1', 'src')
    await seed('c2', 'src')

    for (const [ids, siblingId] of [[['c1'], 'c1'], [['c1', 'c2'], 'c1'], [['c1', 'c2'], 'c2']] as const) {
      await expect(moveBlocksTo(repo, ids, {parentId: 'dest', position: {kind: 'after', siblingId}}))
        .rejects.toThrow(`${siblingId} not found under dest`)
    }
    expect(await childIds('src')).toEqual(['c1', 'c2'])
  })

  it('refuses to move a block into its own descendant', async () => {
    await seed('a', null)
    await seed('b', 'a')

    await expect(moveBlocksTo(repo, ['a'], {parentId: 'b', position: {kind: 'last'}})).rejects.toThrow(CycleError)
    expect(await parentOf('a')).toBeNull()
    expect(await parentOf('b')).toBe('a')
  })

  it('refuses to move a block into itself', async () => {
    await seed('a', null)

    await expect(moveBlocksTo(repo, ['a'], {parentId: 'a', position: {kind: 'last'}})).rejects.toThrow(CycleError)
    expect(await parentOf('a')).toBeNull()
  })

  it('moves nothing when a later root in the batch fails', async () => {
    // 'x' could move into 'd' on its own; 'p' can't, because 'd' is its
    // own descendant. The batch is one transaction, so x stays put too.
    await seed('x', null)
    await seed('p', null)
    await seed('d', 'p')
    repo.undoManager.clear()

    await expect(
      moveBlocksTo(repo, ['x', 'p'], {parentId: 'd', position: {kind: 'last'}}),
    ).rejects.toThrow(CycleError)

    expect(await parentOf('x')).toBeNull()
    expect(await parentOf('p')).toBeNull()
    expect(await childIds('d')).toEqual([])
    expect(depths()).toEqual({ undo: 0, redo: 0 })
  })

  // All four: placing the blocks one by one at the same position keeps the
  // order for `last` / `before` and reverses it for `first` / `after`.
  describe('preserves input order for every position kind', () => {
    beforeEach(async () => {
      await seed('dest', null)
      await seed('x1', 'dest')
      await seed('x2', 'dest')
      await seed('src', null)
      await seed('a', 'src')
      await seed('b', 'src')
      await seed('c', 'src')
    })

    it('last', async () => {
      await moveBlocksTo(repo, ['a', 'b', 'c'], {parentId: 'dest', position: {kind: 'last'}})
      expect(await childIds('dest')).toEqual(['x1', 'x2', 'a', 'b', 'c'])
    })

    it('first', async () => {
      await moveBlocksTo(repo, ['a', 'b', 'c'], {parentId: 'dest', position: {kind: 'first'}})
      expect(await childIds('dest')).toEqual(['a', 'b', 'c', 'x1', 'x2'])
    })

    it('before an anchor', async () => {
      await moveBlocksTo(repo, ['a', 'b', 'c'], {
        parentId: 'dest', position: {kind: 'before', siblingId: 'x2'},
      })
      expect(await childIds('dest')).toEqual(['x1', 'a', 'b', 'c', 'x2'])
    })

    it('after an anchor', async () => {
      await moveBlocksTo(repo, ['a', 'b', 'c'], {
        parentId: 'dest', position: {kind: 'after', siblingId: 'x1'},
      })
      expect(await childIds('dest')).toEqual(['x1', 'a', 'b', 'c', 'x2'])
    })
  })

  it('moves to the workspace root when parentId is null', async () => {
    await seed('src', null)
    await seed('a', 'src')

    await moveBlocksTo(repo, ['a'], {parentId: null, position: {kind: 'last'}})

    expect(await parentOf('a')).toBeNull()
  })

  // A user-initiated move into a folded destination would otherwise
  // report "Moved 1 block" while the row vanished from the source and
  // stayed hidden at the target — indistinguishable from data loss.
  // `core.move` deliberately doesn't reveal (it's the programmatic
  // primitive); this helper does, like `core.indent` already does.
  it('expands a collapsed destination so the moved blocks are visible', async () => {
    await seed('dest', null)
    await seed('src', null)
    await seed('a', 'src')
    await repo.block('dest').set(isCollapsedProp, true)
    expect(repo.block('dest').peekProperty(isCollapsedProp)).toBe(true)
    repo.undoManager.clear()

    await moveBlocksTo(repo, ['a'], INTO_DEST)

    await repo.block('dest').load()
    expect(repo.block('dest').peekProperty(isCollapsedProp)).toBe(false)
    expect(await childIds('dest')).toEqual(['a'])
    // The reveal joins the move's undo entry rather than adding its own.
    expect(depths()).toEqual({ undo: 1, redo: 0 })
  })

  it('leaves a collapsed destination collapsed when the batch fails', async () => {
    await seed('x', null)
    await seed('p', null)
    await seed('d', 'p')
    await repo.block('d').set(isCollapsedProp, true)

    await expect(
      moveBlocksTo(repo, ['x', 'p'], {parentId: 'd', position: {kind: 'last'}}),
    ).rejects.toThrow(CycleError)

    await repo.block('d').load()
    expect(repo.block('d').peekProperty(isCollapsedProp)).toBe(true)
  })

  // A destination this session never rendered (what the picker's search
  // hands back): the collapse flag must be read from the database, not
  // from the Block facade's cache.
  it('reveals a collapsed destination that is not in the block cache', async () => {
    await seed('dest', null)
    await seed('src', null)
    await seed('a', 'src')
    await repo.block('dest').set(isCollapsedProp, true)
    repo.cache.deleteSnapshot('dest')
    expect(repo.block('dest').peek()).toBeUndefined() // precondition, proven

    await moveBlocksTo(repo, ['a'], INTO_DEST)

    await repo.block('dest').load()
    expect(repo.block('dest').peekProperty(isCollapsedProp)).toBe(false)
  })

  it('leaves an already-expanded destination untouched', async () => {
    await seed('dest', null)
    await seed('src', null)
    await seed('a', 'src')
    repo.undoManager.clear()

    await moveBlocksTo(repo, ['a'], INTO_DEST)

    expect(depths()).toEqual({ undo: 1, redo: 0 })
  })

  it('is a no-op for an empty selection', async () => {
    await seed('dest', null)
    await repo.block('dest').set(isCollapsedProp, true)
    repo.undoManager.clear()

    expect(await moveBlocksTo(repo, [], INTO_DEST)).toEqual({ movedIds: [] })
    expect(depths()).toEqual({ undo: 0, redo: 0 })
  })
})

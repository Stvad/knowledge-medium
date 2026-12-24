// @vitest-environment node
/**
 * What a transaction reads by id: the statements themselves, through the real
 * engine, schema and triggers.
 * `txReads.fuzz.test.ts` compares every answer with a real SELECT.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { ChangeScope, codecs, defineProperty, type BlockData, type Tx } from '@/data/api'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { recordTxStatements } from '@/data/test/txStatements'
import type { Repo } from '@/data/repo'

const WS = 'ws-1'
const SCOPE = {scope: ChangeScope.BlockDefault}
const noteProp = defineProperty<string>('note', {
  codec: codecs.string, defaultValue: '', changeScope: ChangeScope.BlockDefault,
})

let h: TestDb
let repo: Repo
beforeAll(async () => { h = await createTestDb() })
afterAll(async () => { await h.cleanup() })
beforeEach(async () => {
  await resetTestDb(h.db)
  // No processors: only the primitives' own statements are counted.
  repo = createTestRepo({db: h.db, user: {id: 'user-1'}, installKernelRuntime: false}).repo
  repo.setActiveWorkspaceId(WS)
  await repo.tx(async tx => {
    await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0', content: 'root'})
    for (const n of [0, 1, 2]) {
      await tx.create({
        id: `c${n}`, workspaceId: WS, parentId: 'root', orderKey: `a${n}`, content: `child ${n}`,
        properties: {nested: {list: ['kept']}},
      })
    }
  }, SCOPE)
})

const readsById = (statements: readonly string[]): number =>
  statements.filter(sql => /^\s*SELECT[^]*\bWHERE id = \?\s*$/.test(sql)).length

/** By-id reads `body` sends, however many rows it writes. */
const byIdReads = async (body: (tx: Tx) => Promise<unknown>): Promise<number> =>
  readsById(await recordTxStatements(h.db, () => repo.tx(body, SCOPE)))

describe('by-id reads in a transaction', () => {
  it('reads a row from the database once, whichever primitive asks', async () => {
    expect(await byIdReads(async tx => {
      await tx.get('c0')
      await tx.get('c0')
      await tx.getProperty('c0', noteProp)
      await tx.update('c0', {content: 'edited'})
      await tx.get('c0')
      await tx.move('c0', {parentId: 'root', orderKey: 'a5'})
      await tx.delete('c0')
      await tx.get('c0')
    })).toBe(2) // c0, and the parent `move` checks
  })

  it('remembers that a row is missing until the transaction creates it', async () => {
    let created: BlockData | null = null
    expect(await byIdReads(async tx => {
      expect(await tx.get('new')).toBeNull()
      expect(await tx.get('new')).toBeNull()
      await tx.create({id: 'new', workspaceId: WS, parentId: null, orderKey: 'b0', content: 'now here'})
      created = await tx.get('new')
    })).toBe(1)
    expect(created).toMatchObject({id: 'new', content: 'now here'})
  })

  it('answers from the rows a child listing already read', async () => {
    expect(await byIdReads(async tx => {
      for (const child of await tx.childrenOf('root')) {
        await tx.get(child.id)
        await tx.delete(child.id)
      }
    })).toBe(0)
  })

  it('reads each row of an undone entry once', async () => {
    await repo.tx(async tx => {
      for (const id of ['c0', 'c1', 'c2']) await tx.update(id, {content: `${id} edited`})
    }, SCOPE)
    const statements = await recordTxStatements(h.db, () => repo.undo(ChangeScope.BlockDefault))
    expect(readsById(statements)).toBe(3)
    expect(repo.block('c0').peek()?.content).toBe('child 0')
  })

  it.each([
    ['read', async () => {}],
    ['written', async (tx: Tx) => { await tx.update('c0', {content: 'edited'}) }],
  ] as const)('gives each caller its own copy of a %s row', async (_, prepare) => {
    await repo.tx(async tx => {
      await prepare(tx)
      const mine = (await tx.get('c0'))!
      const expected = structuredClone(mine)
      mine.content = 'mutated'
      ;(mine.properties.nested as {list: string[]}).list.push('mutated')
      expect(await tx.get('c0')).toEqual(expected)
      await tx.update('c0', {content: 'final'})
    }, SCOPE)
    const {properties_json: stored} = await h.db.get<{properties_json: string}>(
      `SELECT properties_json FROM blocks WHERE id = 'c0'`)
    expect(JSON.parse(stored)).toEqual({nested: {list: ['kept']}})
  })

  it('is not changed by a caller that later changes what it wrote', async () => {
    await repo.tx(async tx => {
      const references = [{id: 'c1', alias: 'child 1'}]
      await tx.update('c0', {references})
      references.push({id: 'c2', alias: 'child 2'})
      expect((await tx.get('c0'))?.references).toEqual([{id: 'c1', alias: 'child 1'}])
    }, SCOPE)
  })

  it('keeps a written row when a read issued before the write answers after it', async () => {
    await repo.tx(async tx => {
      const {txDb} = (tx as unknown as {ctx: {txDb: {getAll: (...args: unknown[]) => Promise<unknown>}}}).ctx
      const {getAll} = txDb
      let release = () => {}
      const held = new Promise<void>(resolve => { release = resolve })
      txDb.getAll = async (...args) => {
        const rows = await getAll.apply(txDb, args)
        await held
        return rows
      }
      const listing = tx.childrenOf('root')
      await tx.update('c0', {content: 'edited'})
      release()
      expect((await listing)[0]?.content).toBe('child 0')
      expect((await tx.get('c0'))?.content).toBe('edited')
      txDb.getAll = getAll
    }, SCOPE)
  })

  it('answers with the stored form of a written row, not the object the caller passed', async () => {
    await repo.tx(async tx => {
      await tx.create({
        id: 'odd', workspaceId: WS, parentId: null, orderKey: 'b0',
        properties: {gone: undefined, notANumber: NaN, when: new Date(0)},
      })
      expect(Object.entries((await tx.get('odd'))!.properties)).toEqual([
        ['notANumber', null], ['when', '1970-01-01T00:00:00.000Z'],
      ])
    }, SCOPE)
  })

  it('still answers correctly after a statement a trigger rejected', async () => {
    await repo.tx(tx => tx.delete('c1'), SCOPE)
    await repo.tx(async tx => {
      await tx.get('c0')
      // The parent-liveness trigger aborts the INSERT; nothing was written.
      await expect(tx.create({id: 'orphan', workspaceId: WS, parentId: 'c1', orderKey: 'a0'})).rejects.toThrow()
      expect(await tx.get('orphan')).toBeNull()
      await tx.restore('c1')
      await tx.create({id: 'orphan', workspaceId: WS, parentId: 'c1', orderKey: 'a0'})
      expect((await tx.get('orphan'))?.parentId).toBe('c1')
      expect((await tx.get('c1'))?.deleted).toBe(false)
    }, SCOPE)
  })

  it('no trigger writes `blocks`, which would change a row behind the transaction', async () => {
    const triggers = await h.db.getAll<{name: string; sql: string}>(
      `SELECT name, sql FROM sqlite_master WHERE type = 'trigger'`)
    expect(triggers.length).toBeGreaterThan(20)
    // Past the header, whose `AFTER UPDATE ON blocks` names the event.
    const writers = triggers.filter(({sql}) =>
      /\b(INSERT\s+(OR\s+\w+\s+)?INTO|REPLACE\s+INTO|UPDATE(\s+OR\s+\w+)?|DELETE\s+FROM)\s+["'`]?blocks\b/i
        .test(sql.slice(sql.search(/\bBEGIN\b/i))))
    expect(writers.map(({name}) => name)).toEqual([])
  })
})

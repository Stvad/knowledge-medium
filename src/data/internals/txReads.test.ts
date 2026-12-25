// @vitest-environment node
/**
 * What a transaction reads by id, and which columns an update writes: the
 * statements themselves, through the real engine, schema and triggers.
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

/** Listings `tx` sends answer only after the returned function is called, with
 *  what the database held when they were sent. */
const holdListings = (tx: Tx): (() => void) => {
  const {txDb} = (tx as unknown as {ctx: {txDb: {getAll: (...args: unknown[]) => Promise<unknown>}}}).ctx
  const {getAll} = txDb
  let release = () => {}
  const held = new Promise<void>(resolve => { release = resolve })
  txDb.getAll = async (...args) => {
    const rows = await getAll.apply(txDb, args)
    await held
    return rows
  }
  return () => {
    txDb.getAll = getAll
    release()
  }
}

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

  it('lists the children of a parent once, and keeps the list current', async () => {
    const statements = await recordTxStatements(h.db, () => repo.tx(async tx => {
      const ids = async (parentId: string) => (await tx.childrenOf(parentId)).map(row => row.id)
      expect(await ids('root')).toEqual(['c0', 'c1', 'c2'])
      expect(await ids('c1')).toEqual([])
      await tx.create({id: 'new', workspaceId: WS, parentId: 'root', orderKey: 'a0V', content: 'between'})
      await tx.move('c0', {parentId: 'c1', orderKey: 'a0'})
      await tx.delete('c2')
      expect(await ids('root')).toEqual(['new', 'c1'])
      expect(await ids('c1')).toEqual(['c0'])
      expect((await tx.childrenOf('root'))[0]!.content).toBe('between')
    }, SCOPE))
    expect(statements.filter(sql => /WHERE parent_id = \? AND deleted = 0 ORDER BY/.test(sql))).toHaveLength(2)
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
      const release = holdListings(tx)
      const listing = tx.childrenOf('root')
      await tx.update('c0', {content: 'edited'})
      release()
      expect((await listing)[0]?.content).toBe('child 0')
      expect((await tx.get('c0'))?.content).toBe('edited')
    }, SCOPE)
  })

  it('reads a listing again when a write landed before it answered', async () => {
    await repo.tx(async tx => {
      const release = holdListings(tx)
      const listing = tx.childrenOf('root')
      await tx.create({id: 'new', workspaceId: WS, parentId: 'root', orderKey: 'a9'})
      release()
      expect((await listing).map(row => row.id)).toEqual(['c0', 'c1', 'c2'])
      expect((await tx.childrenOf('root')).map(row => row.id)).toEqual(['c0', 'c1', 'c2', 'new'])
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

describe('the columns an update writes', () => {
  /** Give the row entries in every derived index, then mark them, so an entry
   *  a trigger deletes and re-inserts is told apart from one left alone. */
  const TARGET = 'target'
  beforeEach(async () => {
    await repo.tx(tx => tx.create({
      id: TARGET, workspaceId: WS, parentId: null, orderKey: 'c0', content: 'searchable words',
      properties: {alias: ['Name'], types: ['page']},
      references: [{id: 'c0', alias: 'child 0'}],
    }), SCOPE)
    await h.db.execute(`UPDATE block_aliases SET alias_lower = 'MARK' WHERE block_id = ?`, [TARGET])
    await h.db.execute(`UPDATE block_types SET workspace_id = 'MARK' WHERE block_id = ?`, [TARGET])
    await h.db.execute(`UPDATE block_references SET workspace_id = 'MARK' WHERE source_id = ?`, [TARGET])
    await h.db.execute(`UPDATE blocks_fts SET workspace_id = 'MARK' WHERE block_id = ?`, [TARGET])
    await h.db.execute('DELETE FROM ps_crud')
    await h.db.execute('DELETE FROM row_events')
  })

  const rebuilt = async (): Promise<string[]> => {
    const mark = async (sql: string) =>
      (await h.db.getAll<{mark: string}>(sql, [TARGET])).every(row => row.mark === 'MARK')
    const untouched = {
      alias: await mark('SELECT alias_lower AS mark FROM block_aliases WHERE block_id = ?'),
      types: await mark('SELECT workspace_id AS mark FROM block_types WHERE block_id = ?'),
      references: await mark('SELECT workspace_id AS mark FROM block_references WHERE source_id = ?'),
      search: await mark('SELECT workspace_id AS mark FROM blocks_fts WHERE block_id = ?'),
    }
    return Object.entries(untouched).flatMap(([index, same]) => same ? [] : [index])
  }

  const uploaded = async (): Promise<Record<string, unknown>[]> =>
    (await h.db.getAll<{data: string}>('SELECT data FROM ps_crud ORDER BY id'))
      .map(row => (JSON.parse(row.data) as {data: Record<string, unknown>}).data)

  const STAMPS = ['base_updated_at', 'updated_at', 'user_updated_at', 'workspace_id']

  it.each([
    ['content', {content: 'other words'}, ['search'], ['content']],
    ['references', {references: [{id: 'c1', alias: 'child 1'}]}, ['references'], ['references_json']],
    ['properties', {properties: {alias: ['Other'], types: ['page']}}, ['alias', 'types'], ['properties_json']],
    ['the target of a plain block reference', {referenceTargetId: 'c1'}, [], []],
    // Named in the patch but equal to what is stored: only the content is a change.
    ['content beside unchanged fields', {
      content: 'other words', references: [{id: 'c0', alias: 'child 0'}],
      properties: {types: ['page'], alias: ['Name']},
    }, ['search'], ['content']],
  ] as const)('%s: rebuilds only the indexes of what changed, and uploads the change', async (_, patch, indexes, columns) => {
    const before = (await h.db.get<{properties_json: string}>('SELECT properties_json FROM blocks WHERE id = ?', [TARGET]))
    await repo.tx(tx => tx.update(TARGET, structuredClone(patch) as never), SCOPE)

    expect(await rebuilt()).toEqual(indexes)
    const patches = await uploaded()
    expect(patches).toHaveLength(1)
    expect(Object.keys(patches[0]!).sort()).toEqual([...STAMPS, ...columns].sort())
    expect((await h.db.get<{n: number}>('SELECT count(*) AS n FROM row_events')).n).toBe(1)
    // What the transaction published is what it stored.
    const stored = await repo.tx(tx => tx.get(TARGET), SCOPE)
    expect(repo.block(TARGET).peek()).toEqual(stored)
    if (!columns.includes('properties_json' as never)) {
      expect(await h.db.get('SELECT properties_json FROM blocks WHERE id = ?', [TARGET])).toEqual(before)
    }
  })

  it.each([
    ['content', {content: 'searchable words'}],
    ['referenceTargetId', {referenceTargetId: null}],
    ['isFieldForm', {isFieldForm: false}],
    ['references', {references: [{id: 'c0', alias: 'child 0'}]}],
    ['properties', {properties: {types: ['page'], alias: ['Name']}}],
  ])('%s at its stored value writes nothing', async (_, patch) => {
    const statements = await recordTxStatements(h.db, () => repo.tx(tx => tx.update(TARGET, patch), SCOPE))
    expect(statements.filter(sql => sql.startsWith('UPDATE blocks'))).toEqual([])
  })

  it('sends no statement when what it was asked to write is already stored, stamps included', async () => {
    // References in an order the engine would canonicalize count as a change
    // in the patch, and a row minted in this transaction keeps its stamp.
    const references = [{id: 'c1', alias: 'b'}, {id: 'c0', alias: 'a'}]
    const statements = await recordTxStatements(h.db, () => repo.tx(async tx => {
      await tx.create({id: 'minted', workspaceId: WS, parentId: null, orderKey: 'd0', references}, {systemMint: true})
      await tx.update('minted', {references}, {skipMetadata: true})
      expect(await tx.get('minted')).toMatchObject({references, updatedAt: 0})
    }, SCOPE))
    expect(statements.filter(sql => sql.startsWith('UPDATE blocks'))).toEqual([])
  })

  it('is not refused for an alias it does not touch', async () => {
    // Sync may deliver a second claimant; the uniqueness trigger lets it in.
    await h.db.execute(
      `INSERT INTO blocks (id, workspace_id, order_key, content, properties_json, references_json,
         created_at, updated_at, created_by, updated_by)
       VALUES ('twin', ?, 'd0', '', '{"alias":["Name"]}', '[]', 1, 1, 'peer', 'peer')`, [WS])
    await repo.tx(tx => tx.update('twin', {content: 'edited here'}), SCOPE)
    expect((await h.db.get<{content: string}>(`SELECT content FROM blocks WHERE id = 'twin'`)).content).toBe('edited here')
    await expect(repo.tx(tx => tx.update('twin', {properties: {alias: ['Name', 'Second']}}), SCOPE)).rejects.toThrow()
  })

  it('keeps the edit time of a row stored without one, which is read from its `updated_at`', async () => {
    await h.db.execute('UPDATE blocks SET user_updated_at = NULL, updated_at = 7 WHERE id = ?', [TARGET])
    await h.db.execute('DELETE FROM ps_crud')
    await repo.tx(async tx => {
      await tx.stampReferenceTarget(TARGET, 'c1', false)
      await tx.update(TARGET, {content: 'bookkeeping'}, {skipMetadata: true})
      expect((await tx.get(TARGET))?.userUpdatedAt).toBe(7)
    }, SCOPE)
    expect(repo.block(TARGET).peek()?.userUpdatedAt).toBe(7)
    const stored = await h.db.get<{updated_at: number; user_updated_at: number | null}>(
      'SELECT updated_at, user_updated_at FROM blocks WHERE id = ?', [TARGET])
    expect(stored.updated_at).toBeGreaterThan(7)
    expect(stored.user_updated_at).toBe(7)
    // The stamp alone is local: only the update uploads.
    expect(await uploaded()).toHaveLength(1)
  })

  it('leaves stored text it was not asked to change exactly as it is', async () => {
    // Another writer's spelling of the same bag: parsing and re-encoding it would differ.
    const spelled = '{ "types" : ["page"], "alias":["Name"] }'
    await h.db.execute('UPDATE blocks SET properties_json = ? WHERE id = ?', [spelled, TARGET])
    await repo.tx(tx => tx.update(TARGET, {content: 'other words'}), SCOPE)
    expect((await h.db.get<{properties_json: string}>(
      'SELECT properties_json FROM blocks WHERE id = ?', [TARGET])).properties_json).toBe(spelled)
    expect(Object.keys((await uploaded())[0]!)).not.toContain('properties_json')
  })
})

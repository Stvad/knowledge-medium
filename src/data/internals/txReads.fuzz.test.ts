// @vitest-environment node
/**
 * `tx.get` answers from the rows the transaction has read or written, and
 * `tx.childrenOf` from the listings it has read, without asking the database
 * again (`TxImpl.lookup`, `TxImpl.liveChildrenOf`). Oracle: after every step of
 * a random transaction, both answers for every id equal a real SELECT on the same
 * connection, whichever primitive last touched the row, whether the statement
 * was accepted or refused, and whatever a caller did to the objects it holds.
 *
 * The property runs on the kernel runtime, so same-tx processors read and
 * write the same rows; a probe registered after them compares once more, and
 * undo and redo are checked through the cache their replay publishes.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { fuzzParams, fuzzTestTimeout, statefulFuzzGuard } from '@/test/fuzz'
import {
  ChangeScope, CodecError, codecs, defineProperty, defineSameTxProcessor, type Tx,
} from '@/data/api'
import { blockToRow, parseBlockRow, SELECT_BLOCK_COLUMNS_SQL, type BlockRow } from '@/data/blockSchema'
import { sameTxProcessorsFacet } from '@/data/facets'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { assertLegalKernelRejection } from '@/data/test/fuzzKernelHarness'
import { releaseTestRepos } from '@/data/test/testRepoScope'
import type { Repo } from '@/data/repo'

const WS = 'ws-tx-reads'
const SCOPE = {scope: ChangeScope.BlockDefault}
/** Ids an op may name: some seeded, the rest missing until an op creates them. */
const IDS = ['r0', 'r1', 'r2', 'r3', 'r4', 'r5'] as const
const SEEDED = 3

const listProp = defineProperty<readonly string[]>('fuzz-list', {
  codec: codecs.list(codecs.string), defaultValue: [], changeScope: ChangeScope.BlockDefault,
})

type Op = SingleOp | {op: 'overlap'; id: number; writes: SingleOp[]}
type SingleOp =
  | {op: 'get' | 'children' | 'parent' | 'deletedChildren' | 'delete' | 'unset' | 'getProperty'; id: number}
  | {op: 'create' | 'createOrGet'; id: number; parent: number | null; key: string; content: string; props: unknown}
  | {op: 'createMany'; first: number; parent: number | null; content: string}
  | {op: 'update' | 'restore'; id: number; content?: string; props?: unknown; refs?: number[]}
  | {op: 'move'; id: number; parent: number | null; key: string}
  | {op: 'setProperty'; id: number; value: string[]}
  | {op: 'stamp'; id: number; target: number | null; field: boolean}

const id = fc.nat(IDS.length - 1)
const parent = fc.option(id, {nil: null})
const key = fc.constantFrom('a0', 'a1', 'b0', 'c0')
const content = fc.oneof(fc.string({maxLength: 6}), fc.constantFrom('((r0))', '[[Name]]', '日本語'))
/** Bags JSON does not carry as given (`undefined`, `NaN`, a Date), and aliases
 *  two rows may both claim, which the storage trigger refuses. */
const props = fc.oneof(
  fc.record({alias: fc.subarray(['Name', 'Other'])}),
  fc.dictionary(fc.constantFrom('x', 'y', '7', 'fuzz-list'),
    fc.oneof(fc.jsonValue({maxDepth: 2}), fc.constantFrom(undefined, NaN, new Date(0))), {maxKeys: 3}),
)
/** The writes to one existing row. */
const rowWriteArb = fc.oneof(
  fc.record({op: fc.constantFrom('update', 'update', 'restore'), id, content, props, refs: fc.array(id, {maxLength: 3})},
    {requiredKeys: ['op', 'id']}),
  fc.record({op: fc.constant('delete'), id}),
  fc.record({op: fc.constant('move'), id, parent, key}),
  fc.record({op: fc.constant('setProperty'), id, value: fc.array(fc.string({maxLength: 3}), {maxLength: 2})}),
  fc.record({op: fc.constant('stamp'), id, target: parent, field: fc.boolean()}),
) as fc.Arbitrary<SingleOp>
const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({op: fc.constantFrom('get', 'children', 'parent', 'deletedChildren', 'unset', 'getProperty'), id}),
  fc.record({op: fc.constantFrom('create', 'createOrGet'), id, parent, key, content, props}),
  fc.record({op: fc.constant('createMany' as const), first: fc.nat(IDS.length - 2), parent, content}),
  {arbitrary: rowWriteArb, weight: 4},
  // Writes to one row that all read it before any of them wrote it.
  {arbitrary: fc.record({op: fc.constant('overlap' as const), id, writes: fc.array(rowWriteArb, {minLength: 2, maxLength: 3})})
    .map(({op, id, writes}) => ({op, id, writes: writes.map(write => ({...write, id}))})), weight: 2},
) as fc.Arbitrary<Op>
const caseArb = fc.record({
  txs: fc.array(fc.array(opArb, {minLength: 1, maxLength: 8}), {minLength: 1, maxLength: 4}),
  replays: fc.array(fc.constantFrom('undo' as const, 'redo' as const), {maxLength: 5}),
})

const at = (index: number | null): string | null => index === null ? null : IDS[index]!

/** Change everything reachable from an object the transaction handed out or
 *  was given, as a careless caller may. */
const scribble = (value: unknown): void => {
  if (Array.isArray(value)) {
    value.forEach(scribble)
    value.push('scribbled')
  } else if (value !== null && typeof value === 'object') {
    Object.values(value).forEach(scribble)
    ;(value as Record<string, unknown>).scribbled = true
  }
}

const apply = async (tx: Tx, op: Op): Promise<void> => {
  if (op.op !== 'overlap') return applyOne(tx, op)
  const settled = await Promise.allSettled(op.writes.map(write => applyOne(tx, write)))
  const failed = settled.find(result => result.status === 'rejected')
  if (failed) throw failed.reason
}

const applyOne = async (tx: Tx, op: SingleOp): Promise<void> => {
  const target = 'id' in op ? IDS[op.id]! : ''
  switch (op.op) {
    case 'get': return scribble(await tx.get(target))
    case 'children': return scribble(await tx.childrenOf(target))
    case 'parent': return scribble(await tx.parentOf(target))
    case 'deletedChildren': return scribble(await tx.deletedChildrenOf(target))
    case 'getProperty': return scribble(await tx.getProperty(target, listProp).catch((error: unknown) => {
      // A generated bag may hold something that is not a list under this name.
      if (!(error instanceof CodecError)) throw error
    }))
    case 'delete': return tx.delete(target)
    case 'unset': return tx.unsetProperty(target, listProp)
    case 'move': return tx.move(target, {parentId: at(op.parent), orderKey: op.key})
    case 'stamp': return tx.stampReferenceTarget(target, at(op.target), op.field)
    case 'create': case 'createOrGet': {
      const properties = structuredClone(op.props) as Record<string, unknown>
      await tx[op.op]({
        id: target, workspaceId: WS, parentId: at(op.parent), orderKey: op.key, content: op.content, properties,
      })
      return scribble(properties)
    }
    case 'createMany':
      // The second row names the first as its parent.
      await tx.createMany([
        {id: IDS[op.first]!, workspaceId: WS, parentId: at(op.parent), orderKey: 'a0', content: op.content},
        {id: IDS[op.first + 1]!, workspaceId: WS, parentId: IDS[op.first]!, orderKey: 'a0'},
      ])
      return
    case 'update': case 'restore': {
      const patch = {
        ...(op.content === undefined ? {} : {content: op.content}),
        ...(op.props === undefined ? {} : {properties: structuredClone(op.props) as Record<string, unknown>}),
        ...(op.refs === undefined ? {} : {references: op.refs.map(ref => ({id: IDS[ref]!, alias: `a${ref}`}))}),
      }
      await tx[op.op](target, patch)
      return scribble(patch.properties)
    }
    case 'setProperty': {
      const value = [...op.value]
      await tx.setProperty(target, listProp, value)
      return scribble(value)
    }
  }
}

const SELECT = `SELECT ${SELECT_BLOCK_COLUMNS_SQL} FROM blocks WHERE id = ?`
const SELECT_CHILDREN = `SELECT ${SELECT_BLOCK_COLUMNS_SQL} FROM blocks WHERE parent_id = ? AND deleted = 0 ORDER BY order_key, id`

const expectReadsMatchDatabase = async (tx: Tx, when: string): Promise<void> => {
  for (const rowId of IDS) {
    const row = await tx.readDb.getOptional<BlockRow>(SELECT, [rowId])
    expect(await tx.get(rowId), `${rowId} ${when}`).toEqual(row === null ? null : parseBlockRow(row))
    const children = await tx.readDb.getAll<BlockRow>(SELECT_CHILDREN, [rowId])
    expect(await tx.childrenOf(rowId), `children of ${rowId} ${when}`).toEqual(children.map(parseBlockRow))
  }
}

let h: TestDb
beforeAll(async () => { h = await createTestDb() })
afterAll(async () => { await h.cleanup() })

const {run} = statefulFuzzGuard()

/** What a refused statement throws when only the storage triggers refuse it. */
const isTriggerRefusal = (error: unknown): boolean =>
  error instanceof Error && /alias_collision|parent_deleted|parent must exist/.test(error.message)

describe('reads in a transaction', () => {
  it('always equal a real SELECT', async () => {
    let probed = 0
    let refused = 0
    const probe = defineSameTxProcessor({
      name: 'test.compareReads',
      watches: {kind: 'field', table: 'blocks', fields: ['content', 'properties', 'references', 'parentId', 'deleted']},
      apply: async (_event, ctx) => {
        probed += 1
        await expectReadsMatchDatabase(ctx.tx, 'after the same-tx processors')
      },
    })
    const expectCacheMatchesDatabase = async (repo: Repo, when: string): Promise<void> => {
      for (const rowId of IDS) {
        const cached = repo.block(rowId).peek()
        if (!cached) continue
        // The cache holds the values as written; `NaN` is stored as null.
        expect(parseBlockRow(blockToRow(cached)), `${rowId} ${when}`).toEqual(parseBlockRow(await h.db.get<BlockRow>(SELECT, [rowId])))
      }
    }

    await fc.assert(fc.asyncProperty(caseArb, ({txs, replays}) => run(7, async () => {
      await resetTestDb(h.db)
      const {repo} = createTestRepo({db: h.db, extensions: [sameTxProcessorsFacet.of(probe)]})
      try {
        repo.setActiveWorkspaceId(WS)
        await repo.tx(async tx => {
          for (let n = 0; n < SEEDED; n++) {
            await tx.create({
              id: IDS[n]!, workspaceId: WS, parentId: n === 0 ? null : IDS[0]!, orderKey: `a${n}`, content: `seed ${n}`,
            })
          }
        }, SCOPE)
        for (const ops of txs) {
          try {
            await repo.tx(async tx => {
              for (const op of ops) {
                try {
                  await apply(tx, op)
                } catch (error) {
                  if (!isTriggerRefusal(error)) assertLegalKernelRejection(error, JSON.stringify(op))
                  refused += 1
                }
                await expectReadsMatchDatabase(tx, `after ${JSON.stringify(op)}`)
              }
            }, SCOPE)
          } catch (error) {
            if (!isTriggerRefusal(error)) assertLegalKernelRejection(error, JSON.stringify(ops))
          }
          await expectCacheMatchesDatabase(repo, `after ${JSON.stringify(ops)}`)
        }
        for (const action of replays) {
          try {
            await repo[action]()
          } catch (error) {
            // `tx.delete` alone leaves live children under a tombstone, where a
            // replay may not put a row back.
            if (!isTriggerRefusal(error)) assertLegalKernelRejection(error, action)
          }
          await expectCacheMatchesDatabase(repo, `after ${action}`)
        }
      } finally {
        await releaseTestRepos([repo])
      }
    })), fuzzParams(15))
    expect(probed).toBeGreaterThan(0)
    expect(refused).toBeGreaterThan(0)
  }, fuzzTestTimeout())
})

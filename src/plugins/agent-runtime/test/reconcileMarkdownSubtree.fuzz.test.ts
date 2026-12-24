// @vitest-environment node
/**
 * Fuzz: `reconcile-markdown-subtree`, the command that keeps an agent's reply
 * in step with its text while people edit around and inside it. See
 * `src/test/fuzz.ts` for tiers and `docs/fuzzing.md` for conventions.
 *
 * One case sends a sequence of outlines under two keys (two replies below one
 * parent) and lets a person add, move and delete blocks in between. Each
 * outline is generated as a tree and rendered to bullets, so the expected
 * shape never comes from the parser or the reconciler. The rows are read back
 * with plain SQL.
 *
 * After every call, for the key it was sent under:
 *
 *  1. The returned blocks have the nesting, order and text of the outline.
 *  2. A final call leaves no other block of that key where the reconciler
 *     looks for them, and sending the same text again changes no row.
 *  3. A call that isn't final deletes nothing.
 *  4. Every other block (a person's note, the other reply, anything nested
 *     under either) stays live, keeps its text, author and edit time, and
 *     still hangs below the parent. Its row is untouched unless the reply block it hung from was
 *     pruned, and blocks that hung together stay together in the same order.
 */
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { kernelDataExtension } from '@/data/kernelDataExtension'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { releaseTestRepos } from '@/data/test/testRepoScope'
import { fuzzParams, fuzzTestTimeout, statefulFuzzGuard, isSmokeTier } from '@/test/fuzz'
import { executeCommand } from '../commands'
import { agentRuntimeDataExtension } from '../dataExtension'
import { agentSubtreeKeyProp } from '../schema'
import { createTestAgentContext } from './createTestAgentContext'

const WS = 'ws-1'
const USER = {id: 'user-1', name: 'Alice'}
const PARENT = '11111111-1111-4111-8111-111111111111'
const KEYS = ['reply:one', 'reply:two'] as const

// ─── outlines ─────────────────────────────────────────────────────────

/** One bullet: its text and depth. The first is at depth 0, and none is more
 *  than one level below the bullet before it. */
interface Bullet { text: string; depth: number }

const outlineArb = (minLength: number): fc.Arbitrary<Bullet[]> => fc.array(
  fc.record({text: fc.constantFrom('a', 'b', 'c', 'd'), up: fc.nat(3)}),
  {minLength, maxLength: 6},
).map(bullets => {
  let depth = -1
  return bullets.map(({text, up}) => {
    depth = Math.max(0, depth + 1 - up)
    return {text, depth}
  })
})

const render = (outline: readonly Bullet[]): string =>
  outline.map(({text, depth}) => `${'  '.repeat(depth)}- ${text}`).join('\n')

/** Position of each bullet's parent bullet, -1 at the top. */
const parentPositions = (outline: readonly Bullet[]): number[] =>
  outline.map(({depth}, i) => outline.slice(0, i).findLastIndex(earlier => earlier.depth === depth - 1))

type Op =
  | {kind: 'send'; key: 0 | 1; outline: Bullet[]; final: boolean}
  /** A failure or cancel note: the whole text as one block. */
  | {kind: 'note'; key: 0 | 1}
  /** Two notes in a row are how someone's blocks get an order to keep. */
  | {kind: 'add'; under: number; at: number; two: boolean}
  | {kind: 'move'; block: number; under: number; at: number}
  | {kind: 'delete'; block: number}

const index = fc.nat(30)
const keyArb = fc.constantFrom<0 | 1>(0, 0, 0, 1)
const opArb: fc.Arbitrary<Op> = fc.oneof(
  {weight: 6, arbitrary: fc.record({
    kind: fc.constant('send' as const), key: keyArb, outline: outlineArb(0), final: fc.boolean(),
  })},
  {weight: 1, arbitrary: fc.record({kind: fc.constant('note' as const), key: keyArb})},
  {weight: 4, arbitrary: fc.record({
    kind: fc.constant('add' as const), under: fc.oneof(fc.constant(0), index), at: index, two: fc.boolean(),
  })},
  {weight: 2, arbitrary: fc.record({kind: fc.constant('move' as const), block: index, under: index, at: index})},
  {weight: 1, arbitrary: fc.record({kind: fc.constant('delete' as const), block: index})},
)

const caseArb = fc.record({
  childBacked: fc.boolean(),
  // A draft, whatever happens to it, and the final text.
  ops: fc.tuple(outlineArb(2), fc.array(opArb, {maxLength: 7}), outlineArb(0)).map(([draft, middle, last]): Op[] => [
    {kind: 'send', key: 0, outline: draft, final: false},
    ...middle,
    {kind: 'send', key: 0, outline: last, final: true},
  ]),
})

// ─── reading the tree back ────────────────────────────────────────────

interface Row {
  id: string
  parent_id: string | null
  order_key: string
  content: string
  properties_json: string
  updated_by: string
  user_updated_at: number
  is_field_form: number
  deleted: number
}

const bySiblingOrder = (a: Row, b: Row): number =>
  a.order_key < b.order_key ? -1 : a.order_key > b.order_key ? 1 : a.id < b.id ? -1 : 1

/** The live outline below PARENT, property rows left out. */
class Tree {
  readonly blocks: Row[] = []
  private readonly byId = new Map<string, Row>()
  private readonly children = new Map<string, Row[]>()

  constructor(readonly rows: readonly Row[]) {
    for (const row of rows) {
      if (row.deleted || row.is_field_form || row.parent_id === null) continue
      const siblings = this.children.get(row.parent_id)
      if (siblings) siblings.push(row)
      else this.children.set(row.parent_id, [row])
    }
    const walk = (id: string) => {
      for (const row of this.childrenOf(id)) {
        this.blocks.push(row)
        this.byId.set(row.id, row)
        walk(row.id)
      }
    }
    for (const siblings of this.children.values()) siblings.sort(bySiblingOrder)
    walk(PARENT)
  }

  childrenOf(id: string): Row[] {
    return this.children.get(id) ?? []
  }
  get(id: string): Row | undefined {
    return this.byId.get(id)
  }
  /** The blocks the reconciler owns: tagged, and reached through tagged ones. */
  owned(key: string): Row[] {
    const walk = (id: string): Row[] => this.childrenOf(id)
      .filter(row => (JSON.parse(row.properties_json) as Record<string, unknown>)[agentSubtreeKeyProp.name] === key)
      .flatMap(row => [row, ...walk(row.id)])
    return walk(PARENT)
  }
  isBelow(id: string, ancestor: string): boolean {
    for (let at: string | null = id; at !== null; at = this.get(at)?.parent_id ?? null) if (at === ancestor) return true
    return false
  }
}

/** Shapes the properties depend on reaching, counted over the run. */
const reached = {
  /** A block kept from an earlier call changed its parent. */
  renested: 0,
  /** Several of someone's blocks outlived the reply block they hung from. */
  rescuedTogether: 0,
  /** Someone's block sat between two blocks of the reply. */
  wedged: 0,
}

describe('fuzz: reconcile-markdown-subtree', () => {
  let sharedDb: TestDb
  const guard = statefulFuzzGuard()
  beforeAll(async () => { sharedDb = await createTestDb() })
  afterAll(async () => { await sharedDb.cleanup() })

  const readTree = async (): Promise<Tree> => new Tree(await sharedDb.db.getAll<Row>('SELECT * FROM blocks ORDER BY id'))

  const runCase = async ({childBacked, ops}: {childBacked: boolean; ops: Op[]}): Promise<void> => {
    await resetTestDb(sharedDb.db)
    await sharedDb.db.execute(
      `INSERT INTO workspaces (id, name, owner_user_id, create_time, update_time, encryption_mode, properties_migration)
       VALUES (?, 'test ws', ?, 1, 1, 'none', ?)`,
      [WS, USER.id, childBacked ? 'children' : 'cell'],
    )
    const {repo} = createTestRepo({db: sharedDb.db, user: USER})
    const context = createTestAgentContext(repo, WS, [kernelDataExtension, agentRuntimeDataExtension])
    let commandId = 0
    let notes = 0
    const send = (key: string, markdown: string, final: boolean, shape: 'outline' | 'block') => executeCommand({
      commandId: `c${++commandId}`, type: 'reconcile-markdown-subtree', parentId: PARENT, markdown, key, final, shape,
    }, context) as Promise<{ids: string[]; rootIds: string[]}>

    const checkedSend = async (key: string, outline: Bullet[], final: boolean, shape: 'outline' | 'block') => {
      const before = await readTree()
      const owned = new Set(before.owned(key).map(row => row.id))
      const others = before.blocks.filter(row => !owned.has(row.id))
      const markdown = shape === 'block' ? outline[0]!.text : render(outline)

      const {ids, rootIds} = await send(key, markdown, final, shape)
      const after = await readTree()

      // 1
      const parents = parentPositions(outline)
      const parentIds = parents.map(position => position === -1 ? PARENT : ids[position])
      expect(ids.map(id => ({text: after.get(id)?.content, parent: after.get(id)?.parent_id})))
        .toEqual(outline.map(({text}, i) => ({text, parent: parentIds[i]})))
      expect(rootIds).toEqual(ids.filter((_, i) => parents[i] === -1))
      const sent = new Set(ids)
      for (const parentId of new Set(parentIds)) {
        expect(after.childrenOf(parentId!).map(row => row.id).filter(id => sent.has(id)))
          .toEqual(ids.filter((_, i) => parentIds[i] === parentId))
      }

      // 3, 4
      if (!final) expect(before.blocks.filter(row => !after.get(row.id))).toEqual([])
      for (const row of others) {
        const now = after.get(row.id)
        if (after.get(row.parent_id!) || row.parent_id === PARENT) {
          expect(now).toEqual(row)
          continue
        }
        const written = (block?: Row) => block && [block.content, block.updated_by, block.user_updated_at]
        expect(written(now)).toEqual(written(row))
        const together = before.childrenOf(row.parent_id!).filter(sibling => !owned.has(sibling.id)).map(sibling => sibling.id)
        expect(after.childrenOf(now!.parent_id!).map(sibling => sibling.id).filter(id => together.includes(id)))
          .toEqual(together)
        if (together.length > 1) reached.rescuedTogether++
      }

      // 2
      if (final) {
        expect(after.owned(key).map(row => row.id)).toEqual(ids)
        expect(await send(key, markdown, final, shape)).toEqual({ids, rootIds})
        expect((await readTree()).rows).toEqual(after.rows)
      }

      if (ids.some(id => before.get(id) && before.get(id)!.parent_id !== after.get(id)!.parent_id)) reached.renested++
      const siblings = after.childrenOf(PARENT)
      if (siblings.slice(siblings.findIndex(row => sent.has(row.id)), siblings.findLastIndex(row => sent.has(row.id)))
        .some(row => !sent.has(row.id))) reached.wedged++
    }

    /** Where a person drops a block: right after a sibling, or first. */
    const slot = (tree: Tree, parentId: string, at: number, moving?: string) => {
      const siblings = tree.childrenOf(parentId).filter(row => row.id !== moving)
      const i = at % (siblings.length + 1)
      return i === 0 ? {kind: 'first' as const} : {kind: 'after' as const, siblingId: siblings[i - 1]!.id}
    }

    try {
      await context.createBlock({data: {id: PARENT, workspaceId: WS}, content: 'mention'})
      for (const op of ops) {
        if (op.kind === 'send') {
          await checkedSend(KEYS[op.key], op.outline, op.final, 'outline')
          continue
        }
        if (op.kind === 'note') {
          await checkedSend(KEYS[op.key], [{text: 'run failed', depth: 0}], true, 'block')
          continue
        }
        const tree = await readTree()
        const places = [PARENT, ...tree.blocks.map(row => row.id)]
        if (op.kind === 'add') {
          const parentId = places[op.under % places.length]!
          const position = slot(tree, parentId, op.at)
          for (let i = op.two ? 2 : 1; i > 0; i--) {
            await repo.mutate.createChild({parentId, content: `note ${++notes}`, position})
          }
          continue
        }
        if (tree.blocks.length === 0) continue
        const id = tree.blocks[op.block % tree.blocks.length]!.id
        if (op.kind === 'delete') {
          await repo.mutate.delete({id})
          continue
        }
        const parentId = places[op.under % places.length]!
        if (tree.isBelow(parentId, id)) continue
        await repo.mutate.move({id, parentId, position: slot(tree, parentId, op.at, id)})
      }
    } finally {
      await releaseTestRepos([repo])
    }
  }

  it('builds the outline it was sent and leaves everything else alone', async () => {
    await fc.assert(
      fc.asyncProperty(caseArb, fc.integer({min: 1, max: 2 ** 31 - 2}), (input, seed) =>
        guard.run(seed, () => runCase(input))),
      fuzzParams(40),
    )
    if (isSmokeTier()) expect(Object.entries(reached).filter(([, times]) => times === 0)).toEqual([])
  }, fuzzTestTimeout())
})

// @vitest-environment node
/**
 * Fuzz suite for undo and redo of property edits in a child-backed workspace,
 * beside a writer whose edits are not on the person's undo stack.
 *
 * Every member a list gains is a name no other add used, so which members the
 * list holds follows from the suite's own bookkeeping ({@link Model}): a member
 * is in the list while the edit that added it is applied and no applied edit
 * removed it. A replay flips only the person's edits. The other writer's text
 * and their members must therefore outlast any number of presses.
 *
 * After every step:
 *  - the list holds exactly the model's members, and the block the other
 *    writer's text;
 *  - each cell says what its live rows say, by a reader of this file's own, and
 *    no live row sits under a deleted one;
 *  - a press acts iff something is left to undo or redo, and is refused only in
 *    the one known shape (below), which leaves everything as it was.
 *
 * A scalar has one slot, so an undo of the person's value puts back what it
 * replaced, over a later one: for `status` only the cell and its rows are held
 * together, plus the person's writes being the only ones a press changes.
 *
 * KNOWN ISSUE (fuzz): a press that puts a member's row back in its place finds
 * the field row it sat under deleted, and is refused with ParentDeletedError, as
 * for any block whose parent somebody else deleted. The other writer removed the
 * property since, or set it anew while it was unset, and folding the two field
 * rows into one deleted the person's. Never without a write of theirs to the
 * property since the edit.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { fuzzParams, fuzzTestTimeout, isSmokeTier, statefulFuzzGuard } from '@/test/fuzz'
import { ChangeScope, ParentDeletedError, seedProperty, type Tx } from '@/data/api'
import { propertyDefinitionBlockId } from '@/data/definitionSeeds'
import { definitionSeedsFacet } from '@/data/facets.js'
import type { Repo } from '@/data/repo'
import { createTestDb, resetTestDb, type TestDb } from './createTestDb'
import { createTestRepo } from './createTestRepo'
import { releaseTestRepos } from './testRepoScope'

const WS = 'ws-1'
const BLOCK = 'b'
const SCOPE = ChangeScope.BlockDefault
const tags = seedProperty({
  seedKey: 'test:undo-rows-fuzz/property/tags', revision: 1, name: 'tags', preset: 'string-list',
  defaultValue: [], changeScope: SCOPE,
})
const status = seedProperty({
  seedKey: 'test:undo-rows-fuzz/property/status', revision: 1, name: 'status', preset: 'string',
  defaultValue: '', changeScope: SCOPE,
})

/** A field row's text → its property. */
const FIELD_NAMES = new Map([tags, status].map(seed =>
  [`::((${propertyDefinitionBlockId(WS, seed.seedKey)}))`, seed.name]))

// ──── steps ────

type Writer = 'me' | 'other'
type Step =
  | {op: 'add'; by: Writer}
  | {op: 'drop'; by: Writer; at: number}
  /** Replace the list: keep the members the mask picks, add one. */
  | {op: 'set'; by: Writer; keep: number}
  | {op: 'unset'; by: Writer}
  | {op: 'status'; by: Writer; value: string | null}
  | {op: 'text'}
  | {op: 'undo'}
  | {op: 'redo'}

const by = fc.constantFrom<Writer>('me', 'other')
const stepArb: fc.Arbitrary<Step> = fc.oneof(
  {weight: 4, arbitrary: fc.record({op: fc.constant('add' as const), by})},
  {weight: 2, arbitrary: fc.record({op: fc.constant('drop' as const), by, at: fc.nat(3)})},
  {weight: 1, arbitrary: fc.record({op: fc.constant('set' as const), by, keep: fc.nat(7)})},
  {weight: 1, arbitrary: fc.record({op: fc.constant('unset' as const), by})},
  {weight: 2, arbitrary: fc.record({op: fc.constant('status' as const), by, value: fc.constantFrom('a', 'b', 'c', null)})},
  {weight: 1, arbitrary: fc.record({op: fc.constant('text' as const)})},
  {weight: 6, arbitrary: fc.constantFrom<Step>({op: 'undo'}, {op: 'redo'})},
)

// ──── model ────

/** One edit: what it did to the list, and whether the other writer has written
 *  the list since. */
interface Edit {added: string[]; removed: string[]; status: boolean; overtaken?: boolean}

class Model {
  readonly members = new Set<string>()
  readonly done: Edit[] = []
  readonly undone: Edit[] = []
  text = 'text'

  write(writer: Writer, edit: Edit): void {
    this.apply(edit.added, edit.removed)
    if (writer === 'other') {
      if (!edit.status) for (const mine of [...this.done, ...this.undone]) mine.overtaken = true
      return
    }
    this.done.push(edit)
    this.undone.length = 0
  }

  apply(added: readonly string[], removed: readonly string[]): void {
    for (const member of removed) this.members.delete(member)
    for (const member of added) this.members.add(member)
  }
}

// ──── harness ────

const guard = statefulFuzzGuard()
const reached = {theirsKept: 0, emptiedByMe: 0, refused: 0}
let h: TestDb
beforeAll(async () => { h = await createTestDb() })
afterAll(async () => { await h.cleanup() })

const openRepo = async (): Promise<Repo> => {
  await resetTestDb(h.db)
  await h.db.execute(
    `INSERT INTO workspaces
       (id, name, owner_user_id, create_time, update_time, encryption_mode, wk_canary, properties_migration)
     VALUES (?, 'test', 'user-1', 1, 1, 'none', NULL, 'children')`, [WS])
  const {repo} = createTestRepo({
    db: h.db, extensions: [tags, status].map(seed => definitionSeedsFacet.of(seed, {source: 'test'})),
  })
  repo.setActiveWorkspaceId(WS)
  await repo.tx(tx => tx.create({id: BLOCK, workspaceId: WS, parentId: null, orderKey: 'a0', content: 'text'}),
    {scope: SCOPE, skipUndo: true})
  return repo
}

interface Stored {text: string; cells: Record<string, unknown>; fields: Map<string, string[]>; stranded: number}

/** The block as stored: its cells, and the live values under its live field
 *  rows by property. An undo can bring a field row back beside one the other
 *  writer made meanwhile; the property is then the rows of both, until the next
 *  write of it folds them. */
const readStored = async (): Promise<Stored> => {
  const block = await h.db.get<{content: string; properties_json: string}>(
    'SELECT content, properties_json FROM blocks WHERE id = ?', [BLOCK])
  const fieldRows = await h.db.getAll<{id: string; content: string}>(
    'SELECT id, content FROM blocks WHERE parent_id = ? AND deleted = 0 ORDER BY order_key, id', [BLOCK])
  const fields = new Map<string, string[]>()
  for (const {id, content} of fieldRows) {
    const name = FIELD_NAMES.get(content)!
    fields.set(name, [...fields.get(name) ?? [], ...(await h.db.getAll<{content: string}>(
      'SELECT content FROM blocks WHERE parent_id = ? AND deleted = 0 ORDER BY order_key, id', [id])).map(row => row.content)])
  }
  const stranded = await h.db.getAll(
    'SELECT b.id FROM blocks b JOIN blocks p ON p.id = b.parent_id WHERE b.deleted = 0 AND p.deleted = 1')
  return {text: block.content, cells: JSON.parse(block.properties_json) as Record<string, unknown>, fields, stranded: stranded.length}
}

const isDeletedFieldRow = async (id: string): Promise<boolean> => (await h.db.getAll<{content: string}>(
  'SELECT content FROM blocks WHERE id = ? AND deleted = 1', [id])).some(({content}) => FIELD_NAMES.has(content))

const checkState = async (model: Model, label: string): Promise<Stored> => {
  const stored = await readStored()
  expect(stored.text, `${label}: the other writer's text`).toBe(model.text)
  expect(stored.stranded, `${label}: live rows under a deleted one`).toBe(0)
  const {tags: list, status: scalar, ...rest} = stored.cells
  expect(rest, label).toEqual({})
  expect([...(list as string[] | undefined) ?? []].sort(), `${label}: members`).toEqual([...model.members].sort())
  // An unset list and an empty one read the same: a field row of the other
  // writer's that they emptied can stand beside a cell the undo unset.
  expect(stored.fields.get('tags') ?? [], `${label}: tags, rows against the cell`).toEqual(list ?? [])
  const [slot] = stored.fields.get('status') ?? []
  expect(slot, `${label}: status, rows against the cell`).toEqual(scalar)
  return stored
}

/** Returns whether the case can go on. */
const press = async (repo: Repo, model: Model, op: 'undo' | 'redo', label: string): Promise<boolean> => {
  const [from, onto] = op === 'undo' ? [model.done, model.undone] : [model.undone, model.done]
  const edit = from.at(-1)
  const before = await readStored()
  try {
    expect(await repo[op](), `${label}: acts iff an edit is left`).toBe(edit !== undefined)
  } catch (err) {
    // KNOWN ISSUE (fuzz): see the header.
    if (!(err instanceof ParentDeletedError) || !edit?.overtaken || !await isDeletedFieldRow(err.parentId)) throw err
    reached.refused++
    expect(await readStored(), `${label}: a refused press changes nothing`).toEqual(before)
    return false
  }
  if (edit === undefined) return true
  if (op === 'undo') model.apply(edit.removed, edit.added)
  else model.apply(edit.added, edit.removed)
  onto.push(from.pop()!)
  const after = await checkState(model, label)
  if (!edit.status) expect(after.cells.status, `${label}: a status the edit did not write`).toEqual(before.cells.status)
  if (model.members.size > 0) reached.theirsKept += Number([...model.members].some(member => member.startsWith('other')))
  else if (before.fields.has('tags') && !after.fields.has('tags')) reached.emptiedByMe++
  return true
}

const runCase = async (steps: readonly Step[]): Promise<void> => {
  const repo = await openRepo()
  try {
    const model = new Model()
    let added = 0
    for (const [n, step] of steps.entries()) {
      const label = `step ${n} ${JSON.stringify(step)}`
      if (step.op === 'undo' || step.op === 'redo') {
        if (!await press(repo, model, step.op, label)) return
        continue
      }
      if (step.op === 'text') {
        model.text = `text ${n}`
        await repo.tx(tx => tx.update(BLOCK, {content: model.text}), {scope: SCOPE, skipUndo: true})
        await checkState(model, label)
        continue
      }
      const options = {scope: SCOPE, skipUndo: step.by === 'other'}
      const {cells} = await readStored()
      if (step.op === 'status') {
        if ((step.value ?? undefined) === cells.status) continue
        await repo.tx(tx => step.value === null
          ? tx.unsetProperty(BLOCK, status) : tx.setProperty(BLOCK, status, step.value), options)
        model.write(step.by, {added: [], removed: [], status: true})
        await checkState(model, label)
        continue
      }
      const held = cells.tags as string[] | undefined
      const fresh = `${step.by}${++added}`
      let next: string[] | null
      if (step.op === 'unset') {
        if (held === undefined) continue
        next = null
      } else if (step.op === 'drop') {
        if (!held?.length) continue
        next = held.filter((_, i) => i !== step.at % held.length)
      } else if (step.op === 'set') {
        next = [fresh, ...(held ?? []).filter((_, i) => (step.keep >> (i % 3)) & 1)]
      } else {
        next = [...held ?? [], fresh]
      }
      await repo.tx(async (tx: Tx) => {
        if (next === null) await tx.unsetProperty(BLOCK, tags)
        else await tx.setProperty(BLOCK, tags, next)
      }, options)
      model.write(step.by, {
        added: next?.includes(fresh) ? [fresh] : [],
        removed: (held ?? []).filter(member => !next?.includes(member)),
        status: false,
      })
      await checkState(model, label)
    }
  } finally {
    await releaseTestRepos([repo])
  }
}

describe('undo of property edits beside another writer (fuzz)', () => {
  it('moves only the person\'s edits, and keeps cells and rows together', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(stepArb, {minLength: 2, maxLength: 12}), steps => guard.run(7, () => runCase(steps))),
      fuzzParams(40),
    )
    if (!isSmokeTier()) return
    expect(reached.theirsKept, 'a press with another writer\'s member in the list').toBeGreaterThan(5)
    expect(reached.emptiedByMe, 'a press that removed the property').toBeGreaterThan(0)
  }, fuzzTestTimeout())
})

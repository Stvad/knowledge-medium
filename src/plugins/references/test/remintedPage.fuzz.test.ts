// @vitest-environment node
/**
 * Fuzz suite for pages a link creates, taken away with their last link and
 * brought back at the same id, in a workspace that stores properties as blocks.
 *
 * Undo entries name the page's own rows, its property rows included, while the
 * page itself comes and goes outside the history: the references pipeline
 * creates it, and removes it once nothing links to it. So a page brought back
 * under new property rows carries both sets as soon as an entry touches the old
 * ones.
 *
 * Gestures (write a line, retitle a page, give a line a page's name, delete)
 * run first, then a walk of undo and redo presses. Oracles, after each press:
 *  - every line and page the history had at that depth reads as it did when the
 *    gestures reached it. The expected state is what the database showed then,
 *    never what a replay computes;
 *  - the names in each page's cell are exactly its live name rows, read by SQL;
 *  - the press was not refused.
 *
 * Out of scope: merges, whose redo over a page brought back twice can be
 * refused (several deleted field rows for one property are ambiguous, so
 * the restore writes new ones), and day names, whose notes are never removed.
 */
import { afterAll, beforeAll, expect, it } from 'vitest'
import fc from 'fast-check'
import { fuzzParams, fuzzTestTimeout, isSmokeTier, statefulFuzzGuard } from '@/test/fuzz'
import { ChangeScope } from '@/data/api'
import { aliasesProp } from '@/data/properties'
import { propertyDefinitionBlockId } from '@/data/definitionSeeds'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { assertLegalKernelRejection, pick } from '@/data/test/fuzzKernelHarness'
import { releaseTestRepos } from '@/data/test/testRepoScope'
import { aliasDataExtension } from '@/plugins/alias/dataExtension'
import { referencesDataExtension } from '../dataExtension.ts'

const WS = 'ws-1'
const NAMES = ['Foo', 'Bar'] as const
const LINES = [1, 2, 3].map(n => `00000000-0000-4000-8000-00000000000${n}`)

type Gesture =
  /** Replace a line's text with links to `names`. */
  | {do: 'write'; line: number; names: number[]}
  /** Retitle one of the pages now live. */
  | {do: 'retitle'; page: number; name: number}
  /** Make a line the page called `name`. */
  | {do: 'claim'; line: number; name: number}
  | {do: 'delete'; row: number}

const nameArb = fc.nat(NAMES.length - 1)
const lineArb = fc.nat(LINES.length - 1)
const gestureArb: fc.Arbitrary<Gesture> = fc.oneof(
  {weight: 4, arbitrary: fc.record({do: fc.constant('write' as const), line: lineArb, names: fc.array(nameArb, {maxLength: 2})})},
  {weight: 4, arbitrary: fc.record({do: fc.constant('retitle' as const), page: fc.nat(3), name: nameArb})},
  {weight: 2, arbitrary: fc.record({do: fc.constant('claim' as const), line: lineArb, name: nameArb})},
  {weight: 2, arbitrary: fc.record({do: fc.constant('delete' as const), row: fc.nat(7)})},
)
const caseArb = fc.record({
  /** After a first line that links a page. */
  gestures: fc.array(gestureArb, {minLength: 1, maxLength: 5}),
  /** Runs of presses, undo and redo by turns, each cut short at the end of the history. */
  walk: fc.array(fc.integer({min: 3, max: 7}), {minLength: 2, maxLength: 4}),
  prngSeed: fc.integer({min: 1, max: 2 ** 31 - 2}),
})

let shared: TestDb
beforeAll(async () => { shared = await createTestDb() })
afterAll(async () => { await shared.cleanup() })
const guard = statefulFuzzGuard()

const open = async () => {
  const {db} = shared
  await resetTestDb(db)
  await db.execute(
    `INSERT INTO workspaces (id, name, owner_user_id, create_time, update_time, encryption_mode, wk_canary, properties_migration)
     VALUES (?, 'test', 'user-1', 1, 1, 'none', NULL, 'children')`, [WS])
  let minted = LINES.length
  const {repo} = createTestRepo({
    db, user: {id: 'user-1'},
    newId: () => `00000000-0000-4000-8000-${String(++minted).padStart(12, '0')}`,
    extensions: [referencesDataExtension, aliasDataExtension],
  })
  repo.setActiveWorkspaceId(WS)
  const settle = async () => { await repo.awaitReprojections(); await repo.awaitProcessors() }
  /** Live lines and pages: text and names, without the property rows under them. */
  const shown = async () => new Map((await db.getAll<{id: string; content: string; names: string | null}>(
    `SELECT id, content, json_extract(properties_json, '$.alias') AS names FROM blocks
     WHERE deleted = 0 AND parent_id IS NULL ORDER BY id`,
  )).map(row => [row.id, {content: row.content, names: JSON.parse(row.names ?? '[]') as string[]}]))
  const nameRows = async (id: string) => (await db.getAll<{content: string}>(
    `SELECT value.content FROM blocks field JOIN blocks value ON value.parent_id = field.id
     WHERE field.parent_id = ? AND field.reference_target_id = ? AND field.is_field_form = 1
       AND field.deleted = 0 AND value.deleted = 0`,
    [id, propertyDefinitionBlockId(WS, aliasesProp.seedKey)],
  )).map(row => row.content)
  return {repo, settle, shown, nameRows}
}
type Env = Awaited<ReturnType<typeof open>>
type Shown = Awaited<ReturnType<Env['shown']>>

const perform = async ({repo, shown}: Env, gesture: Gesture): Promise<void> => {
  switch (gesture.do) {
    case 'write':
      await repo.mutate.setContent({
        id: LINES[gesture.line]!, content: ['on', ...gesture.names.map(n => `[[${NAMES[n]}]]`)].join(' '),
      })
      return
    case 'retitle': {
      const pages = [...await shown()].filter(([, row]) => row.names.length > 0).map(([id]) => id)
      if (pages.length > 0) await repo.mutate.setContent({id: pick(gesture.page, pages), content: NAMES[gesture.name]})
      return
    }
    case 'claim':
      await repo.mutate.setProperty({id: LINES[gesture.line]!, schema: aliasesProp, value: [NAMES[gesture.name]]})
      return
    case 'delete': {
      const rows = [...(await shown()).keys()]
      if (rows.length > 0) await repo.mutate.delete({id: pick(gesture.row, rows)})
      return
    }
  }
}

/** Pages brought back by a redo, over the whole property run. */
let broughtBack = 0

const runCase = async (gestures: readonly Gesture[], walk: readonly number[]): Promise<void> => {
  const env = await open()
  const {repo, settle, shown, nameRows} = env
  try {
    await repo.tx(tx => tx.createMany(LINES.map((id, i) => (
      {id, workspaceId: WS, parentId: null, orderKey: `a${i}`, content: 'on'}
    ))), {scope: ChangeScope.BlockDefault})
    await settle()
    repo.undoManager.clear()
    const depth = () => repo.undoManager.depths(ChangeScope.BlockDefault).undo

    const states: Shown[] = [await shown()]
    for (const gesture of gestures) {
      try {
        await perform(env, gesture)
      } catch (e) {
        assertLegalKernelRejection(e, JSON.stringify(gesture))
      }
      await settle()
      states[depth()] = await shown()
    }

    const pressed: string[] = []
    for (const [turn, presses] of walk.entries()) {
      const act = turn % 2 === 0 ? 'undo' : 'redo'
      for (let i = 0; i < presses; i++) {
        if (repo.undoManager.depths(ChangeScope.BlockDefault)[act] === 0) break
        const before = await shown()
        pressed.push(act)
        const at = `after ${pressed.join(', ')}`
        await repo[act]().catch((e: unknown) => { throw new Error(`refused ${at}: ${String(e)}`, {cause: e}) })
        await settle()

        const now = await shown()
        const want = states[depth()]!
        expect(new Map([...now].filter(([id]) => want.has(id))), at).toEqual(want)
        for (const [id, {names}] of now) {
          expect((await nameRows(id)).sort(), `name rows of ${id} ${at}`).toEqual([...names].sort())
          if (act === 'redo' && !before.has(id) && !LINES.includes(id)) broughtBack++
        }
        for (const id of LINES) if (!want.has(id)) expect(now.has(id), `${id} ${at}`).toBe(false)
      }
    }
  } finally {
    await settle().catch(() => {})
    await releaseTestRepos([repo])
  }
}

it('undo and redo show each page under the names it had', async () => {
  broughtBack = 0
  await fc.assert(
    fc.asyncProperty(caseArb, ({gestures, walk, prngSeed}) => guard.run(prngSeed, () => (
      runCase([{do: 'write', line: 0, names: [0]}, ...gestures], walk)
    ))),
    fuzzParams(10),
  )
  if (isSmokeTier()) expect(broughtBack, 'redo brought pages back').toBeGreaterThan(0)
}, fuzzTestTimeout())

it('a renamed page keeps one name through undo and redo past its creation', () => guard.run(1, () => runCase(
  [{do: 'write', line: 0, names: [0]}, {do: 'retitle', page: 0, name: 1}], [2, 2],
)))

it('a page renamed and named back comes back with the name row it had last', () => guard.run(1, () => runCase([
  {do: 'write', line: 0, names: [0]},
  {do: 'retitle', page: 0, name: 1},
  {do: 'retitle', page: 0, name: 0},
  {do: 'write', line: 0, names: []},
], [2, 1])))

it('a deleted page comes back over the empty one its name brought about', () => guard.run(1, () => runCase([
  {do: 'claim', line: 0, name: 0},
  {do: 'delete', row: 0},
  {do: 'write', line: 1, names: [0]},
  // The page that link brought about: its id sorts after the two lines left.
  {do: 'delete', row: 2},
  {do: 'claim', line: 1, name: 0},
], [5, 5])))

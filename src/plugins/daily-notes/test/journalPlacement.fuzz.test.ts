// @vitest-environment node
/**
 * Fuzz suite for placing blocks among the daily notes in the Journal.
 *
 * A daily note's order key is written from its date, so that a day added at any
 * time lands newest first, while every other key comes from the fractional
 * index. Each gesture that puts a block beside a note computes a key between
 * the two kinds.
 *
 * The model is the list of ids the Journal should show, kept by the gestures
 * themselves; the order shown is read by SQL. Oracles, after each gesture:
 *  - a block goes exactly where the gesture puts it, and nothing else moves;
 *  - a day added later moves nothing, and days stay newest first, compared by
 *    their ISO dates;
 *  - no note's stored order key ever changes.
 */
import { afterAll, beforeAll, expect, it } from 'vitest'
import fc from 'fast-check'
import { fuzzParams, fuzzTestTimeout, isSmokeTier, statefulFuzzGuard } from '@/test/fuzz'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { pick } from '@/data/test/fuzzKernelHarness'
import { releaseTestRepos } from '@/data/test/testRepoScope'
import type { Repo } from '@/data/repo'
import { dailyNotesDataExtension } from '@/plugins/daily-notes/dataExtension'
import { getOrCreateDailyNote, journalBlockId } from '@/plugins/daily-notes/dailyNotes'

const WS = 'ws-1'

/** `at` picks a row of the Journal, a day or a placed block. */
type Gesture =
  | {do: 'open'; day: string}
  | {do: 'first' | 'last'}
  | {do: 'above' | 'below' | 'outdent'; at: number}
  | {do: 'move'; block: number; side: 'before' | 'after'; at: number}

/** Neighbouring days, and days either side of a month's and a year's end. */
const dayArb = fc.constantFrom(
  '2025-12-30', '2025-12-31', '2026-01-01', '2026-01-02', '2026-02-28', '2026-03-01',
  '2026-05-09', '2026-05-10', '2026-05-11', '2026-05-20',
)
const at = fc.nat(31)
const gestureArb: fc.Arbitrary<Gesture> = fc.oneof(
  {weight: 3, arbitrary: fc.record({do: fc.constant('open' as const), day: dayArb})},
  {weight: 2, arbitrary: fc.record({do: fc.constantFrom('first' as const, 'last' as const)})},
  {weight: 4, arbitrary: fc.record({do: fc.constantFrom('above' as const, 'below' as const, 'outdent' as const), at})},
  {weight: 2, arbitrary: fc.record({
    do: fc.constant('move' as const), block: at, side: fc.constantFrom('before' as const, 'after' as const), at,
  })},
)

let shared: TestDb
beforeAll(async () => { shared = await createTestDb() })
afterAll(async () => { await shared.cleanup() })
const guard = statefulFuzzGuard()

/** How many blocks went directly between two days, over the property run. */
let betweenDays = 0

const runCase = async (days: readonly string[], gestures: readonly Gesture[]): Promise<void> => {
  await resetTestDb(shared.db)
  const {repo} = createTestRepo({db: shared.db, user: {id: 'user-1'}, extensions: [dailyNotesDataExtension]})
  try {
    await place(repo, days, gestures)
  } finally {
    // A deep run opens thousands, more than one test's teardown can release.
    await releaseTestRepos([repo])
  }
}

const place = async (repo: Repo, days: readonly string[], gestures: readonly Gesture[]): Promise<void> => {
  repo.setActiveWorkspaceId(WS)
  const journal = journalBlockId(WS)
  const rows = () => shared.db.getAll<{id: string; order_key: string}>(
    'SELECT id, order_key FROM blocks WHERE parent_id = ? AND deleted = 0 AND is_field_form IS NOT 1 ORDER BY order_key, id', [journal])

  const dayOf = new Map<string, string>()
  const noteKeys = new Map<string, string>()
  let model: string[] = []
  const open = async (day: string) => {
    const {id} = await getOrCreateDailyNote(repo, WS, day)
    const now = await rows()
    if (!dayOf.has(id)) {
      dayOf.set(id, day)
      noteKeys.set(id, now.find(row => row.id === id)!.order_key)
      expect(now.map(row => row.id).filter(other => other !== id), `opening ${day} moves nothing`).toEqual(model)
      model = now.map(row => row.id)
    }
  }
  const insert = (id: string, index: number) => { model = model.toSpliced(index, 0, id) }

  for (const day of days) await open(day)
  for (const gesture of gestures) {
    switch (gesture.do) {
      case 'open': await open(gesture.day); break
      case 'first':
      case 'last': {
        const id = await repo.mutate.createChild({parentId: journal, position: {kind: gesture.do}, content: 'n'})
        insert(id, gesture.do === 'first' ? 0 : model.length)
        break
      }
      case 'above':
      case 'below': {
        const beside = pick(gesture.at, model)
        const id = gesture.do === 'above'
          ? await repo.mutate.createSiblingAbove({siblingId: beside})
          : await repo.mutate.createSiblingBelow({siblingId: beside})
        insert(id, model.indexOf(beside) + (gesture.do === 'above' ? 0 : 1))
        break
      }
      case 'outdent': {
        const parent = pick(gesture.at, model)
        const id = await repo.mutate.createChild({parentId: parent, content: 'x'})
        await repo.mutate.outdent({id})
        insert(id, model.indexOf(parent) + 1)
        break
      }
      case 'move': {
        const placed = model.filter(id => !dayOf.has(id))
        if (placed.length === 0) continue
        const id = pick(gesture.block, placed)
        const others = model.filter(other => other !== id)
        const beside = pick(gesture.at, others)
        await repo.mutate.move({id, parentId: journal, position: {kind: gesture.side, siblingId: beside}})
        model = others
        insert(id, others.indexOf(beside) + (gesture.side === 'before' ? 0 : 1))
        break
      }
    }
    const now = await rows()
    const label = JSON.stringify(gesture)
    expect(now.map(row => row.id), label).toEqual(model)
    for (const row of now) if (noteKeys.has(row.id)) expect(row.order_key, label).toBe(noteKeys.get(row.id))
    const shownDays = model.flatMap(id => dayOf.get(id) ?? [])
    expect(shownDays, label).toEqual(shownDays.toSorted().toReversed())
  }
  betweenDays += model.filter((id, i) => !dayOf.has(id) && dayOf.has(model[i - 1] ?? '') && dayOf.has(model[i + 1] ?? '')).length
}

it('a block placed beside a daily note lands there, and the days keep their order', async () => {
  betweenDays = 0
  await fc.assert(
    fc.asyncProperty(
      fc.uniqueArray(dayArb, {minLength: 1, maxLength: 4}),
      fc.array(gestureArb, {minLength: 1, maxLength: 12}),
      fc.integer({min: 1, max: 2 ** 31 - 2}),
      (days, gestures, prngSeed) => guard.run(prngSeed, () => runCase(days, gestures)),
    ),
    fuzzParams(10),
  )
  if (isSmokeTier()) expect(betweenDays).toBeGreaterThan(0)
}, fuzzTestTimeout())

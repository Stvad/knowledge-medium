// @vitest-environment node
/**
 * Fuzz suite for the sibling order of `orderKey.ts`: `siblingPrecedes` and
 * `unlistedIndexAmong` against the order SQLite itself returns children in.
 *
 * The outline draws what `CHILDREN_IDS_SQL` returns, while the selection and
 * the index of a row that list leaves out are computed in JS. When the two
 * orders differ, a multi-select applies out of document order and an indent or
 * move lands beside the wrong sibling. So the oracle is the production query
 * over the production table, never a second comparator.
 *
 * Rows carry keys and ids of the shapes the app mints: keys from the real
 * generator, inserted at random gaps (inserting at the head reaches the
 * upper-case prefixes, where a case-insensitive order would differ), some
 * repeated as concurrent inserts can leave them; ids are lower-case UUIDs that
 * share long prefixes.
 *
 * A second subject is `keysBetween` in a list that also holds keys written from
 * dates, as the Journal does: the list each run was spliced into is the model,
 * and the same query must return it unchanged.
 */
import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { fuzzParams, fuzzTestTimeout, withPinnedRandom, isSmokeTier } from '@/test/fuzz'
import { CREATE_BLOCKS_TABLE_SQL } from '@/data/blockSchema'
import { CHILDREN_IDS_SQL } from '@/data/internals/treeQueries'
import { keyBetween, keysBetween, siblingPrecedes, unlistedIndexAmong } from './orderKey'

interface Sibling { id: string; orderKey: string }

// ──── generators ────

type KeyStep = {kind: 'mint'; gap: number} | {kind: 'repeat'; of: number}

const idArb = fc.record({
  head: fc.constantFrom('00000000', '0000000a', 'a0000000', 'ffffffff'),
  tail: fc.integer({min: 0, max: 0xfff}),
}).map(({head, tail}) => `${head}-0000-4000-8000-${tail.toString(16).padStart(12, '0')}`)

const MAX_SIBLINGS = 9

const siblingsArb = fc.record({
  ids: fc.uniqueArray(idArb, {minLength: 2, maxLength: MAX_SIBLINGS}),
  steps: fc.array(fc.oneof(
    {weight: 3, arbitrary: fc.record({kind: fc.constant('mint' as const), gap: fc.nat({max: 12})})},
    {weight: 1, arbitrary: fc.constant({kind: 'mint' as const, gap: 0})},
    {weight: 2, arbitrary: fc.record({kind: fc.constant('repeat' as const), of: fc.nat({max: 12})})},
  ), {minLength: MAX_SIBLINGS, maxLength: MAX_SIBLINGS}),
  prngSeed: fc.integer({min: 1, max: 2147483646}),
})

type SiblingsSpec = {ids: string[]; steps: KeyStep[]; prngSeed: number}

const siblingsOf = ({ids, steps, prngSeed}: SiblingsSpec): Promise<Sibling[]> =>
  withPinnedRandom(prngSeed, async () => {
    // The distinct keys minted so far, ascending because each goes in its gap.
    const ascending: string[] = []
    return ids.map((id, i) => {
      const step = steps[i]
      if (step.kind === 'repeat' && ascending.length > 0) {
        return {id, orderKey: ascending[step.of % ascending.length]}
      }
      const gap = step.kind === 'mint' ? step.gap % (ascending.length + 1) : 0
      const orderKey = keyBetween(ascending[gap - 1] ?? null, ascending[gap] ?? null)
      ascending.splice(gap, 0, orderKey)
      return {id, orderKey}
    })
  })

// ──── the database's order ────

let db: DatabaseSync
beforeAll(() => {
  db = new DatabaseSync(':memory:')
  db.exec(CREATE_BLOCKS_TABLE_SQL)
})
afterAll(() => { db.close() })

const PARENT = 'parent'

/** The siblings as the children query returns them. */
const inDatabaseOrder = (rows: readonly Sibling[]): Sibling[] => {
  db.exec('BEGIN')
  try {
    const insert = db.prepare(`
      INSERT INTO blocks (id, workspace_id, parent_id, order_key, content, properties_json, references_json,
        created_at, updated_at, user_updated_at, created_by, updated_by, deleted)
      VALUES (?, 'ws', ?, ?, '', '{}', '[]', 0, 0, 0, 'u', 'u', 0)`)
    for (const row of rows) insert.run(row.id, PARENT, row.orderKey)
    const byId = new Map(rows.map(row => [row.id, row]))
    return db.prepare(CHILDREN_IDS_SQL).all(JSON.stringify([PARENT])).map(({id}) => byId.get(id as string)!)
  } finally {
    db.exec('ROLLBACK')
  }
}

// ──── properties ────

describe('sibling order (fuzz)', () => {
  it('siblingPrecedes orders every pair as the children query does', async () => {
    const seen = {tied: 0, upperCase: 0}
    await fc.assert(fc.asyncProperty(siblingsArb, async spec => {
      const rows = await siblingsOf(spec)
      const ordered = inDatabaseOrder(rows)
      expect(ordered).toHaveLength(rows.length)
      if (new Set(rows.map(row => row.orderKey)).size < rows.length) seen.tied++
      if (rows.some(row => /^[A-Z]/.test(row.orderKey))) seen.upperCase++
      for (const [i, a] of ordered.entries()) {
        for (const [j, b] of ordered.entries()) {
          if (siblingPrecedes(a, b) !== i < j) expect.fail(`rows ${i} and ${j} of ${JSON.stringify(ordered)}`)
        }
      }
    }), fuzzParams(300))
    if (!isSmokeTier()) return
    expect(seen.tied).toBeGreaterThan(0)
    expect(seen.upperCase).toBeGreaterThan(0)
  }, fuzzTestTimeout())

  it('unlistedIndexAmong puts a left-out row where the children query has it', async () => {
    await fc.assert(fc.asyncProperty(
      siblingsArb,
      fc.nat({max: MAX_SIBLINGS - 1}),
      fc.array(
        fc.constantFrom<'known' | null | undefined>('known', 'known', null, undefined),
        {minLength: MAX_SIBLINGS, maxLength: MAX_SIBLINGS},
      ),
      async (spec, leftOut, holes) => {
        const ordered = inDatabaseOrder(await siblingsOf(spec))
        const rank = leftOut % ordered.length
        const row = ordered[rank]
        const siblings = ordered
          .filter(sibling => sibling !== row)
          .map((sibling, i) => {
            const hole = holes[i]
            return hole === 'known' ? sibling : hole
          })

        const index = unlistedIndexAmong(siblings, row)

        // Without `row`, the entries at `rank` and beyond are the ones the
        // query returns after it.
        const knownAt = siblings.flatMap((sibling, i) => sibling ? [i] : [])
        expect(knownAt.filter(i => i < index)).toEqual(knownAt.filter(i => i < rank))
        // An unknown sibling is passed over: the index names a known one.
        if (index !== siblings.length) expect(siblings[index]).toBeTruthy()
      },
    ), fuzzParams(300))
  }, fuzzTestTimeout())

  it('a run placed in any gap fits it, with keys written from dates in the list', async () => {
    const seen = {underDate: 0, aboveDates: 0}
    await fc.assert(fc.asyncProperty(
      fc.array(fc.oneof(
        {weight: 1, arbitrary: fc.record({kind: fc.constant('date' as const), day: fc.nat({max: 9999})})},
        {weight: 3, arbitrary: fc.record({
          kind: fc.constant('run' as const), gap: fc.nat({max: 40}), n: fc.integer({min: 1, max: 4}),
        })},
      ), {minLength: 1, maxLength: 20}),
      fc.integer({min: 1, max: 2147483646}),
      (steps, prngSeed) => withPinnedRandom(prngSeed, async () => {
        // Ascending: a run goes in its gap, a date where its digits sort.
        let list: string[] = []
        for (const step of steps) {
          if (step.kind === 'date') {
            const digits = String(step.day).padStart(4, '0')
            const key = `79${digits.slice(0, 2)}-0${digits[2]}-1${digits[3]}`
            if (!list.includes(key)) list = [...list, key].toSorted()
            continue
          }
          const gap = step.gap % (list.length + 1)
          list = list.toSpliced(gap, 0, ...keysBetween(list[gap - 1] ?? null, list[gap] ?? null, step.n))
          if (list[gap]!.startsWith('79')) seen.underDate++
          if (list[gap]!.startsWith('-')) seen.aboveDates++
        }
        const rows = list.map((orderKey, i) => ({id: String(i).padStart(4, '0'), orderKey}))
        expect(new Set(list).size).toBe(list.length)
        expect(inDatabaseOrder(rows.toReversed())).toEqual(rows)
      }),
    ), fuzzParams(200))
    if (!isSmokeTier()) return
    expect(seen.underDate).toBeGreaterThan(0)
    expect(seen.aboveDates).toBeGreaterThan(0)
  }, fuzzTestTimeout())
})

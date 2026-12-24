// @vitest-environment node
/**
 * Fuzz: folding blocks that carry properties, in a workspace whose properties
 * are child rows (`src/data/blockMerge.ts`, `collapseDuplicateFieldRow`). A
 * merge has to combine two representations of every property at once — the
 * cells and the field rows — and to re-home whatever people nested under them.
 *
 * Each case gives a target and one to three sources scalar and list properties
 * by every route that leaves a different shape behind: `setProperty`, a raw bag
 * write, hand-built field rows, a cell with no rows (stored before the workspace
 * was backfilled, or arrived ahead of its rows), and — arriving by sync, so
 * the cell does not show them — a second field row or a further value row.
 * Notes hang under value rows and visible children under the blocks. Then the
 * sources are folded in, one `core.merge` each or all in one transaction.
 *
 * Expected values come from the values the generator handed out:
 *  - a scalar the target held stays the target's; one only a source held is the
 *    first holding source's;
 *  - a list ends as the union of what every block held. Multiplicity is not
 *    asserted: `mergeProperties` and the row fold both dedupe across blocks;
 *  - every value that had a row still has one, under the target's field row for
 *    that property — a conflicting scalar stays visible beside the winner;
 *  - every note and visible child is live and reachable from the target, the
 *    visible ones in target-then-sources order;
 *  - no live row under a tombstone, no field row duplicated by the merge, and
 *    each cell says what its rows say;
 *  - merging again changes no row; undo restores the exact pre-state (a row the
 *    merge created stays as a tombstone) and redo the post-state.
 *
 * An arrival the target's own cell does not show owes nothing to a merge whose
 * sources bring no row for that property: the row must survive, and whether the
 * cell catches up is not asserted.
 *
 * Out of scope: named references a device has not resolved yet (#1940), and
 * alias rewriting, which the references plugin owns.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { fuzzParams, fuzzTestTimeout, statefulFuzzGuard, isSmokeTier } from '@/test/fuzz'
import { ChangeScope, codecs, defineProperty, type AnyPropertySchema, type Tx } from '@/data/api'
import { foldBlocksInTx, type ContentStrategy } from '@/data/blockMerge'
import { projectedPropertyDefinitionsFacet } from '@/data/facets'
import { jsonValuesEqual, persistedJsonKey } from '@/data/internals/jsonCanonical'
import { kernelValuePresetCoresById } from '@/data/kernelValuePresetCores'
import { keysBetween } from '@/data/orderKey'
import {
  childContentsToEncodedPropertyValue,
  encodedPropertyValueToChildContents,
  propertyFieldContent,
  unionValuesAcrossFieldRows,
  valueChildContentToEncoded,
} from '@/data/propertyChildren'
import type { Repo } from '@/data/repo'
import { createTestDb, resetTestDb, type TestDb } from './createTestDb'
import { createTestRepo } from './createTestRepo'
import { releaseTestRepos } from './testRepoScope'

const WS = 'ws-merge-props-fuzz'
const ROOT = 'root'
const BLOCKS = ['target', 'source-1', 'source-2', 'source-3'] as const
const SCOPE = {scope: ChangeScope.BlockDefault} as const

// ── Properties ───────────────────────────────────────────────────────────────

const PROPS = ['status', 'count', 'tags', 'links'] as const
type Prop = typeof PROPS[number]
const property = (name: Prop, codec: AnyPropertySchema['codec'], defaultValue: unknown): AnyPropertySchema =>
  defineProperty(name, {codec, defaultValue, changeScope: ChangeScope.BlockDefault})
const SCHEMAS: Record<Prop, AnyPropertySchema> = {
  status: property('status', codecs.string, ''),
  count: property('count', codecs.number, 0),
  tags: property('tags', kernelValuePresetCoresById['string-list'].build(), []),
  links: property('links', kernelValuePresetCoresById.refList.build({}), []),
}
const LISTS: ReadonlySet<Prop> = new Set(['tags', 'links'])
const fieldIdOf = (prop: Prop): string => `field-${prop}`

/** Small pools, so blocks often agree; text that another reader could take for
 *  something else is in there too. */
const MEMBERS: Record<Prop, readonly unknown[]> = {
  status: ['open', 'done', '', ' done ', 'null', '"open"', '((ref-1))', '7'],
  count: [0, 1, 2.5, -3],
  tags: ['a', 'b', 'c', '', 'null', '[[a]]', ' a'],
  links: ['ref-1', 'ref-2', 'ref-3'],
}

// ── Generated case shape ─────────────────────────────────────────────────────

/** `cell`: a value in the bag with no row behind it. */
type Route = 'set' | 'bag' | 'rows' | 'cell'
interface Holding {
  block: number
  prop: Prop
  route: Route
  /** Indices into the property's pool; a scalar uses the first. */
  members: number[]
  /** Values that arrived by sync, as `row`s beside the block's own or under a
   *  second `field` row. */
  arrival: {as: 'row' | 'field'; members: number[]} | null
  /** Which value rows carry a note. */
  notes: boolean[]
}

interface CaseSpec {
  sources: number
  /** A source that is one of the target's own children. */
  nested: boolean[]
  holdings: Holding[]
  visible: number[]
  strategy: ContentStrategy
  drive: 'mutator' | 'fold'
  prngSeed: number
}

const holdingArb: fc.Arbitrary<Holding> = fc.record({
  block: fc.nat({max: BLOCKS.length - 1}),
  prop: fc.constantFrom(...PROPS),
  route: fc.constantFrom<Route>('set', 'set', 'bag', 'rows', 'cell'),
  members: fc.array(fc.nat(), {maxLength: 3}),
  arrival: fc.option(fc.record({
    as: fc.constantFrom('row' as const, 'field' as const),
    members: fc.array(fc.nat(), {minLength: 1, maxLength: 2}),
  }), {freq: 3}),
  notes: fc.array(fc.boolean(), {minLength: 4, maxLength: 4}),
})

const caseArb: fc.Arbitrary<CaseSpec> = fc.record({
  sources: fc.integer({min: 1, max: 3}),
  nested: fc.array(fc.boolean(), {minLength: 3, maxLength: 3}),
  holdings: fc.uniqueArray(holdingArb, {
    minLength: 2, maxLength: 12, selector: h => `${h.block}|${h.prop}`,
  }),
  visible: fc.array(fc.nat({max: 2}), {minLength: 4, maxLength: 4}),
  strategy: fc.constantFrom<ContentStrategy>('concat', 'keepTarget', {separator: ' / '}),
  drive: fc.constantFrom('mutator' as const, 'fold' as const),
  prngSeed: fc.integer({min: 1, max: 2 ** 31 - 2}),
})

// ── Shared db and reads ──────────────────────────────────────────────────────

let sharedDb: TestDb
/** Interrupt barrier + `Math.random` pin: order keys are jittered. */
const guard = statefulFuzzGuard()
beforeAll(async () => { sharedDb = await createTestDb() })
afterAll(async () => { await sharedDb.cleanup() })

interface Row {
  readonly id: string
  readonly parent_id: string | null
  readonly order_key: string
  readonly content: string
  readonly properties_json: string
  readonly reference_target_id: string | null
  readonly is_field_form: number | null
  readonly deleted: number
}
type Snapshot = ReadonlyMap<string, Row>

const snapshot = async (): Promise<Snapshot> =>
  new Map((await sharedDb.db.getAll<Row>('SELECT * FROM blocks ORDER BY id')).map(row => [row.id, row]))

const liveChildren = (snap: Snapshot, parentId: string): Row[] =>
  [...snap.values()]
    .filter(row => row.parent_id === parentId && row.deleted === 0)
    .sort((a, b) => a.order_key < b.order_key ? -1 : a.order_key > b.order_key ? 1 : a.id < b.id ? -1 : 1)

const cellOf = (snap: Snapshot, id: string, prop: Prop): unknown =>
  (JSON.parse(snap.get(id)!.properties_json) as Record<string, unknown>)[prop]

const fieldRowsOf = (snap: Snapshot, ownerId: string, prop: Prop): Row[] =>
  liveChildren(snap, ownerId)
    .filter(row => row.is_field_form === 1 && row.reference_target_id === fieldIdOf(prop))

const valueRowsOf = (snap: Snapshot, fieldRow: Row): Row[] =>
  liveChildren(snap, fieldRow.id).filter(row => row.is_field_form !== 1)

const contentsOf = (prop: Prop, members: readonly unknown[]): string[] =>
  members.map(member =>
    encodedPropertyValueToChildContents(SCHEMAS[prop], LISTS.has(prop) ? [member] : member)[0]!)

const has = (members: readonly unknown[], member: unknown): boolean =>
  members.some(other => jsonValuesEqual(other, member))

/** Everything but the write stamps, which a replay sets afresh. */
const withoutStamps = (snap: Snapshot): Map<string, Record<string, unknown>> =>
  new Map([...snap].map(([id, row]) => [id, {
    ...row, properties_json: JSON.parse(row.properties_json),
    updated_at: null, user_updated_at: null, updated_by: null,
  }]))

const expectReplayed = (actual: Snapshot, expected: Snapshot, label: string): void => {
  const [is, was] = [withoutStamps(actual), withoutStamps(expected)]
  for (const [id, row] of was) expect(is.get(id), `${label}: ${id}`).toEqual(row)
  for (const [id, row] of is) if (!was.has(id)) expect(row.deleted, `${label}: created row ${id}`).toBe(1)
}

// ── Building a case ──────────────────────────────────────────────────────────

/** What one block was given for one property, by where it was put. */
interface Held {
  readonly block: string
  readonly prop: Prop
  readonly cell: readonly unknown[]
  /** Whether it has a field row at all; an empty list has one with no values. */
  readonly backed: boolean
  readonly rows: readonly unknown[]
  /** Rows the block's own cell does not show. */
  readonly arrived: readonly unknown[]
}

interface Built {
  readonly held: readonly Held[]
  readonly notes: readonly string[]
  /** Per block, its visible children in order. */
  readonly visible: ReadonlyMap<string, readonly string[]>
}

const insertRaw = (row: {
  id: string; parentId: string; orderKey: string; content: string; fieldId?: string; targetId?: string | null
}): Promise<unknown> => sharedDb.db.execute(
  `INSERT INTO blocks (id, workspace_id, parent_id, order_key, content, properties_json,
     reference_target_id, is_field_form, deleted, created_at, updated_at, user_updated_at, created_by, updated_by)
   VALUES (?, ?, ?, ?, ?, '{}', ?, ?, 0, 1, 1, 1, 'user-1', 'user-1')`,
  [row.id, WS, row.parentId, row.orderKey, row.content,
    row.fieldId ?? row.targetId ?? null, row.fieldId === undefined ? null : 1])

const lastKey = async (parentId: string): Promise<string | null> =>
  (await sharedDb.db.getOptional<{order_key: string}>(
    'SELECT order_key FROM blocks WHERE parent_id = ? ORDER BY order_key DESC LIMIT 1', [parentId]))?.order_key ?? null

const openRepo = async (): Promise<Repo> => {
  await resetTestDb(sharedDb.db)
  await sharedDb.db.execute(
    `INSERT INTO workspaces
       (id, name, owner_user_id, create_time, update_time, encryption_mode, wk_canary, properties_migration)
     VALUES (?, 'ws', 'user-1', 1, 1, 'none', NULL, 'children')`,
    [WS],
  )
  const {repo} = createTestRepo({db: sharedDb.db, user: {id: 'user-1'}})
  repo.setActiveWorkspaceId(WS)
  for (const prop of PROPS) {
    const schema = SCHEMAS[prop]
    repo.setRuntimeContributions(projectedPropertyDefinitionsFacet, `test-${prop}`, [{
      metadata: {
        fieldId: fieldIdOf(prop), workspaceId: WS, createdAt: 1, name: prop,
        changeScope: schema.changeScope, hidden: false, origin: 'user' as const,
      },
      schema,
    }], {workspaceId: WS})
  }
  return repo
}

const build = async (repo: Repo, spec: CaseSpec): Promise<Built> => {
  const blocks = BLOCKS.slice(0, spec.sources + 1)
  const visible = new Map<string, string[]>(blocks.map(id => [id, []]))
  await repo.tx(async tx => {
    const create = (id: string, parentId: string | null, orderKey: string, content = id) =>
      tx.create({id, workspaceId: WS, parentId, orderKey, content})
    await create(ROOT, null, 'a0')
    const refKeys = keysBetween(null, null, 3)
    for (const [i, id] of ['ref-1', 'ref-2', 'ref-3'].entries()) await create(id, null, refKeys[i])
    const topKeys = keysBetween(null, null, blocks.length)
    for (const [i, id] of blocks.entries()) {
      const nested = i > 0 && spec.nested[i - 1]
      await create(id, nested ? BLOCKS[0] : ROOT, topKeys[i])
    }
    for (const [i, id] of blocks.entries()) {
      let after = (await tx.childrenOf(id, WS)).at(-1)?.orderKey ?? null
      for (let n = 0; n < spec.visible[i]; n++) {
        after = keysBetween(after, null, 1)[0]
        // The first is a plain link to a property's definition: like a field row
        // it targets one, unlike a field row it is somebody's text.
        await create(`${id}-child-${n}`, id, after, n === 0 ? `((${fieldIdOf(PROPS[i])}))` : undefined)
        visible.get(id)!.push(`${id}-child-${n}`)
      }
    }
  }, SCOPE)

  const held: Held[] = []
  const notes: string[] = []
  for (const holding of spec.holdings) {
    const block = blocks[holding.block]
    if (block === undefined) continue
    const {prop, route} = holding
    const isList = LISTS.has(prop)
    const pick = (indices: readonly number[]) =>
      indices.map(i => MEMBERS[prop][i % MEMBERS[prop].length])
    const members = isList ? pick(holding.members) : pick([holding.members[0] ?? 0])
    const value = isList ? members : members[0]

    if (route === 'set') await repo.tx(tx => tx.setProperty(block, repo.propertySchemas.get(prop)!, value), SCOPE)
    if (route === 'bag') {
      await repo.tx(async tx => {
        await tx.update(block, {properties: {...(await tx.get(block))!.properties, [prop]: value}})
      }, SCOPE)
    }
    if (route === 'rows') {
      await repo.tx(async tx => {
        const last = (await tx.childrenOf(block, WS)).at(-1)?.orderKey ?? null
        const fieldRow = await tx.create({
          workspaceId: WS, parentId: block, orderKey: keysBetween(last, null, 1)[0],
          content: propertyFieldContent(fieldIdOf(prop)),
        })
        const keys = keysBetween(null, null, members.length)
        for (const [i, content] of contentsOf(prop, members).entries()) {
          await tx.create({workspaceId: WS, parentId: fieldRow, orderKey: keys[i], content})
        }
      }, SCOPE)
    }
    if (route === 'cell') {
      await sharedDb.db.execute(
        'UPDATE blocks SET properties_json = json_set(properties_json, ?, json(?)) WHERE id = ?',
        [`$.${prop}`, JSON.stringify(value), block])
    }

    // An arrival needs a field row to land under, or brings its own.
    const own = fieldRowsOf(await snapshot(), block, prop)[0]
    const arrived = holding.arrival && own ? pick(holding.arrival.members) : []
    if (arrived.length > 0) {
      const under = holding.arrival!.as === 'row' ? own.id : `${block}-${prop}-peer`
      if (under !== own.id) {
        await insertRaw({
          id: under, parentId: block, orderKey: keysBetween(await lastKey(block), null, 1)[0],
          content: propertyFieldContent(fieldIdOf(prop)), fieldId: fieldIdOf(prop),
        })
      }
      for (const [i, content] of contentsOf(prop, arrived).entries()) {
        await insertRaw({
          id: `${under}-arrived-${i}`, parentId: under, orderKey: keysBetween(await lastKey(under), null, 1)[0],
          content, targetId: prop === 'links' ? String(arrived[i]) : null,
        })
      }
    }
    held.push({block, prop, cell: members, backed: route !== 'cell', rows: route === 'cell' ? [] : [...members, ...arrived], arrived})

    const snap = await snapshot()
    const values = fieldRowsOf(snap, block, prop).flatMap(row => valueRowsOf(snap, row))
    for (const [i, value] of values.entries()) {
      if (!holding.notes[i % holding.notes.length]) continue
      const id = `note-${block}-${prop}-${i}`
      await repo.tx(tx => tx.create({
        id, workspaceId: WS, parentId: value.id, orderKey: 'a0', content: id,
      }), SCOPE)
      notes.push(id)
    }
  }
  await repo.awaitProcessors()
  return {held, notes, visible}
}

// ── Oracles ──────────────────────────────────────────────────────────────────

const checkMerged = (spec: CaseSpec, built: Built, before: Snapshot, after: Snapshot): void => {
  const target = BLOCKS[0]
  const blocks = BLOCKS.slice(0, spec.sources + 1)
  for (const id of blocks.slice(1)) expect(after.get(id)!.deleted, `${id} is folded away`).toBe(1)

  for (const prop of PROPS) {
    const holders = blocks.flatMap(block => built.held.filter(h => h.block === block && h.prop === prop))
    const cell = cellOf(after, target, prop)
    const label = `${prop} (${JSON.stringify(holders)})`
    if (holders.length === 0) {
      expect(cell, label).toBeUndefined()
      continue
    }
    const fromTarget = holders.filter(h => h.block === target)
    const rowsContributed = holders.some(h => h.block !== target && h.backed)
    const staleTarget = !rowsContributed && fromTarget.some(h => h.arrived.length > 0)
    if (fromTarget.length === holders.length) {
      expect(cell, `${label}: untouched cell`).toEqual(cellOf(before, target, prop))
    } else if (LISTS.has(prop)) {
      expect(Array.isArray(cell), `${label}: cell ${JSON.stringify(cell)}`).toBe(true)
      const wanted = holders.flatMap(h => [...h.cell, ...h.rows])
      if (staleTarget) {
        for (const member of holders.flatMap(h => h.cell)) {
          expect(has(cell as unknown[], member), `${label}: ${JSON.stringify(member)} in the cell`).toBe(true)
        }
        for (const member of cell as unknown[]) {
          expect(has(wanted, member), `${label}: ${JSON.stringify(member)} was held`).toBe(true)
        }
      } else {
        const keys = (members: readonly unknown[]) => [...new Set(members.map(persistedJsonKey))].sort()
        expect(keys(cell as unknown[]), `${label}: union`).toEqual(keys(wanted))
      }
    } else {
      const winners = [...holders[0].cell, ...holders[0].arrived]
      expect(has(winners, cell), `${label}: cell ${JSON.stringify(cell)} is ${holders[0].block}'s`).toBe(true)
      if (holders[0].arrived.length === 0) expect(cell, `${label}: winner`).toEqual(holders[0].cell[0])
    }

    const fieldRows = fieldRowsOf(after, target, prop)
    const allowed = Math.max(1, fieldRowsOf(before, target, prop).length)
    expect(fieldRows.length, `${label}: live field rows`).toBeLessThanOrEqual(allowed)
    const perFieldRow = fieldRows.map(row => valueRowsOf(after, row))
    const inRows = perFieldRow.flat().map(row => valueChildContentToEncoded(SCHEMAS[prop], {
      content: row.content, referenceTargetId: row.reference_target_id,
    }))
    for (const member of holders.flatMap(h => h.rows)) {
      expect(has(inRows, member), `${label}: ${JSON.stringify(member)} still has a row`).toBe(true)
    }
    // Cells alone on every side merge as cells; a cell the merge leaves as it was
    // grows no rows.
    const cellsOnly = holders.every(h => !h.backed) && fieldRows.length === 0
    if (!staleTarget && !cellsOnly) {
      const projected = childContentsToEncodedPropertyValue(SCHEMAS[prop], unionValuesAcrossFieldRows(
        SCHEMAS[prop], perFieldRow.map(rows => rows.map(row => ({
          id: row.id, content: row.content, referenceTargetId: row.reference_target_id,
        })))), undefined)
      expect(cell, `${label}: cell against its rows`).toEqual(projected)
    }
  }

  for (const row of after.values()) {
    if (row.deleted === 1 || row.parent_id === null) continue
    expect(after.get(row.parent_id)!.deleted, `${row.id} is live under a tombstone`).toBe(0)
  }
  const reaches = (id: string): boolean => {
    for (let row = after.get(id)!; ; row = after.get(row.parent_id)!) {
      if (row.id === target) return true
      if (row.deleted === 1 || row.parent_id === null) return false
    }
  }
  for (const id of built.notes) {
    expect(reaches(id), `${id} is reachable`).toBe(true)
    expect(after.get(id)!.content, `${id} keeps its text`).toBe(id)
  }
  expect(liveChildren(after, target).filter(row => row.is_field_form !== 1).map(row => row.id), 'visible children')
    .toEqual(blocks.flatMap(block => built.visible.get(block)!))
}

const mergedText = (spec: CaseSpec): string => {
  const {strategy} = spec
  const blocks: string[] = BLOCKS.slice(0, spec.sources + 1)
  if (strategy === 'keepTarget') return blocks[0]
  return blocks.join(strategy === 'concat' ? '' : strategy.separator)
}

interface Coverage {conflict: number; arrived: number; cellOnly: number; foldedNote: number}

const runCase = async (spec: CaseSpec, coverage: Coverage): Promise<void> => {
  const repo = await openRepo()
  try {
    const built = await build(repo, spec)
    const [target, ...sources] = BLOCKS.slice(0, spec.sources + 1)
    const foldAll = (): Promise<unknown> => repo.tx(async (tx: Tx) => foldBlocksInTx(tx, {
      into: (await tx.get(target))!,
      froms: await Promise.all(sources.map(async id => (await tx.get(id))!)),
      contentStrategy: spec.strategy,
    }), SCOPE)
    const mergeAll = async (): Promise<void> => {
      if (spec.drive === 'fold') { await foldAll(); return }
      for (const fromId of sources) {
        await repo.mutate.merge({intoId: target, fromId, contentStrategy: spec.strategy})
      }
    }
    repo.undoManagerFor(WS).clear()
    const before = await snapshot()
    await mergeAll()
    const after = await snapshot()
    checkMerged(spec, built, before, after)
    expect(after.get(target)!.content, 'merged text').toBe(mergedText(spec))

    for (const prop of PROPS) {
      const holders = built.held.filter(h => h.prop === prop)
      const [first, ...rest] = holders
      if (!first || rest.length === 0) continue
      if (!LISTS.has(prop) && rest.some(h => !has(first.rows, h.cell[0]))) coverage.conflict++
      if (holders.some(h => h.arrived.length > 0)) coverage.arrived++
      if (holders.some(h => h.rows.length === 0 && h.cell.length > 0)) coverage.cellOnly++
    }
    if (built.notes.some(id => before.get(id)!.parent_id !== after.get(id)!.parent_id)) coverage.foldedNote++

    const steps = spec.drive === 'fold' ? 1 : sources.length
    for (let i = 0; i < steps; i++) expect(await repo.undo(), 'undo acts').toBe(true)
    expectReplayed(await snapshot(), before, 'undo')
    for (let i = 0; i < steps; i++) expect(await repo.redo(), 'redo acts').toBe(true)
    expectReplayed(await snapshot(), after, 'redo')

    const settled = await snapshot()
    await foldAll()
    expect(await snapshot(), 'merging folded sources again').toEqual(settled)
  } finally {
    await releaseTestRepos([repo])
  }
}

describe('merging blocks whose properties are child rows', () => {
  it('keeps a list member only the middle source\'s cell holds', async () => {
    const holding = {prop: 'tags' as const, arrival: null, notes: [false]}
    await guard.run(1, () => runCase({
      sources: 2, nested: [false, false, false], visible: [0, 0, 0, 0],
      strategy: 'concat', drive: 'fold', prngSeed: 1,
      holdings: [
        {...holding, block: 0, route: 'set', members: [1]},
        {...holding, block: 1, route: 'cell', members: [0]},
        {...holding, block: 2, route: 'set', members: [2]},
      ],
    }, {conflict: 0, arrived: 0, cellOnly: 0, foldedNote: 0}))
  }, 20_000)

  it('keeps the members two sources each hold in their cell alone', async () => {
    const holding = {prop: 'tags' as const, arrival: null, notes: [false]}
    await guard.run(1, () => runCase({
      sources: 3, nested: [false, false, false], visible: [0, 0, 0, 0],
      strategy: 'concat', drive: 'fold', prngSeed: 1,
      holdings: [
        {...holding, block: 0, route: 'set', members: [1]},
        {...holding, block: 1, route: 'cell', members: [0]},
        {...holding, block: 2, route: 'cell', members: [5]},
        {...holding, block: 3, route: 'set', members: [2]},
      ],
    }, {conflict: 0, arrived: 0, cellOnly: 0, foldedNote: 0}))
  }, 20_000)

  it('does not bring back a list member a source\'s rows no longer have', async () => {
    await guard.run(1, async () => {
      const repo = await openRepo()
      const [target, source] = BLOCKS
      await repo.tx(async tx => {
        const keys = keysBetween(null, null, 2)
        await tx.create({id: target, workspaceId: WS, parentId: null, orderKey: keys[0], content: target})
        await tx.create({id: source, workspaceId: WS, parentId: null, orderKey: keys[1], content: source})
        await tx.setProperty(target, repo.propertySchemas.get('tags')!, ['b'])
        await tx.setProperty(source, repo.propertySchemas.get('tags')!, ['a'])
      }, SCOPE)
      // Another device's delete of the row, before this one reprojected the cell.
      await sharedDb.db.execute(
        `UPDATE blocks SET properties_json = json_set(properties_json, '$.tags', json('["a","c"]')) WHERE id = ?`, [source])
      await repo.mutate.merge({intoId: target, fromId: source, contentStrategy: 'concat'})
      expect(cellOf(await snapshot(), target, 'tags')).toEqual(['b', 'a'])
    })
  }, 20_000)

  it('loses no value, row or note, and undoes exactly', async () => {
    const coverage: Coverage = {conflict: 0, arrived: 0, cellOnly: 0, foldedNote: 0}
    await fc.assert(
      fc.asyncProperty(caseArb, spec => guard.run(spec.prngSeed, () => runCase(spec, coverage))),
      fuzzParams(25),
    )
    if (!isSmokeTier()) return
    for (const [shape, count] of Object.entries(coverage)) expect(count, `${shape} reached`).toBeGreaterThan(0)
  }, fuzzTestTimeout())
})

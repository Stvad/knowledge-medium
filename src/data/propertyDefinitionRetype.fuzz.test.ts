// @vitest-environment node
/**
 * Fuzz: re-typing a property definition (`core.migratePropertyDefinition`,
 * `internals/propertyDefinitionChangeProcessor.ts`), the half of that processor
 * `propertyDefinitionRename.fuzz` leaves out. One edit of the definition
 * re-encodes the property on every block that uses it, in that same
 * transaction, or is refused.
 *
 * Each case puts one property on a few blocks — through `setProperty`, or as
 * hand-built field rows with tolerant spellings, unreadable text, conflicting
 * and duplicate rows — and re-types it one to three times across the kernel
 * presets, sometimes renaming it in the same edit and often ending on the type
 * it started from.
 *
 * What each value must become is a table over plain JS values ({@link image}),
 * applied to what the generator wrote. The rule it states: a value the new type
 * can hold is carried as that value, and only otherwise is its text read again
 * as if just typed. From it:
 *  - an edit is refused exactly when a value some cell shows would have no
 *    image, or would lose its place (a list narrowed to one value, members that
 *    become equal across duplicate field rows), and then no row changes;
 *  - an accepted edit leaves each cell holding the image of what it held, list
 *    members in order and with multiplicity, plus whatever other rows the new
 *    type can read; the cell agrees with its rows;
 *  - it changes the definition, value rows' text and the consumers' own cell
 *    for that property, and nothing else: no row comes or goes, another
 *    property's cell stays, and so does text that already says the value;
 *  - no converted value becomes a live reference;
 *  - undoing every accepted edit restores the exact pre-state, redoing them the
 *    post-state.
 *
 * A cleared optional value is nothing to lose, so no edit is refused over one;
 * under a type with no cleared state its text is read like any other
 * (`null` becomes that word in a text property).
 *
 * Out of scope: ref-typed presets, `date` with its conversions through daily
 * notes, and references a device has not resolved.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { fuzzParams, fuzzTestTimeout, statefulFuzzGuard, isSmokeTier } from '@/test/fuzz'
import { ChangeScope, defineProperty, ProcessorRejection, type AnyPropertySchema } from '@/data/api'
import { memberCodecOf, type AnyCodec } from '@/data/api/codecs'
import { PROPERTY_SCHEMA_TYPE } from '@/data/blockTypes'
import { persistedJsonKey } from '@/data/internals/jsonCanonical'
import { kernelValuePresetCoresById } from '@/data/kernelValuePresetCores'
import { keysBetween } from '@/data/orderKey'
import {
  presetConfigProp, presetIdProp, propertyChangeScopeProp, propertyNameProp,
} from '@/data/properties'
import {
  childContentsToEncodedPropertyValue,
  propertyFieldContent,
  unionValuesAcrossFieldRows,
} from '@/data/propertyChildren'
import type { Repo } from '@/data/repo'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { releaseTestRepos } from '@/data/test/testRepoScope'

const WS = 'ws-def-retype-fuzz'
const SCOPE = {scope: ChangeScope.BlockDefault} as const
const DEF = 'def-subject'
const BYSTANDER = 'def-bystander'
const BYSTANDER_NAME = 'bystander'
const NAMES = ['alpha', 'beta'] as const

// ── Types and their values ───────────────────────────────────────────────────

/** How one value row reads: the whole value of a scalar, or one list member. */
type Grain = 'text' | 'number' | 'boolean' | 'json' | 'choice'
interface TypeShape {readonly grain: Grain; readonly list: boolean; readonly clearable: boolean}

const SHAPES = {
  string: {grain: 'text', list: false, clearable: false},
  url: {grain: 'text', list: false, clearable: false},
  'optional-string': {grain: 'text', list: false, clearable: true},
  number: {grain: 'number', list: false, clearable: false},
  'optional-number': {grain: 'number', list: false, clearable: true},
  boolean: {grain: 'boolean', list: false, clearable: false},
  json: {grain: 'json', list: false, clearable: true},
  enum: {grain: 'choice', list: false, clearable: false},
  'string-list': {grain: 'text', list: true, clearable: false},
  list: {grain: 'json', list: true, clearable: true},
} as const satisfies Record<string, TypeShape>
type PresetId = keyof typeof SHAPES

const OPTION_SETS = [['x', '42', 'true'], ['x', 'y', '7', 'null']] as const
interface TypeSpec {readonly preset: PresetId; readonly options: 0 | 1}
const optionsOf = (type: TypeSpec): readonly string[] => OPTION_SETS[type.options]
const configOf = (type: TypeSpec) =>
  ({options: optionsOf(type).map(value => ({value, label: value}))})

const UNREADABLE = Symbol('unreadable')
/** A value row: its text, and what the type it was written under reads. */
interface Entry {readonly text: string; readonly value: unknown}
const reads = (text: string, value: unknown): Entry => ({text, value})
const unread = (text: string): Entry => ({text, value: UNREADABLE})

const TEXT: readonly Entry[] = [
  ...['x', 'y', '', ' x ', '"x"', '42', ' 7 ', 'true', 'a\nb', '{"a":1}', 'prose'].map(s => reads(s, s)),
  // Text that would read as a reference is stored with its opener escaped.
  reads('"\\u0028\\u0028id-1))"', '((id-1))'),
  reads('"\\u005b\\u005bn]]"', '[[n]]'),
  reads('"::\\u0028\\u0028id-1))"', '::((id-1))'),
]
const NUMBER: readonly Entry[] = [
  reads('42', 42), reads('0', 0), reads('-1.5', -1.5), reads(' 7 ', 7), reads('1e3', 1000), reads('0x10', 16),
  unread('prose'), unread('true'),
]
const JSON_TEXT: readonly Entry[] = [
  reads('"x"', 'x'), reads('42', 42), reads(' 7 ', 7), reads('true', true), reads('"42"', '42'),
  reads('null', null), reads('{"a":1}', {a: 1}), reads('"\\u005b[n]]"', '[[n]]'), unread('prose'), unread(''),
]
/** Per type, what its rows can hold: the text only this type reads its own way
 *  first, since picks favour the front ({@link pickArb}). */
const POOLS: Record<Exclude<PresetId, 'enum'>, readonly Entry[]> = {
  string: [reads('null', 'null'), ...TEXT],
  url: [reads('null', 'null'), ...TEXT],
  'string-list': [reads('null', 'null'), ...TEXT],
  'optional-string': [reads('"null"', 'null'), reads('null', null), ...TEXT],
  number: [unread(''), unread('null'), ...NUMBER],
  'optional-number': [reads('', null), reads('null', null), ...NUMBER],
  boolean: [reads('true', true), reads('false', false), reads(' TRUE ', true), unread('yes'), unread('1')],
  json: JSON_TEXT,
  list: JSON_TEXT,
}
const CHOICE_POOLS: readonly (readonly Entry[])[] = [
  [reads('42', '42'), reads('true', 'true'), reads('x', 'x'), unread('y')],
  [reads('y', 'y'), reads('"7"', '7'), reads('null', 'null'), reads('x', 'x'), unread('42')],
].map(own => [...own, reads('"x"', 'x'), reads(' x ', 'x'), reads('', ''), unread('gone')])
const poolOf = ({preset, options}: TypeSpec): readonly Entry[] =>
  preset === 'enum' ? CHOICE_POOLS[options] : POOLS[preset]

const isChoice = (type: TypeSpec, text: string): boolean => text === '' || optionsOf(type).includes(text)

/** `text` typed into a row of `type`. */
const readTyped = (type: TypeSpec, text: string): unknown => {
  const {grain, clearable} = SHAPES[type.preset] as TypeShape
  const trimmed = text.trim()
  if (clearable && grain !== 'json' && (trimmed === 'null' || (grain === 'number' && text === ''))) return null
  switch (grain) {
    case 'text': return text
    case 'number': return trimmed !== '' && Number.isFinite(Number(trimmed)) ? Number(trimmed) : UNREADABLE
    case 'boolean': return /^true$/i.test(trimmed) ? true : /^false$/i.test(trimmed) ? false : UNREADABLE
    case 'json': try { return JSON.parse(text) } catch { return UNREADABLE }
    case 'choice': {
      const quoted = /^"[^"\\]*"$/.test(trimmed) ? trimmed.slice(1, -1) : trimmed
      return isChoice(type, quoted) ? quoted : UNREADABLE
    }
  }
}

const canHold = (type: TypeSpec, value: unknown): boolean => {
  const {grain, clearable} = SHAPES[type.preset] as TypeShape
  if (value === null) return clearable
  switch (grain) {
    case 'text': return typeof value === 'string'
    case 'number': return typeof value === 'number'
    case 'boolean': return typeof value === 'boolean'
    case 'json': return true
    case 'choice': return typeof value === 'string' && isChoice(type, value)
  }
}

/** THE table: what one row's value becomes under `to`. */
const image = (to: TypeSpec, entry: Entry): unknown =>
  entry.value !== UNREADABLE && canHold(to, entry.value) ? entry.value : readTyped(to, entry.text)

/** Whether the row's text, left alone, already says its value under `to`: such a
 *  row is not rewritten. */
const holdsAsWritten = (to: TypeSpec, {text, value}: Entry): boolean => {
  const typed = readTyped(to, text)
  return typed !== UNREADABLE && value !== UNREADABLE && persistedJsonKey(typed) === persistedJsonKey(value)
}

// ── The model of one block's property ────────────────────────────────────────

/** One consumer's value rows, grouped by field row. */
type Rows = readonly (readonly (Entry & {readonly id: string})[])[]

/** A list's members: duplicate field rows are one list seen twice, so a member
 *  an earlier one already has is not a second member; within one, it is. */
const union = (groups: readonly (readonly unknown[])[]): unknown[] => {
  const seen = new Set<string>()
  return groups.flatMap(group => {
    const fresh = group.filter(value => value !== UNREADABLE && !seen.has(persistedJsonKey(value)))
    for (const value of fresh) seen.add(persistedJsonKey(value))
    return fresh
  })
}

/** The row a scalar shows: its first readable one, except that a blank row in a
 *  number property yields to any other (Enter at the start of a value leaves one
 *  before it). */
const shownEntry = (type: TypeSpec, rows: readonly (readonly Entry[])[]): Entry | undefined => {
  const readable = rows.flat().filter(entry => entry.value !== UNREADABLE)
  const isBlank = (entry: Entry) =>
    entry.value === null && entry.text === '' && SHAPES[type.preset].grain === 'number'
  return readable.find(entry => !isBlank(entry)) ?? readable[0]
}

const cellFor = (type: TypeSpec, rows: readonly (readonly Entry[])[]): unknown => SHAPES[type.preset].list
  ? union(rows.map(group => group.map(entry => entry.value)))
  : shownEntry(type, rows)?.value

/** Each row under `to`. Its text matters only to {@link shownEntry}: a cleared
 *  number is spelled blank, unless the row already read as cleared. */
const imagesOf = (to: TypeSpec, rows: Rows): Array<Array<Entry & {readonly id: string}>> =>
  rows.map(group => group.map(entry => {
    const value = image(to, entry)
    const respelledBlank = value === null && entry.value !== null && SHAPES[to.preset].grain === 'number'
    return {...entry, value, text: respelledBlank ? '' : entry.text}
  }))

/** What the cell must hold once `rows` are re-typed, or that it must refuse. */
const predict = (from: TypeSpec, to: TypeSpec, rows: Rows): {refused: true} | {refused: false; cell: unknown} => {
  const refused = {refused: true} as const
  const retyped = {refused: false, cell: cellFor(to, imagesOf(to, rows))} as const
  const toList = SHAPES[to.preset].list
  if (SHAPES[from.preset].list) {
    const held = rows.map(group => group.filter(entry => entry.value !== UNREADABLE))
    const count = union(held.map(group => group.map(entry => entry.value))).length
    const kept = union(held.map(group => group.map(entry => image(to, entry))))
    if (kept.length < count) return refused
    if (toList || count === 0) return retyped
    if (count > 1 || kept[0] === null) return refused
    return {refused: false, cell: kept[0]}
  }
  const shown = shownEntry(from, rows)
  if (shown === undefined || shown.value === null) return retyped
  const carried = image(to, shown)
  if (carried === UNREADABLE || (carried === null && !toList)) return refused
  return toList ? retyped : {refused: false, cell: carried}
}

const heldCount = (type: TypeSpec, rows: readonly (readonly Entry[])[]): number => {
  const cell = cellFor(type, rows)
  return Array.isArray(cell) && SHAPES[type.preset].list ? cell.length : cell === undefined || cell === null ? 0 : 1
}

/** Whether the edit would replace a value with ANOTHER row's: text `x` beside a
 *  conflicting `42` -> number 42; a number property's blank row above `42` ->
 *  text ``; a list's unreadable `prose` before its member `"x"` -> text `prose`.
 *  The cell holds as many values as before, but not the one it held, so it is
 *  refused like any other loss. */
const hidesLossBehindPeer = (from: TypeSpec, to: TypeSpec, rows: Rows): boolean => {
  const outcome = predict(from, to, rows)
  const images = imagesOf(to, rows)
  const before = heldCount(from, rows)
  if (outcome.refused) return heldCount(to, images) >= before
  return before > 0 && persistedJsonKey(outcome.cell) !== persistedJsonKey(cellFor(to, images))
}

// ── Generated case shape ─────────────────────────────────────────────────────

interface ConsumerSpec {
  route: 'set' | 'rows'
  /** Pool indices, per field row; `set` writes the first group's readable ones. */
  groups: number[][]
}
interface CaseSpec {
  start: TypeSpec
  /** `options`: when the type is a choice, only swap its option set. */
  steps: Array<{to: TypeSpec; rename: boolean; options: boolean}>
  /** End on the type it started from. */
  back: boolean
  consumers: ConsumerSpec[]
  prngSeed: number
}

const typeArb: fc.Arbitrary<TypeSpec> = fc.record({
  preset: fc.constantFrom(...Object.keys(SHAPES) as PresetId[], 'enum', 'string-list', 'list'),
  options: fc.constantFrom(0 as const, 1 as const),
})
const pickArb = fc.oneof(fc.nat({max: 3}), fc.nat())
/** Rows of one block draw from two values, so equal rows are common: within a
 *  field row they are two members, across duplicate ones a single member. */
const consumerArb: fc.Arbitrary<ConsumerSpec> = fc.tuple(pickArb, pickArb).chain(palette => {
  const row = fc.constantFrom(...palette)
  return fc.record({
    route: fc.constantFrom('set' as const, 'rows' as const, 'rows' as const),
    groups: fc.oneof(
      {weight: 2, arbitrary: fc.tuple(fc.tuple(row))},
      {weight: 2, arbitrary: fc.tuple(fc.array(row, {maxLength: 3}))},
      {weight: 2, arbitrary: fc.array(fc.array(row, {maxLength: 2}), {minLength: 2, maxLength: 2})},
    ),
  })
})
const caseArb: fc.Arbitrary<CaseSpec> = fc.record({
  start: typeArb,
  steps: fc.array(fc.record({to: typeArb, rename: fc.integer({min: 0, max: 3}).map(n => n === 0), options: fc.boolean()}), {
    minLength: 1, maxLength: 2,
  }),
  back: fc.boolean(),
  consumers: fc.array(consumerArb, {minLength: 1, maxLength: 3}),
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

const cellOf = (snap: Snapshot, id: string): Record<string, unknown> =>
  JSON.parse(snap.get(id)!.properties_json) as Record<string, unknown>

const liveChildren = (snap: Snapshot, parentId: string): Row[] =>
  [...snap.values()]
    .filter(row => row.parent_id === parentId && row.deleted === 0)
    .sort((a, b) => a.order_key < b.order_key ? -1 : a.order_key > b.order_key ? 1 : a.id < b.id ? -1 : 1)

const valueGroups = (snap: Snapshot, ownerId: string): Row[][] =>
  liveChildren(snap, ownerId)
    .filter(row => row.is_field_form === 1 && row.reference_target_id === DEF)
    .map(fieldRow => liveChildren(snap, fieldRow.id).filter(row => row.is_field_form !== 1))

/** Every row of `expected` is back, write stamps aside, which a replay sets
 *  afresh; a row created since stays as a tombstone. */
const expectReplayed = (actual: Snapshot, expected: Snapshot, label: string): void => {
  const view = (row: Row) =>
    ({...row, properties_json: JSON.parse(row.properties_json), updated_at: null, user_updated_at: null})
  for (const [id, row] of expected) expect(view(actual.get(id)!), `${label}: ${id}`).toEqual(view(row))
  for (const [id, row] of actual) if (!expected.has(id)) expect(row.deleted, `${label}: created ${id}`).toBe(1)
}

// ── Driving a case ───────────────────────────────────────────────────────────

const codecFor = (type: TypeSpec): AnyCodec => type.preset === 'enum'
  ? kernelValuePresetCoresById.enum.build(configOf(type))
  : kernelValuePresetCoresById[type.preset].build() as AnyCodec

const schemaFor = (type: TypeSpec): AnyPropertySchema => defineProperty('projection-only', {
  codec: codecFor(type), defaultValue: undefined, changeScope: ChangeScope.BlockDefault,
}) as AnyPropertySchema

const accepts = (codec: AnyCodec, value: unknown): boolean => {
  try { codec.encode(codec.decode(value)); return true } catch { return false }
}

/** Wait for the registry to publish the definition as its row now says: a value
 *  is written through the published schema. */
const awaitPublished = (repo: Repo, name: string, type: TypeSpec): Promise<void> => vi.waitFor(() => {
  const codec = repo.propertySchemas.get(name)?.codec
  const wanted = codecFor(type)
  const agrees = codec !== undefined && codec.type === wanted.type
    && accepts(codec, null) === accepts(wanted, null)
    && memberCodecOf(codec)?.type === memberCodecOf(wanted)?.type
    && [...OPTION_SETS[0], ...OPTION_SETS[1]].every(option => accepts(codec, option) === accepts(wanted, option))
  if (!agrees) throw new Error(`[test] ${name} is not published as ${type.preset} yet`)
}, {timeout: 2000, interval: 5})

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
  return repo
}

const createDefinition = (repo: Repo, id: string, name: string, type: TypeSpec): Promise<unknown> =>
  repo.tx(tx => tx.create({
    id, workspaceId: WS, parentId: null, orderKey: `a${id.length % 9}`, content: name,
    properties: {
      types: [PROPERTY_SCHEMA_TYPE],
      [propertyNameProp.name]: name,
      [propertyChangeScopeProp.name]: ChangeScope.BlockDefault,
      [presetIdProp.name]: type.preset,
      ...(type.preset === 'enum' ? {[presetConfigProp.name]: configOf(type)} : {}),
    },
  }), SCOPE)

const build = async (repo: Repo, spec: CaseSpec): Promise<string[]> => {
  const start = spec.start
  await createDefinition(repo, DEF, NAMES[0], start)
  await createDefinition(repo, BYSTANDER, BYSTANDER_NAME, {preset: 'string', options: 0})
  await awaitPublished(repo, NAMES[0], start)
  await awaitPublished(repo, BYSTANDER_NAME, {preset: 'string', options: 0})
  const {list} = SHAPES[start.preset]
  const pool = poolOf(start)
  const ids: string[] = []
  for (const [i, consumer] of spec.consumers.entries()) {
    const id = `consumer-${i}`
    ids.push(id)
    const groups = consumer.groups.map(group => group.map(pick => pool[pick % pool.length]))
    await repo.tx(async tx => {
      await tx.create({id, workspaceId: WS, parentId: null, orderKey: `b${i}`, content: id})
      await tx.setProperty(id, repo.propertySchemas.get(BYSTANDER_NAME)!, `beside ${id}`)
      if (consumer.route === 'set') {
        const values = groups[0].map(entry => entry.value).filter(value => value !== UNREADABLE)
        if (!list && values.length === 0) return
        const schema = repo.propertySchemas.get(NAMES[0])!
        await tx.setProperty(id, schema, schema.codec.decode(list ? values : values[0]))
        return
      }
      const fieldKeys = keysBetween((await tx.childrenOf(id, WS)).at(-1)?.orderKey ?? null, null, groups.length)
      for (const [g, group] of groups.entries()) {
        const fieldRow = await tx.create({
          workspaceId: WS, parentId: id, orderKey: fieldKeys[g], content: propertyFieldContent(DEF),
        })
        const keys = keysBetween(null, null, group.length)
        for (const [n, entry] of group.entries()) {
          await tx.create({workspaceId: WS, parentId: fieldRow, orderKey: keys[n], content: entry.text})
        }
      }
    }, SCOPE)
  }
  await repo.awaitProcessors()
  return ids
}

/** The rows the generator wrote, with the values it meant by them. A row
 *  `setProperty` spelled is matched to its value by position. */
const modelOf = (spec: CaseSpec, consumer: ConsumerSpec, groups: Row[][]): Rows => {
  const pool = poolOf(spec.start)
  if (consumer.route === 'set') {
    const values = consumer.groups[0].map(pick => pool[pick % pool.length].value)
      .filter(value => value !== UNREADABLE)
    return groups.map(group => group.map((row, n) => ({id: row.id, text: row.content, value: values[n]})))
  }
  return groups.map((group, g) => group.map((row, n) => {
    const entry = pool[consumer.groups[g][n] % pool.length]
    expect(row.content, 'the row holds the text the generator wrote').toBe(entry.text)
    return {id: row.id, ...entry}
  }))
}

interface Coverage {accepted: number; refused: number; changedType: number; conflicting: number; returned: number}

const runCase = async (spec: CaseSpec, coverage: Coverage): Promise<void> => {
  const repo = await openRepo()
  try {
    const consumers = await build(repo, spec)
    const pre = await snapshot()
    let type = spec.start
    let name: string = NAMES[0]
    const models = new Map<string, Rows>(consumers.map((id, i) =>
      [id, modelOf(spec, spec.consumers[i], valueGroups(pre, id))]))
    for (const [id, rows] of models) {
      expect(cellOf(pre, id)[name], `${id} before: ${JSON.stringify(rows)}`)
        .toEqual(rows.length === 0 ? undefined : cellFor(type, rows))
    }
    repo.undoManagerFor(WS).clear()

    const steps = spec.back ? [...spec.steps, {to: spec.start, rename: false, options: false}] : spec.steps
    let accepted = 0
    for (const {to: drawn, rename, options} of steps) {
      const to: TypeSpec = options && type.preset === 'enum'
        ? {preset: 'enum', options: type.options === 0 ? 1 : 0} : drawn
      const nextName = rename ? NAMES.find(other => other !== name)! : name
      const unchanged = to.preset === type.preset && (to.preset !== 'enum' || to.options === type.options)
      if (unchanged && !rename) continue
      const before = await snapshot()
      const outcomes = new Map([...models].filter(([, rows]) => rows.length > 0)
        .map(([id, rows]) => [id, unchanged
          ? {refused: false as const, cell: cellFor(type, rows)}
          : hidesLossBehindPeer(type, to, rows) ? {refused: true as const} : predict(type, to, rows)]))
      const refused = [...outcomes.values()].some(outcome => outcome.refused)
      const label = `${type.preset}/${type.options} -> ${to.preset}/${to.options}${rename ? ' renamed' : ''}`
      let rejection: unknown = null
      try {
        await repo.tx(async tx => {
          await tx.setProperty(DEF, presetIdProp, to.preset)
          if (to.preset === 'enum') await tx.setProperty(DEF, presetConfigProp, configOf(to))
          if (rename) await tx.setProperty(DEF, propertyNameProp, nextName)
        }, SCOPE)
      } catch (error) {
        rejection = error
      }
      await repo.awaitProcessors()
      const after = await snapshot()
      const shown = JSON.stringify([...models])
      if (refused) {
        coverage.refused++
        expect(rejection, `${label} is refused: ${shown}`).toBeInstanceOf(ProcessorRejection)
        expect((rejection as ProcessorRejection).code).toBe('property.definition-change.unconvertible')
        expect(after, `${label}: a refused edit changes nothing`).toEqual(before)
        continue
      }
      if (rejection !== null) throw new Error(`${label} was refused: ${shown}`, {cause: rejection})
      accepted++
      coverage.accepted++
      if (!unchanged) coverage.changedType++
      if (!unchanged && [...models.values()].some(rows => rows.flat().length > 1)) coverage.conflicting++

      // What may change: the definition's side, value rows' text, one cell key.
      const definitionSide = (row: Row): boolean => {
        for (let at: Row | undefined = row; at; at = at.parent_id === null ? undefined : after.get(at.parent_id)) {
          if (at.id === DEF) return true
        }
        return false
      }
      for (const row of after.values()) {
        if (!before.has(row.id)) expect(definitionSide(row), `${label}: created ${row.id}`).toBe(true)
      }
      const valueRowIds = new Set([...models.values()].flat(2).map(entry => entry.id))
      for (const [id, was] of before) {
        if (definitionSide(was)) continue
        const is = after.get(id)!
        const ignore = valueRowIds.has(id)
          ? {content: null, updated_at: null}
          : outcomes.has(id) ? {properties_json: null, updated_at: null} : {}
        expect({...is, ...ignore}, `${label}: row ${id}`).toEqual({...was, ...ignore})
      }
      for (const [id, outcome] of outcomes) {
        const rest = cellOf(before, id)
        delete rest[name]
        const expected = outcome.refused || outcome.cell === undefined
          ? rest : {...rest, [nextName]: outcome.cell}
        expect(cellOf(after, id), `${label}: cell of ${id}, from ${shown}`).toEqual(expected)
        const groups = valueGroups(after, id)
        const schema = schemaFor(to)
        expect(cellOf(after, id)[nextName], `${label}: cell of ${id} against its rows`)
          .toEqual(childContentsToEncodedPropertyValue(schema,
            unionValuesAcrossFieldRows(schema, groups).map(row => row.content), undefined))
        for (const row of groups.flat()) {
          expect([row.reference_target_id, row.is_field_form], `${label}: ${row.content} is no live reference`)
            .toEqual([null, null])
        }
        const rows = models.get(id)!
        models.set(id, rows.map((group, g) => group.map((entry, n) => {
          const row = groups[g][n]
          expect(row.id).toBe(entry.id)
          const value = unchanged ? entry.value : image(to, entry)
          const keepsText = unchanged || value === UNREADABLE || holdsAsWritten(to, entry)
          if (keepsText) expect(row.content, `${label}: text of ${id}`).toBe(entry.text)
          return {id: entry.id, text: row.content, value}
        })))
      }
      type = to
      name = nextName
      if (accepted > 1 && type.preset === spec.start.preset) coverage.returned++
      await awaitPublished(repo, name, type)
    }

    const post = await snapshot()
    for (const [label, step, expected] of [
      ['undo', () => repo.undo(), pre], ['redo', () => repo.redo(), post],
    ] as const) {
      for (let i = 0; i < accepted; i++) expect(await step(), `${label} ${i} acts`).toBe(true)
      expectReplayed(await snapshot(), expected, label)
    }
  } finally {
    await releaseTestRepos([repo])
  }
}

/** A case with these rows' texts, so every tier meets the shapes each rule is
 *  about whatever the seed draws. */
const fixed = (start: TypeSpec, to: TypeSpec, ...groups: string[][]): CaseSpec => ({
  start, back: false, prngSeed: 1,
  steps: [{to, rename: false, options: false}],
  consumers: [{route: 'rows', groups: groups.map(group => group.map(text => {
    const index = poolOf(start).findIndex(entry => entry.text === text)
    if (index < 0) throw new Error(`[test] ${start.preset} has no row reading ${text}`)
    return index
  }))}],
})
const type = (preset: PresetId, options: 0 | 1 = 0): TypeSpec => ({preset, options})
const CANARIES: Array<[string, 'accepted' | 'refused', CaseSpec]> = [
  ['drops the blank row above a number', 'accepted', fixed(type('optional-number'), type('number'), ['', '42'])],
  ['keeps the text a number was typed as', 'accepted', fixed(type('number'), type('string'), [' 7 '])],
  ['loses nothing in a cleared value', 'accepted', fixed(type('optional-number'), type('number'), [''])],
  ['keeps one member two field rows share', 'accepted',
    fixed(type('list'), type('string-list'), ['42', '"x"'], ['42'])],
  ['keeps a member repeated in one field row', 'accepted', fixed(type('string-list'), type('list'), ['42', '42'])],
  ['makes room for one member only', 'refused', fixed(type('string-list'), type('string'), ['42', '42'])],
  ['removes a choice still in use', 'refused', fixed(type('enum'), type('enum', 1), ['42'])],
  ['shows a conflicting row instead of the value', 'refused', fixed(type('string'), type('number'), ['x', '42'])],
  ['shows the blank row above a number', 'refused', fixed(type('number'), type('string'), ['', '42'])],
  ['shows an unread row instead of the member', 'refused', fixed(type('list'), type('string'), ['prose', '"x"'])],
  ['removes a choice not in use', 'accepted', fixed(type('enum'), type('enum', 1), ['x'])],
]

describe('re-typing a property definition', () => {
  it.each(CANARIES)('canary: %s (%s)', async (_, outcome, spec) => {
    const coverage: Coverage = {accepted: 0, refused: 0, changedType: 0, conflicting: 0, returned: 0}
    await guard.run(spec.prngSeed, () => runCase(spec, coverage))
    expect(coverage[outcome]).toBe(1)
  }, 20_000)

  it('carries every value or refuses whole, and undoes exactly', async () => {
    const coverage: Coverage = {accepted: 0, refused: 0, changedType: 0, conflicting: 0, returned: 0}
    await fc.assert(
      fc.asyncProperty(caseArb, spec => guard.run(spec.prngSeed, () => runCase(spec, coverage))),
      fuzzParams(35),
    )
    if (!isSmokeTier()) return
    for (const [shape, count] of Object.entries(coverage)) expect(count, `${shape} reached`).toBeGreaterThan(0)
  }, fuzzTestTimeout())
})

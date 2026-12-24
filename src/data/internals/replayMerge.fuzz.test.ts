// @vitest-environment node
/**
 * Fuzz suite for `replayMerge.ts`: which state an undo or redo drives a row to
 * when other writes have landed on the row since.
 *
 * A row is a set of independent PARTS: content (with its derived columns and
 * content references), position, the deleted flag, and each property key (with
 * the references projected from it). The generator picks, per part, who changed
 * it (the entry, a write since, both, or nobody) and builds three rows from
 * those picks:
 *
 *  - `side`    the entry's other side, i.e. the row as the entry left it;
 *  - `to`      `side` with the entry's parts changed;
 *  - `current` `side` with the later write's parts changed.
 *
 * What undo must do then follows from the picks alone, so the oracles never
 * diff two rows:
 *
 *  - some part was changed by both <=> `replayConflicts`, unless the entry
 *    changed the part's value and the later write only what is derived from it
 *    ({@link competes}): that write settles the entry's own;
 *  - otherwise every part the entry changed ends at `to`'s value and every
 *    other part at `current`'s (`replayTarget`). A part taken from the wrong
 *    row is a silent revert of somebody's write.
 *
 * Rows hold references in canonical order, as storage does, and the expected
 * order comes from this file's own comparator over `(sourceField, id, alias)`.
 */
import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { fuzzParams, fuzzTestTimeout, isSmokeTier } from '@/test/fuzz'
import { makeBlockData } from '@/data/test/factories'
import type { BlockData, BlockReference } from '@/data/api'
import { replayConflicts, replayTarget } from './replayMerge'

// ──── parts ────

type Writer = 'nobody' | 'entry' | 'since' | 'both'
type RowName = 'side' | 'to' | 'current'

interface ContentPart {
  content: string
  referenceTargetId: string | null
  isFieldForm: boolean
  refs: BlockReference[]
}
interface PositionPart { parentId: string | null; orderKey: string }
/** `null`: the row does not have the key. */
type KeyPart = {value: unknown; refs: BlockReference[]} | null

interface RowParts {
  content: ContentPart
  position: PositionPart
  deleted: boolean
  keys: Map<string, KeyPart>
}

const wrote = (writer: Writer, row: RowName): boolean =>
  (row === 'to' && (writer === 'entry' || writer === 'both'))
  || (row === 'current' && (writer === 'since' || writer === 'both'))

/** User-chosen property names: ordinary, integer-like (JS reorders those),
 *  prefix-related, and the ones that collide with `Object.prototype`. */
const KEY_POOL = [
  'status', 'agent:status', 'agent', '10', '2', '__proto__', 'constructor', 'toString', 'hasOwnProperty',
] as const

// ──── generators ────

/** How a writer changes a part. Every variant yields a value no other row
 *  holds, so a part taken from the wrong row always shows. */
interface ContentSpec {
  writer: Writer
  how: 'typing' | 'retarget' | 'target' | 'refs'
  /** What the write since does. */
  sinceHow: ContentSpec['how']
  baseRefs: number
  freshRefs: number
}
interface PositionSpec { writer: Writer; how: 'reparent' | 'reorder' | 'both'; atRoot: boolean }
interface KeySpec {
  key: string
  writer: Writer
  inSide: boolean
  how: 'value' | 'remove' | 'refs'
  sinceHow: KeySpec['how']
  shape: 'scalar' | 'object' | 'list' | 'null' | 'empty'
  baseRefs: number
  freshRefs: number
}
interface Case {
  content: ContentSpec
  position: PositionSpec
  deleted: {writer: Writer; inSide: boolean}
  keys: KeySpec[]
  /** The entry created the row: no other side is captured, and its undo left a
   *  tombstone. */
  created: boolean
  /** Rows list equal keys in different orders. */
  reorderKeys: boolean
}

const DERIVED_ONLY: ReadonlySet<ContentSpec['how'] | KeySpec['how']> = new Set(['target', 'refs'] as const)

/** Whether two writes to one part are a conflict. */
const competes = ({writer, how, sinceHow}: Pick<ContentSpec | KeySpec, 'writer' | 'how' | 'sinceHow'>): boolean =>
  writer === 'both' && (DERIVED_ONLY.has(how) || !DERIVED_ONLY.has(sinceHow))

/** The spec with the write since only settling what the entry's value names. */
const settledSince = <T extends ContentSpec | KeySpec>(spec: T, value: T['how']): T => competes(spec)
  ? {...spec, how: DERIVED_ONLY.has(spec.how) ? value : spec.how, sinceHow: 'refs'}
  : spec

const writersArb = (overlap: boolean): fc.Arbitrary<Writer> => overlap
  ? fc.constantFrom<Writer>('nobody', 'entry', 'since', 'both')
  : fc.constantFrom<Writer>('nobody', 'entry', 'since')

const caseArb = (overlap: boolean): fc.Arbitrary<Case> => {
  const writer = writersArb(overlap)
  const partWriter = writersArb(true)
  const contentHow = fc.constantFrom<ContentSpec['how']>('typing', 'retarget', 'target', 'refs')
  const keyHow = fc.constantFrom<KeySpec['how']>('value', 'remove', 'refs')
  const refCount = fc.nat({max: 2})
  return fc.record({
    content: fc.record({
      writer: partWriter, how: contentHow, sinceHow: contentHow, baseRefs: refCount, freshRefs: refCount,
    }).map(spec => overlap ? spec : settledSince(spec, 'typing')),
    position: fc.record({
      writer, how: fc.constantFrom<PositionSpec['how']>('reparent', 'reorder', 'both'), atRoot: fc.boolean(),
    }),
    deleted: fc.record({writer, inSide: fc.boolean()}),
    keys: fc.uniqueArray(fc.record({
      key: fc.constantFrom(...KEY_POOL),
      writer: partWriter,
      inSide: fc.boolean(),
      how: keyHow,
      sinceHow: keyHow,
      shape: fc.constantFrom<KeySpec['shape']>('scalar', 'object', 'list', 'null', 'empty'),
      baseRefs: refCount,
      freshRefs: refCount,
    }).map(asWritten).map(spec => overlap ? spec : settledSince(spec, 'value')), {selector: spec => spec.key, maxLength: 5}),
    created: fc.boolean(),
    reorderKeys: fc.boolean(),
  }).map(spec => spec.created ? asCreatedRow(spec, overlap) : spec)
}

/** A key both write is in the row by the time of the later write, and a write to
 *  a key the row lacks sets its value whatever it was meant to do. */
const asWritten = (spec: KeySpec): KeySpec => spec.writer === 'both' ? {...spec, inSide: true} : spec

/** A create's redo changes one part, the tombstone; a write since overlaps it
 *  only by reviving the row. */
const asCreatedRow = (spec: Case, overlap: boolean): Case => {
  const notEntry = (writer: Writer): Writer => writer === 'entry' ? 'nobody' : writer === 'both' ? 'since' : writer
  return {
    ...spec,
    content: {...spec.content, writer: notEntry(spec.content.writer)},
    position: {...spec.position, writer: notEntry(spec.position.writer)},
    deleted: {inSide: true, writer: overlap && spec.deleted.writer === 'both' ? 'both' : 'entry'},
    keys: spec.keys.map(key => ({...key, writer: notEntry(key.writer)})),
  }
}

// ──── building the three rows ────

/** `count` references no other row or field holds, descending by id so the
 *  row's canonical order never coincides with the order they are made in. */
const freshRefs = (row: RowName, count: number, sourceField?: string): BlockReference[] =>
  Array.from({length: count}, (_, i) => ({
    id: `${9 - i}-${row}`,
    alias: `alias-${row}`,
    ...(sourceField === undefined ? {} : {sourceField}),
  }))

const contentPart = (spec: ContentSpec, row: RowName): ContentPart => {
  const base: ContentPart = {
    content: 'text side', referenceTargetId: 'target-side', isFieldForm: false, refs: freshRefs('side', spec.baseRefs),
  }
  if (!wrote(spec.writer, row)) return base
  switch (row === 'current' ? spec.sinceHow : spec.how) {
    // Text that names the same blocks as before.
    case 'typing': return {...base, content: `text ${row}`, isFieldForm: true}
    case 'retarget': return {
      content: `text ${row}`,
      referenceTargetId: row === 'to' ? null : `target-${row}`,
      isFieldForm: true,
      refs: freshRefs(row, spec.freshRefs),
    }
    case 'target': return {...base, referenceTargetId: row === 'to' ? null : `target-${row}`}
    // Never empty, so it differs from an empty base too.
    case 'refs': return {...base, refs: freshRefs(row, spec.freshRefs + 1)}
  }
}

const positionPart = (spec: PositionSpec, row: RowName): PositionPart => {
  const base: PositionPart = {parentId: spec.atRoot ? null : 'parent-side', orderKey: 'a-side'}
  if (!wrote(spec.writer, row)) return base
  return {
    parentId: spec.how === 'reorder' ? base.parentId : `parent-${row}`,
    orderKey: spec.how === 'reparent' ? base.orderKey : `a-${row}`,
  }
}

/** `null` and `{}` are stored values distinct from an absent key. Each is used
 *  by one row's write only, so it stays unique to that row. */
const keyValue = (shape: KeySpec['shape'], row: RowName): unknown => {
  switch (shape) {
    case 'scalar': return `value ${row}`
    case 'object': return {row, nested: {row, constant: 1}}
    case 'list': return ['shared', row]
    case 'null': return row === 'current' ? null : `value ${row}`
    case 'empty': return row === 'to' ? {} : `value ${row}`
  }
}

const keyPart = (spec: KeySpec, row: RowName): KeyPart => {
  const base: KeyPart = spec.inSide
    ? {value: keyValue(spec.shape, 'side'), refs: freshRefs('side', spec.baseRefs, spec.key)}
    : null
  if (!wrote(spec.writer, row)) return base
  const how = row === 'current' ? spec.sinceHow : spec.how
  if (base === null || how === 'value') {
    return {value: keyValue(spec.shape, row), refs: freshRefs(row, spec.freshRefs, spec.key)}
  }
  if (how === 'remove') return null
  return {value: base.value, refs: freshRefs(row, spec.freshRefs + 1, spec.key)}
}

const partsOf = (spec: Case, row: RowName): RowParts => ({
  content: contentPart(spec.content, row),
  position: positionPart(spec.position, row),
  deleted: wrote(spec.deleted.writer, row) ? !spec.deleted.inSide : spec.deleted.inSide,
  keys: new Map(spec.keys.map(key => [key.key, keyPart(key, row)])),
})

/** Storage's canonical reference order. */
const canonicalOrder = (a: BlockReference, b: BlockReference): number => {
  const rank = (ref: BlockReference) => [ref.sourceField ?? '', ref.id, ref.alias]
  const [left, right] = [rank(a), rank(b)]
  const at = left.findIndex((value, i) => value !== right[i])
  return at === -1 ? 0 : left[at] < right[at] ? -1 : 1
}

/** A property bag as `JSON.parse` of a stored row yields it: every key,
 *  `__proto__` included, is an own property. */
const propertyBag = (entries: ReadonlyArray<readonly [string, unknown]>): Record<string, unknown> =>
  JSON.parse(`{${entries.map(([key, value]) => `${JSON.stringify(key)}:${JSON.stringify(value)}`).join(',')}}`) as Record<string, unknown>

const assemble = (parts: RowParts, reverseKeys = false): BlockData => {
  const present = [...parts.keys].flatMap(([key, part]) => part === null ? [] : [{key, part}])
  if (reverseKeys) present.reverse()
  return makeBlockData({
    id: 'row',
    workspaceId: 'ws',
    ...parts.position,
    content: parts.content.content,
    referenceTargetId: parts.content.referenceTargetId,
    isFieldForm: parts.content.isFieldForm,
    deleted: parts.deleted,
    properties: propertyBag(present.map(({key, part}) => [key, part.value])),
    references: [...parts.content.refs, ...present.flatMap(({part}) => part.refs)].sort(canonicalOrder),
  })
}

interface Rows { from: BlockData | null; to: BlockData; current: BlockData }

const rowsOf = (spec: Case): Rows => ({
  from: spec.created ? null : assemble(partsOf(spec, 'side')),
  to: assemble(partsOf(spec, 'to'), spec.reorderKeys),
  current: assemble(partsOf(spec, 'current')),
})

const writersOf = (spec: Case): Writer[] =>
  [spec.content.writer, spec.position.writer, spec.deleted.writer, ...spec.keys.map(key => key.writer)]

const conflicts = (spec: Case): boolean =>
  spec.position.writer === 'both' || spec.deleted.writer === 'both' || competes(spec.content) || spec.keys.some(competes)

/** What the replay should leave: the entry's parts from `to`, the rest from
 *  `current`. */
const expectedRow = (spec: Case): BlockData => {
  const to = partsOf(spec, 'to')
  const current = partsOf(spec, 'current')
  const pick = (writer: Writer): RowParts => writer === 'entry' || writer === 'both' ? to : current
  return assemble({
    content: pick(spec.content.writer).content,
    position: pick(spec.position.writer).position,
    deleted: pick(spec.deleted.writer).deleted,
    keys: new Map(spec.keys.map(({key, writer}) => [key, pick(writer).keys.get(key) ?? null])),
  })
}

/** The row as it is written to storage, property key order aside. Comparing
 *  text sees an own `__proto__` key, which a structural matcher may not. */
const stored = (row: BlockData): Record<string, unknown> => ({
  ...row,
  properties: Object.keys(row.properties).sort().map(key => [key, JSON.stringify(row.properties[key])]),
})

// ──── properties ────

describe('replayMerge (fuzz)', () => {
  it('reports a conflict exactly when one part was written both by the entry and since', () => {
    const seen = {conflict: 0, disjoint: 0, settled: 0}
    fc.assert(fc.property(caseArb(true), spec => {
      const {from, to, current} = rowsOf(spec)
      const conflict = conflicts(spec)
      seen[conflict ? 'conflict' : writersOf(spec).includes('both') ? 'settled' : 'disjoint']++
      expect(replayConflicts(current, from, to)).toBe(conflict)
    }), fuzzParams(1000))
    if (!isSmokeTier()) return
    expect(seen.conflict).toBeGreaterThan(0)
    expect(seen.disjoint).toBeGreaterThan(0)
    expect(seen.settled).toBeGreaterThan(0)
  }, fuzzTestTimeout())

  it('restores every part the entry changed and keeps every part written since', () => {
    let merged = 0
    fc.assert(fc.property(caseArb(false), spec => {
      const {from, to, current} = rowsOf(spec)
      const inputs = JSON.stringify([from, to, current])
      if (writersOf(spec).includes('entry') && writersOf(spec).includes('since')) merged++

      const target = replayTarget(current, from, to)

      expect(stored(target)).toEqual(stored(expectedRow(spec)))
      // The inputs are the undo entry's own snapshots and the row's cached
      // state: a replay that edits them corrupts the next undo or redo.
      expect(JSON.stringify([from, to, current])).toBe(inputs)
    }), fuzzParams(1500))
    if (!isSmokeTier()) return
    expect(merged).toBeGreaterThan(0)
  }, fuzzTestTimeout())

  it('restores the far side byte for byte when nothing touched the row since', () => {
    fc.assert(fc.property(caseArb(false), spec => {
      const settle = (writer: Writer): Writer => writer === 'since' ? 'nobody' : writer === 'both' ? 'entry' : writer
      const untouched: Case = {
        ...spec,
        content: {...spec.content, writer: settle(spec.content.writer)},
        position: {...spec.position, writer: settle(spec.position.writer)},
        deleted: spec.created ? {inSide: true, writer: 'entry'} : {...spec.deleted, writer: settle(spec.deleted.writer)},
        keys: spec.keys.map(key => ({...key, writer: settle(key.writer)})),
      }
      const {from, to, current} = rowsOf(untouched)
      expect(JSON.stringify(replayTarget(current, from, to))).toBe(JSON.stringify(to))
    }), fuzzParams(500))
  }, fuzzTestTimeout())
})

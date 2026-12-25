/**
 * Field-level undo/redo: which state an undo or redo drives a row to.
 *
 * An undo entry holds one tx's `(before, after)` per row. Replaying it
 * restores only the parts of each row that tx CHANGED, onto the row as it is
 * now — so a write that never entered this undo stack (a background agent's
 * bookkeeping, another device's synced edit) survives an undo of an unrelated
 * part of the same row.
 *
 * Only when no part was written both by the entry and since
 * ({@link replayConflicts}). Parts an invariant couples — a page's title and
 * its aliases, a property's cell and its field/value rows — are written in one
 * tx by the processor that keeps them in sync, and replay skips processors, so
 * merging one without the other would split them. A write since that touched
 * either side of such a pair overlaps the entry there; such an entry restores
 * its far side whole instead, consistent and over the later write.
 *
 * Not in a child-backed workspace: a property (a page's aliases included) is
 * its rows there, which the replay restores part by part like any other, and
 * the cells follow them (`reprojectOwnersAfterReplay`).
 */
import { isEqual } from 'lodash-es'
import { normalizeReferences, type BlockData, type BlockReference } from '@/data/api'
import { storedPropertyValue } from '@/data/rowProperty'
import { jsonValuesEqual } from './jsonCanonical'

/** How a part that holds a value and what is derived from it differs. `derived`
 *  means the value itself is equal: only what a processor computes from it, and
 *  may write in a later transaction than the value, is not. */
type Change = 'value' | 'derived'

/** What differs between two states of one row, part by part. */
interface ChangedParts {
  /** The text; derived from it, `referenceTargetId`, `isFieldForm` and the
   *  references with no `sourceField`. */
  content: Change | null
  /** `parentId` + `orderKey`. */
  position: boolean
  deleted: boolean
  /** The property keys that differ; derived from a key's value, its projected
   *  references (`sourceField` = the key). */
  keys: Map<string, Change>
}

const contentRefs = (row: BlockData): BlockReference[] =>
  row.references.filter(ref => !ref.sourceField)

const fieldRefs = (row: BlockData, key: string): BlockReference[] =>
  row.references.filter(ref => ref.sourceField === key)

const changedContent = (a: BlockData, b: BlockData): Change | null => {
  if (a.content !== b.content) return 'value'
  const sameDerived = (a.referenceTargetId ?? null) === (b.referenceTargetId ?? null)
    && isEqual(contentRefs(a), contentRefs(b))
  return sameDerived ? null : 'derived'
}

const changedKey = (a: BlockData, b: BlockData, key: string): Change | null => {
  if (!jsonValuesEqual(storedPropertyValue(a.properties, key), storedPropertyValue(b.properties, key))) return 'value'
  return isEqual(fieldRefs(a, key), fieldRefs(b, key)) ? null : 'derived'
}

const changedParts = (a: BlockData, b: BlockData): ChangedParts => {
  const keys = new Map<string, Change>()
  for (const key of new Set([...Object.keys(a.properties), ...Object.keys(b.properties)])) {
    const change = changedKey(a, b, key)
    if (change !== null) keys.set(key, change)
  }
  return {
    content: changedContent(a, b),
    position: a.parentId !== b.parentId || a.orderKey !== b.orderKey,
    deleted: a.deleted !== b.deleted,
    keys,
  }
}

const noneChanged = (parts: ChangedParts): boolean =>
  !parts.content && !parts.position && !parts.deleted && parts.keys.size === 0

/** Whether a write since competes with the entry for one part. Settling what
 *  is derived from the value the entry wrote does not: an entry holds the row
 *  as its tx committed it, before a post-commit processor wrote the references
 *  that follow from it. */
const competes = (entry: Change | null | undefined, since: Change | null | undefined): boolean =>
  !!entry && !!since && !(entry === 'value' && since === 'derived')

const overlap = (entry: ChangedParts, since: ChangedParts): boolean =>
  competes(entry.content, since.content)
  || (entry.position && since.position) || (entry.deleted && since.deleted)
  || [...entry.keys].some(([key, change]) => competes(change, since.keys.get(key)))

/** The state the entry left the row in, seen from `to`'s side. A created
 *  row's undo only tombstones it, so its redo starts from that tombstone. */
const entrySide = (from: BlockData | null, to: BlockData): BlockData => from ?? {...to, deleted: true}

/** Whether anything wrote the row since the entry left it, what is derived from
 *  its text included. */
export const changedSince = (current: BlockData, from: BlockData | null, to: BlockData | null): boolean => {
  const side = to === null ? from : entrySide(from, to)
  return side !== null && !noneChanged(changedParts(side, current))
}

/** Whether a write since the entry left the row (`current`) touched a part
 *  the entry changed between `from` and `to`. */
export const replayConflicts = (current: BlockData, from: BlockData | null, to: BlockData): boolean => {
  const side = entrySide(from, to)
  return overlap(changedParts(side, to), changedParts(side, current))
}

/** The row state replaying one entry's side `to` should leave, given the row
 *  as it is now (`current`) and the entry's other side (`from`). Only for an
 *  entry with no {@link replayConflicts}. Engine metadata (`updatedAt`,
 *  `updatedBy`, …) is the caller's to stamp. */
export const replayTarget = (current: BlockData, from: BlockData | null, to: BlockData): BlockData => {
  const side = entrySide(from, to)
  // Nothing has touched the row since the entry left it: restore the far side
  // exactly, property key order included.
  if (noneChanged(changedParts(side, current))) return to

  const changed = changedParts(side, to)
  const merged: BlockData = {...current, properties: {...current.properties}}
  if (changed.content) {
    merged.content = to.content
    merged.referenceTargetId = to.referenceTargetId ?? null
    merged.isFieldForm = to.isFieldForm
  }
  if (changed.position) {
    merged.parentId = to.parentId
    merged.orderKey = to.orderKey
  }
  if (changed.deleted) merged.deleted = to.deleted
  for (const key of changed.keys.keys()) {
    // A computed key defines an own property; assigning one named `__proto__`
    // would set the prototype and drop the value.
    if (Object.hasOwn(to.properties, key)) merged.properties = {...merged.properties, [key]: to.properties[key]}
    else delete merged.properties[key]
  }

  // Canonical order, as every stored row holds it: replay skips the
  // processors that would normalize it, and a receiving client rejects
  // non-canonical references.
  merged.references = normalizeReferences([
    ...(changed.content ? contentRefs(to) : contentRefs(current)),
    ...current.references.filter(ref => ref.sourceField && !changed.keys.has(ref.sourceField)),
    ...to.references.filter(ref => ref.sourceField && changed.keys.has(ref.sourceField)),
  ])
  return merged
}

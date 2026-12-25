/**
 * Order-key helpers (spec §4.1, §16.12).
 *
 * Backed by `fractional-indexing-jittered`'s base62 character set. Two
 * concurrent clients inserting between the same neighbors will most
 * likely compute distinct keys (jitter); residual collisions resolve
 * via the `(order_key, id)` secondary sort the SUBTREE_SQL CTE +
 * `idx_blocks_parent_order` index both rely on.
 *
 * Why base62 + this lib over plain `fractional-indexing`:
 *   - Jittering reduces collision rate at no measurable cost.
 *   - Base62 (`0-9A-Za-z`) is alphanumeric, so order-keys can't contain
 *     the `!` (0x21) separator the path-encoding CTE uses (§11.1).
 *   - All base62 chars sort lex-greater than `!`, so `<order_key>!hex(id)/`
 *     gives the right sibling order for prefix-related keys (e.g. `a` vs
 *     `aa`) — see the v4.25 separator analysis in §11.1 of the spec.
 *
 * `null` values mean "no neighbor on this side" — i.e. the new key
 * goes at the start or end of the list.
 *
 * A caller may write its own fixed key, as a daily note's date is, when it
 * holds no letter: every library key starts with one, and letters sort after
 * digits and `-`, so all fixed keys come before all library keys. A block
 * placed among them is keyed `<fixed key above it><library key>`, which sorts
 * after that key and before the next. Two fixed keys in one list must not be
 * prefixes of each other.
 */

import {
  generateNKeysBetween,
  generateJitteredKeyBetween,
  generateNJitteredKeysBetween,
} from 'fractional-indexing-jittered'

/** What a block placed above every fixed key is keyed under: it sorts before
 *  all of them, later ones included. */
const ABOVE_FIXED_KEYS = '-'

/** `key` as the fixed key it was placed under (`''` for a library key) and the
 *  library key after it (`null` for a fixed key itself). */
const splitFixedKey = (key: string): {fixed: string; library: string | null} => {
  const at = key.search(/[A-Za-z]/)
  return at === -1 ? {fixed: key, library: null} : {fixed: key.slice(0, at), library: key.slice(at)}
}

/** {@link keysBetween} when a bound is, or was placed under, a fixed key. */
const keysAmongFixed = (lower: string | null, upper: string | null, n: number): string[] => {
  const above = lower === null ? null : splitFixedKey(lower)
  const below = upper === null ? null : splitFixedKey(upper)
  let keys: string[]
  if (!below?.fixed) {
    // Past the last fixed key: among the library keys, or at the end.
    keys = generateNJitteredKeysBetween(above?.fixed ? null : lower, upper, n)
  } else {
    const fixed = above?.fixed ?? (below.library === null ? ABOVE_FIXED_KEYS : below.fixed)
    const until = fixed === below.fixed ? below.library : null
    keys = generateNJitteredKeysBetween(above?.library ?? null, until, n).map(key => fixed + key)
  }
  if (keys.some(key => (lower !== null && key <= lower) || (upper !== null && key >= upper))) {
    throw new Error(`no order key fits between ${lower} and ${upper}`)
  }
  return keys
}

const hasFixedPart = (key: string | null): boolean => key !== null && !/^[A-Za-z]/.test(key)

/** A new key strictly between `lower` and `upper`. Pass `null` for the
 *  end of the list.
 *    keyBetween(null, null)  → first key when there are no siblings
 *    keyBetween(null, 'A0')  → before A0
 *    keyBetween('A0', null)  → after A0
 *    keyBetween('A0', 'A1')  → strictly between A0 and A1
 */
export const keyBetween = (
  lower: string | null,
  upper: string | null,
): string => hasFixedPart(lower) || hasFixedPart(upper)
  ? keysAmongFixed(lower, upper, 1)[0]!
  : generateJitteredKeyBetween(lower, upper)

/** N new keys strictly between `lower` and `upper`. Returned in
 *  ascending order; safe to insert as a contiguous run of siblings. */
export const keysBetween = (
  lower: string | null,
  upper: string | null,
  n: number,
): string[] => hasFixedPart(lower) || hasFixedPart(upper)
  ? keysAmongFixed(lower, upper, n)
  : generateNJitteredKeysBetween(lower, upper, n)

/** Stable initial keys for a batch of siblings, independent of per-insert jitter. */
export const originalSiblingKeys = (count: number): string[] =>
  generateNKeysBetween(null, null, count)

/** First key — for an empty sibling list, or to put a new row at the
 *  very start. */
export const keyAtStart = (firstExisting: string | null = null): string =>
  keyBetween(null, firstExisting)

/** Last key — for an empty sibling list, or to put a new row at the
 *  very end. */
export const keyAtEnd = (lastExisting: string | null = null): string =>
  keyBetween(lastExisting, null)

/** Whether sibling `a` sorts before sibling `b` in every children query's
 *  `(order_key, id)` order. Plain `<` agrees with SQLite's BINARY collation
 *  on the ASCII keys and ids the app mints. */
export const siblingPrecedes = (
  a: {readonly orderKey: string; readonly id: string},
  b: {readonly orderKey: string; readonly id: string},
): boolean => a.orderKey < b.orderKey || (a.orderKey === b.orderKey && a.id < b.id)

/** Where `row`, which `siblings` (in order) leaves out, sits among them: the
 *  index of the first sibling it sorts before, else `siblings.length`. A
 *  sibling not known (`null`) is passed over. */
export const unlistedIndexAmong = (
  siblings: readonly ({readonly orderKey: string; readonly id: string} | null | undefined)[],
  row: {readonly orderKey: string; readonly id: string},
): number => {
  const at = siblings.findIndex(sibling => !!sibling && siblingPrecedes(row, sibling))
  return at === -1 ? siblings.length : at
}

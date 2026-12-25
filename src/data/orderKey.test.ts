// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  keyAtEnd,
  keyAtStart,
  keyBetween,
  keysBetween,
  originalSiblingKeys,
} from './orderKey'

describe('orderKey helpers', () => {
  it('keyBetween(null, null) yields a key that sorts deterministically (start of empty list)', () => {
    const k = keyBetween(null, null)
    expect(typeof k).toBe('string')
    expect(k.length).toBeGreaterThan(0)
  })

  it('keyBetween(null, x) sorts before x', () => {
    const x = keyBetween(null, null)
    const before = keyBetween(null, x)
    expect(before < x).toBe(true)
  })

  it('keyBetween(x, null) sorts after x', () => {
    const x = keyBetween(null, null)
    const after = keyBetween(x, null)
    expect(after > x).toBe(true)
  })

  it('keyBetween(a, b) yields a key strictly between a and b', () => {
    const a = keyBetween(null, null)
    const b = keyBetween(a, null)
    expect(a < b).toBe(true)  // sanity
    const mid = keyBetween(a, b)
    expect(a < mid && mid < b).toBe(true)
  })

  it('keysBetween emits ascending keys all between the bounds', () => {
    const a = keyBetween(null, null)
    const b = keyBetween(a, null)
    const middle = keysBetween(a, b, 5)
    expect(middle).toHaveLength(5)
    const full = [a, ...middle, b]
    for (let i = 1; i < full.length; i++) {
      expect(full[i - 1] < full[i]).toBe(true)
    }
  })

  it('originalSiblingKeys is repeatable and returns strictly ordered keys', () => {
    const first = originalSiblingKeys(8)
    const second = originalSiblingKeys(8)

    expect(second).toEqual(first)
    expect(first).toHaveLength(8)
    for (let i = 1; i < first.length; i++) {
      expect(first[i - 1] < first[i]).toBe(true)
    }
  })

  it('original sibling keys remain valid bounds for inserting between siblings', () => {
    const [lower, upper] = originalSiblingKeys(2)
    const inserted = keyBetween(lower, upper)

    expect(lower < inserted && inserted < upper).toBe(true)
  })

  it('keyAtStart / keyAtEnd surround a singleton sibling', () => {
    const sole = keyBetween(null, null)
    const first = keyAtStart(sole)
    const last = keyAtEnd(sole)
    expect(first < sole).toBe(true)
    expect(sole < last).toBe(true)
  })

  it('only emits base62 chars (no `!`, no path-encoding-breaking characters)', () => {
    // The path encoding in §11.1 uses `!` (0x21) as in-segment separator;
    // order_keys must stay in [0-9A-Za-z] so they cannot collide with it.
    const samples: string[] = []
    let cur: string | null = null
    for (let i = 0; i < 50; i++) {
      const next: string = keyBetween(cur, null)
      samples.push(next)
      cur = next
    }
    for (const k of samples) expect(k).toMatch(/^[0-9A-Za-z]+$/)
  })

  describe('beside fixed keys, which are written by their owner', () => {
    const newer = '7973-06-20'
    const older = '7973-06-21'

    it.each([
      ['above the first', null, newer],
      ['between two', newer, older],
      ['below the last', older, null],
      ['below the last and before an ordinary key', older, 'a0'],
    ])('places a run %s', (_, lower, upper) => {
      const run = [lower, ...keysBetween(lower, upper, 3), upper].filter(key => key !== null)
      expect(run).toEqual([...new Set(run)].toSorted())
    })

    it('keeps inserting at both ends of a run without growing the keys', () => {
      let [first, last] = [keyBetween(newer, older), keyBetween(newer, older)].toSorted() as [string, string]
      for (let i = 0; i < 50; i++) {
        const [before, after] = [keyBetween(newer, first), keyBetween(last, older)]
        expect([newer, before, first].toSorted()).toEqual([newer, before, first])
        expect([last, after, older].toSorted()).toEqual([last, after, older])
        ;[first, last] = [before, after]
      }
      expect(Math.max(first.length, last.length)).toBeLessThan(newer.length + 12)
    })

    it('a fixed key added later goes below a block already placed above it', () => {
      expect(keyBetween('7973-06-19', older) < newer).toBe(true)
      expect(keyBetween(null, older) < newer).toBe(true)
    })

    it('fits between blocks of two fixed keys when the lower one has left the list', () => {
      const [lower, upper] = [`${newer}a5`, `${older}a0`]
      const key = keyBetween(lower, upper)
      expect([lower, key, upper].toSorted()).toEqual([lower, key, upper])
      expect(key.startsWith(newer)).toBe(true)
    })

    it('refuses bounds out of order rather than answering with a key outside them', () => {
      expect(() => keyBetween(older, newer)).toThrow(/no order key fits/)
      expect(() => keyBetween('a0', newer)).toThrow()
      expect(() => keyBetween(older, older)).toThrow()
    })
  })

  it('jittering reduces collisions: 100 concurrent inserts at the same slot collide rarely', () => {
    const a = keyBetween(null, null)
    const b = keyBetween(a, null)
    const collisions = new Map<string, number>()
    for (let i = 0; i < 100; i++) {
      const k = keyBetween(a, b)
      collisions.set(k, (collisions.get(k) ?? 0) + 1)
    }
    // With jittering enabled, the vast majority of these 100 should be
    // distinct. We allow some duplicates (the residue the (order_key, id)
    // tiebreak handles) but at least 80% of inserts should produce
    // unique keys.
    expect(collisions.size).toBeGreaterThanOrEqual(80)
  })
})

// @vitest-environment node
/**
 * Fuzz suite for vim link-hint letters and labels.
 *
 * `hintLetters` promises that a hint never takes a key a shortcut needs. The
 * oracle is the matcher the dispatcher itself runs, tinykeys'
 * `matchKeybindingPress`, asked about every letter under every modifier
 * combination.
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { matchKeybindingPress, parseKeybinding } from 'tinykeys'
import { ActionContextTypes, type ActionConfig } from '@/shortcuts/types.js'
import { fuzzParams, fuzzTestTimeout, isSmokeTier } from '@/test/fuzz'
import { boundPresses, hintLabels, hintLetters } from './model.ts'

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz'.split('')
const MODIFIERS = ['Shift', 'Meta', 'Alt', 'Control'] as const

/** Few letters, so bindings collide on the same one often. */
const letterArb = fc.constantFrom('a', 'b', 'c', 'd', 'q', 'z')

const keyArb: fc.Arbitrary<string> = fc.oneof(
  letterArb,
  letterArb.map(l => l.toUpperCase()),
  letterArb.map(l => `Key${l.toUpperCase()}`),
  fc.tuple(letterArb, letterArb).map(([a, b]) => `(${a}|${b})`),
  fc.tuple(letterArb, letterArb).map(([a, b]) => `(Key${a.toUpperCase()}|${b})`),
  fc.constantFrom('([a-c])', '(Key[QZ])', '([a-z])', '([[a-d]--[b]])', '(Digit\\d)'),
  fc.constantFrom('Escape', 'Enter', 'Space', 'Semicolon', '/', 'ArrowDown'),
)

const modifierArb = fc.constantFrom('', '', 'Shift+', 'Control+', 'Alt+', '$mod+', '[Shift]+', 'Control+Shift+')

const pressArb = fc.tuple(modifierArb, keyArb).map(([mods, key]) => mods + key)

const chordArb = fc.array(pressArb, {minLength: 1, maxLength: 3}).map(presses => presses.join(' '))

const contextArb = fc.constantFrom(ActionContextTypes.NORMAL_MODE, ActionContextTypes.GLOBAL)

const actionsArb: fc.Arbitrary<ActionConfig[]> = fc.array(
  fc.record({
    context: contextArb,
    keys: fc.oneof(chordArb, fc.array(chordArb, {minLength: 1, maxLength: 2})),
    unbound: fc.integer({min: 0, max: 9}).map(n => n === 0),
  }).map(({context, keys, unbound}) => ({
    id: 'fuzz',
    description: 'fuzz',
    context,
    handler: () => {},
    ...(unbound ? {} : {defaultBinding: {keys}}),
  }) as ActionConfig),
  {maxLength: 6},
)

const installableArb = fc.subarray([ActionContextTypes.NORMAL_MODE, ActionContextTypes.GLOBAL], {minLength: 1})
  .map(contexts => new Set(contexts))

/** A keydown for `letter` with exactly `held` down. */
const keydown = (letter: string, held: readonly string[]) => ({
  key: held.includes('Shift') ? letter.toUpperCase() : letter,
  code: `Key${letter.toUpperCase()}`,
  getModifierState: (modifier: string) => held.includes(modifier),
}) as unknown as KeyboardEvent

const COMBOS: readonly (readonly string[])[] = Array.from({length: 16}, (_, mask) =>
  MODIFIERS.filter((_modifier, bit) => mask & (1 << bit)))

/** The presses of every installable binding, with what the generator wrote
 *  about each: whether a modifier tells it from a plain hint press, and
 *  whether it opens its chord. */
const writtenPresses = (actions: readonly ActionConfig[], installable: ReadonlySet<string>) =>
  actions
    .filter(a => installable.has(a.context) && a.defaultBinding)
    .flatMap(a => [a.defaultBinding!.keys].flat())
    .flatMap(chord => chord.split(' ').map((written, index) => ({
      press: parseKeybinding(written)[0]!,
      shareable: index === 0 && /^(Shift|Control|Alt|\$mod)\+/.test(written),
    })))

describe('hintLetters', () => {
  it('leaves every bound press the letter it needs', () => {
    const reached = {reserved: 0, shared: 0, free: 0, byRegex: 0}
    fc.assert(
      fc.property(actionsArb, installableArb, (actions, installable) => {
        const written = writtenPresses(actions, installable)
        const letters = hintLetters(boundPresses(actions, installable))

        const matching = (letter: string) => written.filter(({press}) =>
          COMBOS.some(held => matchKeybindingPress(keydown(letter, held), press)))
        const unused = ALPHABET.filter(l => matching(l).length === 0)
        const shared = ALPHABET.filter(l => !unused.includes(l) && matching(l).every(p => p.shareable))
        expect(letters).toBe([...unused, ...shared].join(''))
        // The promise itself: a plain hint press fires nothing.
        for (const letter of letters) {
          expect(written.filter(({press}) => matchKeybindingPress(keydown(letter, []), press))).toEqual([])
        }

        reached.free += unused.length
        reached.shared += shared.length
        reached.reserved += ALPHABET.length - unused.length - shared.length
        if (written.some(({press}) => press[2] instanceof RegExp)) reached.byRegex++
      }),
      fuzzParams(300),
    )
    if (!isSmokeTier()) return
    for (const [shape, count] of Object.entries(reached)) {
      expect(count, `never reached: ${shape}`).toBeGreaterThan(0)
    }
  }, fuzzTestTimeout())
})

describe('hintLabels', () => {
  it('gives each link its own label, none a prefix of another, as short as possible', () => {
    fc.assert(
      fc.property(
        fc.shuffledSubarray(ALPHABET, {minLength: 2}).map(letters => letters.join('')),
        fc.integer({min: 0, max: 800}),
        (letters, count) => {
          const labels = hintLabels(letters, count)
          expect(labels.length).toBe(count)
          expect(new Set(labels).size).toBe(count)
          if (!count) return
          const width = labels[0]!.length
          expect(labels.every(l => l.length === width && [...l].every(c => letters.includes(c)))).toBe(true)
          expect(letters.length ** width).toBeGreaterThanOrEqual(count)
          if (width > 1) expect(letters.length ** (width - 1)).toBeLessThan(count)
        },
      ),
      fuzzParams(200),
    )
  }, fuzzTestTimeout())

  it('labels only as many links as letters when one letter cannot spell a second width', () => {
    fc.assert(
      fc.property(fc.constantFrom('', ...ALPHABET), fc.integer({min: 0, max: 9}), (letter, count) => {
        expect(hintLabels(letter, count)).toEqual(letter && count ? [letter] : [])
      }),
      fuzzParams(50),
    )
  }, fuzzTestTimeout())
})

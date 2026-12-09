/** Characters that hide or reorder what a reader sees: controls, format characters
 *  (bidi controls, zero-width, tags), surrogates, private-use and unassigned code
 *  points, line/paragraph separators, and the invisible fillers and variation
 *  selectors that no general category covers. */
const HIDDEN_CLASS = String.raw`\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\u034F\u115F\u1160\u3164\uFFA0\uFE00-\uFE0F\u{E0100}-\u{E01EF}`

/** Newline and tab are left alone: text wraps on them, and an editor renders both itself.
 *  The same pattern serves CodeMirror's `addSpecialChars`, which takes its source only. */
// eslint-disable-next-line no-misleading-character-class -- variation selectors are matched on their own, deliberately
export const HIDDEN_CHARACTER = new RegExp(`(?![\\n\\t])[${HIDDEN_CLASS}]`, 'gu')

export const hiddenCharacterLabel = (codePoint: number): string =>
  `⟨U+${codePoint.toString(16).toUpperCase().padStart(4, '0')}⟩`

export const revealHiddenCharacters = (text: string): string =>
  text.replace(HIDDEN_CHARACTER, char => hiddenCharacterLabel(char.codePointAt(0)!))

/** Where a `[[` or `((` reference being typed starts and ends. Import-free, so
 *  `triggerMatch.ts` can use it. */

export type ReferenceBracket = '[' | '('

interface OpenReference {
  /** Just after the opener. */
  from: number
  /** The text from `from` to the caret. */
  query: string
  /** Where the reference's own closer starts, if it has one. */
  closer: number | null
}

/** `[[` pairs up from the left, as the wikilink parser reads it: in `[[[x`
 *  the name is `[x`. A block ref's id holds no parenthesis, so there the pair
 *  nearest the caret opens it: `[label](((id)))`. */
const lastOpener = (before: string, bracket: ReferenceBracket): number =>
  bracket === '['
    ? [...before.matchAll(/\[\[/g)].at(-1)?.index ?? -1
    : before.lastIndexOf('((')

/** The closer after `pos`, given `unclosed` single brackets in the query.
 *
 *  Null when another opener comes first, or when the closing brackets only
 *  balance ones opened after `pos` (`a[b[0]]`): that text is not known to be
 *  part of the reference, and a completion replaces everything up to the closer. */
const closerAfter = (
  text: string, pos: number, open: ReferenceBracket, unclosed: number,
): number | null => {
  const close = open === '[' ? ']' : ')'
  let openedAfter = 0
  for (let i = pos; i < text.length; i++) {
    if (text[i] === open) {
      if (text[i + 1] === open) return null
      openedAfter++
    } else if (text[i] === close) {
      if (openedAfter > 0) {
        openedAfter--
      } else if (text[i + 1] !== close) {
        unclosed = Math.max(0, unclosed - 1)
      } else {
        let runEnd = i
        while (text[runEnd] === close) runEnd++
        // `[[Book of [x]]]`: the name takes the brackets it opened, unless
        // that leaves too few for the closer. The wikilink parser's rule,
        // less its allowance for enclosing links.
        return runEnd - i >= unclosed + 2 ? i + unclosed : i
      }
    }
  }
  return null
}

/** The `[[` or `((` reference being typed at `pos` in `text`, a single line. */
export const openReferenceAt = (
  text: string, pos: number, bracket: ReferenceBracket,
): OpenReference | null => {
  const opener = lastOpener(text.slice(0, pos), bracket)
  if (opener < 0) return null
  const from = opener + 2
  const query = text.slice(from, pos)
  if (query.includes(bracket === '[' ? ']' : ')')) return null
  return {from, query, closer: closerAfter(text, pos, bracket, query.split(bracket).length - 1)}
}

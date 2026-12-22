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

const CLOSE = {'[': ']', '(': ')'} as const

/** How many brackets in `text` pair with nothing in it. */
const unpaired = (text: string, open: ReferenceBracket): {opened: number; closed: number} => {
  let opened = 0
  let closed = 0
  for (const char of text) {
    if (char === open) opened++
    else if (char !== CLOSE[open]) continue
    else if (opened > 0) opened--
    else closed++
  }
  return {opened, closed}
}

/** The closer of the reference whose query is `text.slice(from, pos)`: the first
 *  run of two or more closing brackets, less those that close other brackets.
 *
 *  Null when that run may not be the reference's own, since a completion replaces
 *  the text up to it: another opener comes first, or the run is taken up by
 *  brackets opened after `pos` (`a[b[0]]`) or, for `((`, around the reference
 *  (`f(g(((foo|x))`). A stray closer in prose is still taken for its own:
 *  `((foo| great :))` reads just like `((Jane Aus|en))`. */
const closerOf = (
  text: string, from: number, pos: number, open: ReferenceBracket,
): number | null => {
  let unclosed = unpaired(text.slice(from, pos), open).opened
  let openedAfter = 0
  for (let i = pos; i < text.length; i++) {
    if (text[i] === open) {
      if (text[i + 1] === open) return null
      openedAfter++
      continue
    }
    let run = 0
    while (text[i + run] === CLOSE[open]) run++
    if (run === 1) {
      if (openedAfter > 0) openedAfter--
      else unclosed = Math.max(0, unclosed - 1)
    } else if (run > 1) {
      const at = i + openedAfter
      let ours = run - openedAfter
      // Parentheses around a block ref are prose, and theirs to close first.
      if (open === '(') {
        const enclosing = unpaired(text.slice(0, from - 2), open).opened
        ours = Math.min(ours, unpaired(text.slice(at), open).closed - enclosing)
      }
      if (ours < 2 && text.slice(pos, at).trim()) return null
      // `[[Book of [x]]]`: the name takes the brackets it opened, unless that
      // leaves too few for the closer. The wikilink parser's rule, less its
      // allowance for enclosing links.
      return ours >= unclosed + 2 ? at + unclosed : at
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
  if (query.includes(CLOSE[bracket])) return null
  return {from, query, closer: closerOf(text, from, pos, bracket)}
}

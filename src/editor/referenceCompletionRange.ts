import type {CompletionContext} from '@codemirror/autocomplete'
import {completionQueryEnd} from '@/utils/codemirrorCompletion'
import {referenceTargetTypes} from './referenceTargetTypes'

type ReferenceBracket = '[' | '('

export interface OpenReference {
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
        // that leaves too few for the closer. The wikilink parser's rule.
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

export interface ReferenceCompletionRange {
  /** What an accepted completion replaces: up to the reference's own closer,
   *  or to the caret when it has none. */
  from: number
  to: number
  query: string
  /** Whether a closer already follows `to`. */
  closed: boolean
  /** Whether the query is all the reference holds. */
  queryIsWhole: boolean
  /** The types an edited reference property accepts. Empty when it takes any,
   *  or when the reference is not the property's whole value. */
  targetTypes: readonly string[]
}

export const referenceCompletionRange = (
  context: CompletionContext, bracket: ReferenceBracket,
): ReferenceCompletionRange | null => {
  const {doc} = context.state
  const pos = completionQueryEnd(context)
  const line = doc.lineAt(pos)
  const reference = openReferenceAt(line.text, pos - line.from, bracket)
  if (!reference) return null

  const closed = reference.closer !== null
  const from = line.from + reference.from
  const to = reference.closer === null ? pos : line.from + reference.closer
  const outside = doc.sliceString(0, from - 2) + doc.sliceString(closed ? to + 2 : to)
  return {
    from,
    to,
    query: reference.query,
    closed,
    queryIsWhole: closed && to === pos,
    targetTypes: outside.trim() ? [] : context.state.facet(referenceTargetTypes),
  }
}

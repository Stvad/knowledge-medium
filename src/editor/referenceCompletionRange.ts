import type {CompletionContext} from '@codemirror/autocomplete'
import {completionQueryEnd} from '@/utils/codemirrorCompletion'
import {openReferenceAt, type ReferenceBracket} from './openReference'
import {referenceTargetTypes} from './referenceTargetTypes'

interface ReferenceCompletionRange {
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

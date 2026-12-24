/**
 * CodeMirror completion source for `((` block-ref syntax. Triggers when the
 * cursor is inside `((<filter>` and surfaces blocks whose content matches.
 * Picking a candidate inserts `<block-id>))` after the existing `((`.
 *
 * Companion to backlinkAutocomplete.ts — searches by content instead of alias
 * because block refs target arbitrary blocks, not aliased pages.
 */

import { CompletionContext, CompletionResult } from '@codemirror/autocomplete'
import { acceptCompletionInsert } from '@/editor/contentFlush.js'
import { referenceCompletionRange } from '@/editor/referenceCompletionRange.js'

export interface BlockSearchHit {
  id: string
  content: string
}

export interface BlockrefAutocompleteOptions {
  searchBlocks: (filter: string, targetTypes: readonly string[]) => Promise<BlockSearchHit[]>
}

const stripWhitespace = (s: string) => s.replace(/\s+/g, ' ').trim()

export function blockrefCompletionSource(options: BlockrefAutocompleteOptions) {
  return async (context: CompletionContext): Promise<CompletionResult | null> => {
    const range = referenceCompletionRange(context, '(')
    if (!range) return null
    const {from, to, query, closed, targetTypes} = range
    if (query.length === 0 && !context.explicit && targetTypes.length === 0) return null

    const hits = await options.searchBlocks(query, targetTypes)
    if (hits.length === 0) return null

    return {
      from,
      to,
      filter: false,
      options: hits.map(hit => {
        const label = stripWhitespace(hit.content) || hit.id
        return {
          label,
          // The literal block id is what actually gets inserted; we surface
          // the content as the user-facing label since UUIDs are unreadable.
          // The cursor lands after '))', whether inserted or already there.
          apply: (view, _, from, to) => acceptCompletionInsert(
            view,
            {from, to, insert: closed ? hit.id : `${hit.id}))`},
            from + hit.id.length + 2,
          ),
          type: 'variable',
        }
      }),
    }
  }
}

import type { BlockData } from '@/data/api'
import { PAGE_TYPE } from '@/data/blockTypes.js'
import { getBlockTypes } from '@/data/properties.js'
import type { ContentStrategy } from '@/data/mutators'

// The strict read: a merge rewrites content, so a malformed types list refuses
// it rather than passing for "not a page".
const isPage = (data: BlockData): boolean => getBlockTypes(data).includes(PAGE_TYPE)

/**
 * Pick the `contentStrategy` for a binary merge based on the two blocks'
 * types. Pages don't compose by concatenation — two prose bodies stitched
 * together produce a mess — so anything page-flavoured uses `keepTarget`
 * (and `keepTarget`'s empty-target fallback covers the canonical-stub-
 * absorbs-real-page case). Outline blocks keep the Backspace-style
 * `'concat'` behaviour so an interactive "merge this into the picked
 * block" feels consistent with what Backspace already does.
 */
export const pickMergeContentStrategy = (
  sourceData: BlockData,
  targetData: BlockData,
): ContentStrategy => {
  if (isPage(sourceData) || isPage(targetData)) {
    return 'keepTarget'
  }
  return 'concat'
}

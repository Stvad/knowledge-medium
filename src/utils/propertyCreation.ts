import type { Block } from '@/data/block.js'
import type { BlockData } from '@/data/api'
import type { Repo } from '@/data/repo.js'

/** Whether an empty child block may be turned into a property field, resolving
 *  to the block's data when it may and `null` when it must not. A snapshot read:
 *  the writer (`validateScaffold` in `propertyRowCreation.ts`) re-decides inside
 *  its own tx, so this only spares the editor a refusal it could have predicted. */
export const canConvertEmptyChildBlockToProperty = async (
  block: Block,
  repo: Repo,
): Promise<BlockData | null> => {
  if (repo.isReadOnly) return null

  const data = block.peek() ?? await block.load()
  if (!data?.parentId) return null

  // The caller owns the "the user hasn't typed anything real" check against its
  // LIVE document; persisted content lags the editor debounce, so
  // BlockData.content is not the emptiness gate here.
  //
  // Load the STRUCTURAL child list (property field/value rows INCLUDED), not
  // the mode-`none` view (§9 excludes field rows). A child-backed workspace can
  // leave a block with hidden field/value rows but an EMPTY projected cell: a
  // forced find-replace or a direct value-row edit whose content stops decoding
  // makes PROJECT drop the cell key while the rows stay live, so the visible
  // facade AND the `properties` cell can BOTH look empty while real data hangs
  // off the block. The structural list is what sees it.
  const childIds = await repo.query.childIds({id: block.id, propertyChildren: 'all'}).load()
  if (childIds.length > 0) return null

  // The cell is the other shape property data takes.
  if (Object.keys(data.properties).length > 0) return null

  return data
}

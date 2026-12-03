import type { Block } from '@/data/block.js'
import type { BlockData } from '@/data/api'
import type { Repo } from '@/data/repo.js'
import { ChangeScope } from '@/data/api'
import { showPropertiesProp } from '@/data/properties.js'
import { deleteSubtreeAnnouncedInTx } from '@/data/subtreeDelete.js'
import { requestPropertyCreate } from '@/utils/propertyNavigation.js'

/** The one definition of "a scaffold block owns nothing": a parent to hand the
 *  gesture to, no child of any kind, no property cell. The early check feeds it
 *  a query read; the deleting tx feeds it a tx read. */
const isEmptyScaffold = (data: BlockData, hasChildren: boolean): boolean =>
  data.parentId !== null && !hasChildren && Object.keys(data.properties).length === 0

/** Eligibility half of `convertEmptyChildBlockToProperty`, resolving to the
 *  block's data when the conversion may proceed and `null` when it must not.
 *
 *  Split out because the CodeMirror trigger has to REFUSE before it dispatches:
 *  the `::` gesture leaves its first colon in the live doc, and clearing that is
 *  a dispatch the editor's debounced commit persists on its own — a refusal
 *  discovered afterwards could not take it back. The conversion re-runs this
 *  against its own tx read, through the same `isEmptyScaffold` rule. */
export const canConvertEmptyChildBlockToProperty = async (
  block: Block,
  repo: Repo,
): Promise<BlockData | null> => {
  if (repo.isReadOnly) return null

  const data = block.peek() ?? await block.load()
  if (!data?.parentId) return null

  // The CodeMirror caller owns the "the user hasn't typed anything real"
  // check against its LIVE document (which at trigger time still holds the
  // `::` gesture's first colon). Persisted content lags the editor debounce
  // either way, so do not use BlockData.content as the emptiness gate here.
  //
  // Load the STRUCTURAL child list (property field/value rows INCLUDED), not
  // the mode-`none` view (§9 excludes field rows). A block that
  // owns property data isn't empty — converting it `delete()`s the block and
  // strands/soft-deletes that data, incl. value-row comments. A child-backed
  // workspace can leave a block with hidden field/value rows but an EMPTY
  // projected cell: a forced find-replace or a direct value-row edit whose
  // content stops decoding makes PROJECT drop the cell key while the rows stay
  // live, so the visible facade AND the `properties` cell can BOTH look empty
  // while real data hangs off the block. The structural list is what sees it.
  const childIds = await repo.query.childIds({id: block.id, propertyChildren: 'all'}).load()

  // The cell is the other shape property data takes — and the only one in a
  // non-flipped workspace (a child-backed one keeps the cell in sync via
  // PROJECT), so guarding it protects the block in both.
  return isEmptyScaffold(data, childIds.length > 0) ? data : null
}

export const convertEmptyChildBlockToProperty = async (
  block: Block,
  repo: Repo,
): Promise<boolean> => {
  // The cheap first refusal. It is a snapshot: a child that syncs in (or
  // arrives from another tab) after it would be deleted along with the block,
  // so the delete re-decides inside its own tx.
  const data = await canConvertEmptyChildBlockToProperty(block, repo)
  if (!data) return false

  // The parent as the deleting tx read it: the block may have moved since the early check.
  let parentId: string | null = null
  await repo.tx(async tx => {
    // Reaping an empty scaffold block the user never saw — not a user-initiated
    // delete of their content, so the UI deletion guards don't apply.
    const current = await tx.get(block.id)
    if (!current || current.deleted || !isEmptyScaffold(current, await tx.hasChildren(block.id))) return
    await deleteSubtreeAnnouncedInTx(tx, block.id)
    parentId = current.parentId
  }, {scope: ChangeScope.BlockDefault, description: `convert empty block ${block.id} to a property`})
  if (!parentId) return false

  // After the delete, so a refused conversion leaves the parent untouched.
  await repo.block(parentId).set(showPropertiesProp, true)
  requestPropertyCreate({blockId: parentId})
  return true
}

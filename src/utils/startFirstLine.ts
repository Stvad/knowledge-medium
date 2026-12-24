import { ChangeScope } from '@/data/api'
import type { Block } from '@/data/block'
import { createChild } from '@/data/mutators'
import { focusBlock } from '@/data/properties.js'
import { resetBlockSelection } from '@/data/stateBlocks.js'

/**
 * Put the cursor in a block that was just created empty. Its editor takes
 * focus as it mounts, so this makes no focus request.
 */
export const editNewLine = async (
  uiStateBlock: Block,
  lineId: string,
  renderScopeId?: string,
): Promise<void> => {
  await resetBlockSelection(uiStateBlock)
  await focusBlock(uiStateBlock, lineId, {edit: true, renderScopeId})
}

/**
 * Give a block with no outline children its first one, and edit it. For a
 * user's gesture only: rendering an empty page must not write to it.
 *
 * Property rows don't count as children here. Returns the new block's id, or
 * null when nothing was created.
 */
export const startFirstLine = async (
  parent: Block,
  uiStateBlock: Block,
  renderScopeId?: string,
): Promise<string | null> => {
  const {repo} = parent
  if (repo.isReadOnly) return null

  // Emptiness is decided inside the tx: a second click, a sync arrival or
  // another tab can add a child after the caller saw none.
  const lineId = await repo.tx(async tx => {
    const row = await tx.get(parent.id)
    if (!row || row.deleted) return null
    if ((await tx.childrenOf(parent.id, undefined, {propertyChildren: 'none'})).length > 0) return null
    return tx.run(createChild, {parentId: parent.id, position: {kind: 'last'}})
  }, {scope: ChangeScope.BlockDefault, description: `create first line under ${parent.id}`})

  if (lineId) await editNewLine(uiStateBlock, lineId, renderScopeId)
  return lineId
}

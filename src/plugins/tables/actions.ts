import type { Block } from '@/data/block'
import { hasBlockType } from '@/data/properties'
import type { BlockContextMenuItemsContribution } from '@/extensions/blockInteraction'
import { bindBlockActionContext, type BlockAction } from '@/shortcuts/blockActions'
import { ActionContextTypes, type ActionConfig, type BlockShortcutDependencies } from '@/shortcuts/types'
import { showTableAsOutline, turnIntoTable } from './convert'
import { TABLE_TYPE } from './schema'

const isTable = (block: Block | undefined) => {
  const data = block?.peek()
  return data != null && hasBlockType(data, TABLE_TYPE)
}

/** A field row or one of its values; `turnIntoTable` refuses these too. */
const isPropertyRow = (block: Block | undefined) => {
  const data = block?.peek()
  if (data?.isFieldForm) return true
  return block && data?.parentId ? block.repo.block(data.parentId).peek()?.isFieldForm === true : false
}

const convert = async (block: Block, to: typeof turnIntoTable) => {
  if (!block.repo.isReadOnly) await to(block.repo, block.id)
}

const turnIntoTableAction: BlockAction = {
  id: 'tables.turn-into-table',
  description: 'Turn into table',
  handler: ({block}) => convert(block, turnIntoTable),
}

const showAsOutlineAction: BlockAction = {
  id: 'tables.show-as-outline',
  description: 'Show table as outline',
  handler: ({block}) => convert(block, showTableAsOutline),
}

const bindBoth = (action: BlockAction, isVisible: (deps: BlockShortcutDependencies) => boolean): ActionConfig[] => [
  {...bindBlockActionContext(ActionContextTypes.NORMAL_MODE, action), isVisible},
  {...bindBlockActionContext(ActionContextTypes.EDIT_MODE_CM, action, {idPrefix: 'edit.cm'}), isVisible},
]

/** Both contexts: normal mode exists only with vim mode on, which is opt-in. */
export const tableConversionActions: ActionConfig[] = [
  ...bindBoth(turnIntoTableAction, ({block}) => !isTable(block) && !isPropertyRow(block)),
  ...bindBoth(showAsOutlineAction, ({block}) => isTable(block)),
]

/** The bullet menu is the one route on touch without vim mode: opening the
 *  palette there leaves the editor, and with it the edit-mode action. */
export const tableConversionMenuItem: BlockContextMenuItemsContribution = ({block}) => {
  if (isPropertyRow(block)) return null
  const [action, to] = isTable(block)
    ? [showAsOutlineAction, showTableAsOutline] as const
    : [turnIntoTableAction, turnIntoTable] as const
  return {id: action.id, label: action.description, onSelect: () => { void convert(block, to) }}
}

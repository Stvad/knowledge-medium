import { ChangeScope } from '@/data/api'
import { Block } from '../data/block'
import type { Repo } from '../data/repo'
import type { ParsedBlock } from '@/utils/markdownParser.js'

/** Import a parsed block tree into `workspaceId` as one atomic
 *  transaction. The input shape is the lightweight `ParsedBlock`
 *  produced by markdownParser (or hand-built by tests). The function
 *  returns a Map from input id → Block facade. */
export const importState = async (
  state: { blocks: ParsedBlock[] },
  repo: Repo,
  workspaceId: string,
): Promise<Map<string, Block>> => {
  const blockMap = new Map<string, Block>()
  if (state.blocks.length === 0) return blockMap

  await repo.tx(async tx => {
    for (const block of state.blocks) {
      const id = await tx.create({
        id: block.id,
        workspaceId,
        parentId: block.parentId ?? null,
        orderKey: block.orderKey,
        content: block.content,
      })
      blockMap.set(id, repo.block(id))
    }
  }, {scope: ChangeScope.BlockDefault, description: 'importState'})

  return blockMap
}

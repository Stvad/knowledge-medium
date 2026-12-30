import {createTypeBlock} from '@/data/typeExtraction'
import {activeOutline} from '@/test/activeOutline'

/** Resolves to the id of a new row holding `content`, with a type chip beside
 *  it if `tagged`. */
export async function seedRow(content: string, tagged: boolean): Promise<string> {
  const {repo, workspaceId, rootId} = activeOutline()
  const id = await repo.mutate.createChild({parentId: rootId, content})
  if (tagged) {
    await repo.block(id).addType(await createTypeBlock(repo, {workspaceId, label: 'Message', propertySchemaIds: []}))
  }
  return id
}

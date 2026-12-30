import {activeOutline} from '@/test/activeOutline'

/** A nested row between two siblings, so it can move either way, indent and
 *  outdent. Resolves to the id of that row. */
export async function seedRows(): Promise<string> {
  const {repo, rootId} = activeOutline()
  const parentId = await repo.mutate.createChild({parentId: rootId, content: 'parent'})
  await repo.mutate.createChild({parentId, content: 'before'})
  const id = await repo.mutate.createChild({parentId, content: 'start'})
  await repo.mutate.createChild({parentId, content: 'after'})
  return id
}

export const storedContent = async (id: string): Promise<string | undefined> =>
  (await activeOutline().repo.load(id))?.content

/** Where the row sits: the ids of its parent's children, after its parent's. */
export const placeOf = async (id: string): Promise<string> => {
  const {repo} = activeOutline()
  const parentId = (await repo.load(id))?.parentId
  if (!parentId) throw new Error('The row has no parent')
  return [parentId, ...await repo.query.childIds({id: parentId, propertyChildren: 'none'}).load()].join()
}

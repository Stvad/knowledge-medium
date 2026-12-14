import {topLevelBlockIdProp} from '@/data/properties'
import {createTypeBlock} from '@/data/typeExtraction'
import {agentStatusProp} from '@/plugins/agent-dispatch-companion/schema'
import {createThread} from '@/plugins/annotations/threads'
import {createContributor} from '@/plugins/contributors/profiles'
import {attributionEditorsProp} from '@/plugins/contributors/schema'

export async function seedTypeChipsGutterFixture() {
  const repo = window.__omniliner?.repo
  const workspaceId = repo?.activeWorkspaceId
  const panelId = document.querySelector<HTMLElement>('[data-panel-active="true"]')?.dataset.panelId
  if (!repo || !workspaceId || !panelId) throw new Error('The local workspace has no active panel')
  const rootId = repo.block(panelId).peekProperty(topLevelBlockIdProp)
  if (!rootId) throw new Error('The active panel has no top-level block')

  const contributor = await createContributor(repo, workspaceId, {name: 'Review Bot', kind: 'automation'})
  const type = await createTypeBlock(repo, {workspaceId, label: 'Message', propertySchemaIds: []})
  const parentId = await repo.mutate.createChild({parentId: rootId, content: 'Sample notes'})
  const id = await repo.mutate.createChild({
    parentId,
    content: 'The morning trail follows the river through a quiet stretch of forest before opening onto a broad meadow. Further along, the path climbs gently toward a ridge with views of the valley.',
  })
  const block = repo.block(id)
  await block.addType(type)
  await block.set(agentStatusProp, 'done')
  await block.set(attributionEditorsProp, [contributor.id])
  await createThread(repo, {targetId: id, anchor: null, comment: 'Sample comment'})
  await repo.mutate.createChild({parentId: id, content: 'Nested detail'})
  return id
}

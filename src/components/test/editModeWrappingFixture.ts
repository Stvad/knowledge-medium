import {topLevelBlockIdProp} from '@/data/properties'

/** Resolves to the id of a new row holding `content` in the active panel. */
export async function seedRow(content: string): Promise<string> {
  const repo = window.__omniliner?.repo
  const panelId = document.querySelector<HTMLElement>('[data-panel-active="true"]')?.dataset.panelId
  const parentId = repo && panelId && repo.block(panelId).peekProperty(topLevelBlockIdProp)
  if (!parentId) throw new Error('The active panel has no top-level block')
  return repo.mutate.createChild({parentId, content})
}

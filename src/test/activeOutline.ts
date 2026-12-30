import {topLevelBlockIdProp} from '@/data/properties'

/** The outline open in the app's active panel. Runs inside the app's page, so
 *  only a fixture module may import it (see `fixtureModule`). */
export const activeOutline = () => {
  const repo = window.__omniliner?.repo
  const workspaceId = repo?.activeWorkspaceId
  const panelId = document.querySelector<HTMLElement>('[data-panel-active="true"]')?.dataset.panelId
  const rootId = panelId && repo?.block(panelId).peekProperty(topLevelBlockIdProp)
  if (!repo || !workspaceId || !rootId) throw new Error('The local workspace has no active outline')
  return {repo, workspaceId, rootId}
}

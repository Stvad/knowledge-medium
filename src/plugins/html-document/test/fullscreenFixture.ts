import {ChangeScope} from '@/data/api'
import {HTML_DOCUMENT_TYPE} from '@/data/blockTypes'
import {topLevelBlockIdProp} from '@/data/properties'
import {createTypedChild} from '@/data/typedRecords'

export async function seedHtmlEmbed() {
  const repo = window.__omniliner?.repo
  const panelId = document.querySelector<HTMLElement>('[data-panel-active="true"]')?.dataset.panelId
  const rootId = panelId && repo?.block(panelId).peekProperty(topLevelBlockIdProp)
  if (!repo || !rootId) throw new Error('The local workspace has no active outline')

  const targetId = await repo.tx(tx => createTypedChild(repo, tx, {
    parentId: rootId,
    content: '<label>Draft <input></label>',
    types: [HTML_DOCUMENT_TYPE],
  }), {scope: ChangeScope.BlockDefault, description: 'seed HTML document'})
  return repo.mutate.createChild({parentId: rootId, content: `!((${targetId}))`})
}

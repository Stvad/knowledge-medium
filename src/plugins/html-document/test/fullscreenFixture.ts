import {ChangeScope} from '@/data/api'
import {HTML_DOCUMENT_TYPE} from '@/data/blockTypes'
import {topLevelBlockIdProp} from '@/data/properties'
import {createTypedChild} from '@/data/typedRecords'
import {commandPaletteToggle} from '@/plugins/command-palette/toggleStore'

export const isCommandPaletteOpen = () => commandPaletteToggle.isOpen()

export async function seedHtmlEmbed() {
  const repo = window.__omniliner?.repo
  const panelId = document.querySelector<HTMLElement>('[data-panel-active="true"]')?.dataset.panelId
  const rootId = panelId && repo?.block(panelId).peekProperty(topLevelBlockIdProp)
  if (!repo || !rootId) throw new Error('The local workspace has no active outline')

  const targetId = await repo.tx(tx => createTypedChild(repo, tx, {
    parentId: rootId,
    content: `<style>@media (min-height: 400px) { html { min-height: 100vh } }</style>
<label>Draft <input></label>
<details><summary>Details</summary><div style="height: 175px"></div></details>`,
    types: [HTML_DOCUMENT_TYPE],
  }), {scope: ChangeScope.BlockDefault, description: 'seed HTML document'})
  return repo.mutate.createChild({parentId: rootId, content: `!((${targetId}))`})
}

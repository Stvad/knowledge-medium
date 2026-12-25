/** Where a cell edit ends. Every way out of a cell's editor (Enter, Tab,
 *  Escape, a click elsewhere, the table going away) unmounts it, so its
 *  teardown is the one place that calls `finishPropertyValueEdit` for it. */
import { ViewPlugin } from '@codemirror/view'
import { ChangeScope } from '@/data/api'
import { finishPropertyValueEdit, type OpenedPropertyValue } from '@/data/internals/propertyValueEdits'
import { reportPropertyEditRefusal } from '@/components/propertyPanel/actions'
import { isEditingBlock } from '@/data/properties'
import type { CodeMirrorExtensionContribution } from '@/editor/codeMirrorExtensions'
import { surfaceOfRenderScopeId } from '@/utils/renderScope'
import type { Repo } from '@/data/repo'
import { TABLE_SURFACE, gridInScope } from './registry'

/** The owner and property of a live value row, read from the cache: value → field row → owner. */
export const peekValueOwner = (repo: Repo, valueId: string): {ownerId: string; fieldId: string} | undefined => {
  const value = repo.block(valueId).peek()
  const field = value?.parentId ? repo.block(value.parentId).peek() : undefined
  return field?.isFieldForm && field.parentId && field.referenceTargetId
    ? {ownerId: field.parentId, fieldId: field.referenceTargetId} : undefined
}

interface OpenedCellEdit {
  edit: OpenedPropertyValue
  ownerId: string
  fieldId: string
}

const opened = new Map<string, OpenedCellEdit>()
const editKey = (valueId: string, renderScopeId: string) => `${renderScopeId}\u0000${valueId}`

/** Remember what `openPropertyValue` returned, and for which property: only
 *  that result lets finishing remove a draft it created, also once the draft
 *  itself is gone. A draft opened again before its first edit finished keeps
 *  the first result, the one that says it is a draft. Returns the result kept. */
export const openedCellEdit = (
  edit: OpenedPropertyValue, ownerId: string, fieldId: string, renderScopeId: string,
): OpenedPropertyValue => {
  const key = editKey(edit.valueId, renderScopeId)
  const unfinished = opened.get(key)
  if (unfinished) return unfinished.edit
  opened.set(key, {edit, ownerId, fieldId})
  return edit
}

export const forgetCellEdit = (valueId: string, renderScopeId: string): void => {
  opened.delete(editKey(valueId, renderScopeId))
}

export const cellEditorExtension: CodeMirrorExtensionContribution = context => {
  const {block, uiStateBlock, renderScopeId, propertyValueSchema} = context
  if (!block || !uiStateBlock || !renderScopeId || !propertyValueSchema) return []
  if (surfaceOfRenderScopeId(renderScopeId) !== TABLE_SURFACE) return []
  const repo = block.repo
  return [ViewPlugin.define(view => ({
    destroy() {
      const finalText = view.state.doc.toString()
      // A remount (StrictMode, a reconfigure) destroys the view while the value
      // is still being edited in a mounted table; any other teardown ends the
      // edit. A deleted value is not remounting, though focus may still name it.
      setTimeout(() => {
        const finish = async () => {
          if (block.peek() && isEditingBlock(uiStateBlock, block.id, renderScopeId) && gridInScope(renderScopeId)) return
          const key = editKey(block.id, renderScopeId)
          const draft = opened.get(key)
          opened.delete(key)
          // A value the outline nested under another member is no longer an edit
          // of this property. One it deleted blank (Backspace) still finishes, so
          // the field its draft created goes too.
          const owner = peekValueOwner(repo, block.id) ?? (draft && finalText === '' ? draft : undefined)
          if (!owner) return
          const edit = draft?.edit ?? block.id
          await repo.tx(async tx => {
            // The editor saved its text as it unmounted. What is stored by now
            // may be newer: the cell can already have been typed over.
            const value = await tx.get(block.id)
            await finishPropertyValueEdit(tx, owner.ownerId, owner.fieldId, edit, value?.deleted === false ? value.content : '')
          }, {scope: ChangeScope.BlockDefault, description: 'finish table cell edit'})
        }
        const grid = gridInScope(renderScopeId)
        void (grid ? grid.inCellTurn(finish) : finish()).catch(reportPropertyEditRefusal)
      })
    },
  }))]
}

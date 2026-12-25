// @vitest-environment happy-dom
import { expect, it } from 'vitest'
import { writeWithEditor } from '@/editor/writeWithEditor'
import { editorViewAt } from '@/test/editorView'

it('refuses a rewrite once the editor is gone', async () => {
  const view = editorViewAt('left right', 5)
  const result = await writeWithEditor(view, async rewrite => {
    view.destroy()
    return rewrite({from: 0, to: 5}, 0) ? 'written' : null
  })

  expect(result).toBeNull()
  expect(view.state.doc.toString()).toBe('left right')
})

it('does not start a write for an editor that is already gone', async () => {
  const view = editorViewAt('left right', 5)
  view.destroy()

  expect(await writeWithEditor(view, async rewrite => rewrite({from: 0, to: 5}, 0) ? 'written' : null)).toBeNull()
})

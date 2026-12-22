// @vitest-environment happy-dom
import { completionStatus } from '@codemirror/autocomplete'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { afterEach, expect, it, vi } from 'vitest'
import type { Repo } from '@/data/repo'
import { editorAutocompleteExtension } from '@/editor/autocomplete'
import { codeMirrorExtensionsFacet } from '@/editor/codeMirrorExtensions'
import { resolveFacetRuntimeSync } from '@/facets/facet'
import { referencesCodeMirrorExtensions } from '../codeMirrorExtensions'

let view: EditorView
afterEach(() => {
  view.destroy()
  vi.restoreAllMocks()
})

it.each(['[[Jan]]', '((Jan))'])('a failed search in %s is tried again on the next letter, and gives Enter back', async doc => {
  const reported = vi.spyOn(console, 'error').mockImplementation(() => {})
  const repo = {get activeWorkspaceId(): string { throw new Error('search failed') }} as Repo
  view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc,
      selection: {anchor: 5},
      extensions: resolveFacetRuntimeSync([
        editorAutocompleteExtension,
        codeMirrorExtensionsFacet.of(referencesCodeMirrorExtensions, {source: 'test'}),
      ]).read(codeMirrorExtensionsFacet)({repo}),
    }),
  })
  const typeLetter = async (letter: string, failures: number) => {
    const {head} = view.state.selection.main
    view.dispatch({changes: {from: head, insert: letter}, selection: {anchor: head + 1}, userEvent: 'input.type'})
    await vi.waitFor(() => expect(reported).toHaveBeenCalledTimes(failures))
    await vi.waitFor(() => expect(completionStatus(view.state)).toBe(null))
  }
  await typeLetter('e', 1)
  await typeLetter('t', 2)

  const enter = new KeyboardEvent('keydown', {key: 'Enter', keyCode: 13, bubbles: true, cancelable: true})
  view.contentDOM.dispatchEvent(enter)
  expect(enter.defaultPrevented).toBe(false)
})

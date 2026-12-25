import { EditorView } from '@codemirror/view'
import { editorRewrites } from '@/editor/writeWithEditor'

/** An editor on no block, for a test that hands one to an edit-mode action. The
 *  DOM shims have no layout, so it answers as one visual line. */
export const editorViewAt = (content: string, cursor: number): EditorView =>
  Object.assign(
    new EditorView({
      doc: content,
      selection: {anchor: Math.min(cursor, content.length)},
      extensions: editorRewrites,
    }),
    {
      moveToLineBoundary(this: EditorView, _start: unknown, forward: boolean) {
        return {head: forward ? this.state.doc.length : 0}
      },
      coordsAtPos: () => ({left: 0, right: 0, top: 0, bottom: 1}),
    },
  ) as EditorView

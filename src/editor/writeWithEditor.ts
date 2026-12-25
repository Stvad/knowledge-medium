/** The one way a gesture changes what an open editor shows because of a
 *  transaction of its own: Enter mid-text, Delete at the end of a block, a
 *  multi-line paste.
 *
 *  The editor changes INSIDE the transaction, once the transaction's checks have
 *  passed, so the change is computed from rows nobody else can write any more,
 *  and a refusal has nothing to restore. Changing the editor ahead of the
 *  transaction is wrong however carefully the refusal restores it: meanwhile the
 *  row can move, which hands the half-finished text to another editor to save. */

import { ExternalChange } from '@uiw/react-codemirror'
import { EditorSelection, type ChangeSet, type ChangeSpec, type Extension } from '@codemirror/state'
import { ViewPlugin, type EditorView, type ViewUpdate } from '@codemirror/view'
import { flushPendingEditorContent } from '@/data/pendingEditorContent'
import { flushEditorContent } from './contentFlush'

interface PendingRewrite {
  /** What undoes the rewrite, kept in step with everything typed since. */
  inverse: ChangeSet
  /** Whether the text it puts back came before the caret, and so goes before
   *  whatever is typed there. */
  beforeCaret: boolean
}

const pendingRewrites = ViewPlugin.fromClass(class {
  readonly pending = new Set<PendingRewrite>()
  mounted = true
  update(update: ViewUpdate) {
    for (const rewrite of this.pending) {
      rewrite.inverse = rewrite.inverse.map(update.changes, rewrite.beforeCaret)
    }
  }
  destroy() {
    this.mounted = false
  }
})

/** Every view passed to {@link writeWithEditor} needs it; `BlockEditor` has it. */
export const editorRewrites: Extension = pendingRewrites

/** Apply `changes`, leaving the caret at `caret`. False, and the caller must
 *  write nothing, if the editor is gone: the block may be open in another one by
 *  now, whose text this can't speak for. */
export type RewriteEditor = (changes: ChangeSpec, caret: number) => boolean

/**
 * Run `write`, which opens one transaction and calls `rewrite` in it after its
 * last check. The editor's pending text is saved first, as its own undo step, so
 * undoing `write` keeps it.
 *
 * When `write` rewrote the editor and then failed (it threw, or resolved to
 * null), the rewrite alone is undone, keeping what was typed meanwhile.
 */
export const writeWithEditor = async <T>(
  editorView: EditorView,
  write: (rewrite: RewriteEditor) => Promise<T | null>,
): Promise<T | null> => {
  const editor = editorView.plugin(pendingRewrites)
  // Closed since the key was pressed: a closed view answers with no plugins.
  if (!editor) return null
  flushPendingEditorContent()
  const saved = editorView.state.doc
  let undo: PendingRewrite | undefined
  const rewrite: RewriteEditor = (spec, caret) => {
    if (!editor.mounted) return false
    const {state} = editorView
    const changes = state.changes(spec)
    let start = state.doc.length
    changes.iterChangedRanges(from => { start = Math.min(start, from) })
    undo = {inverse: changes.invert(state.doc), beforeCaret: state.selection.main.head > start}
    editorView.dispatch({
      changes,
      selection: EditorSelection.cursor(caret),
      // The transaction stores this text, so there is nothing to save. Text typed
      // since the flush above is waiting for a save of its own, though, and that
      // save has to be of the rewritten text.
      annotations: ExternalChange.of(state.doc === saved),
    })
    editor.pending.add(undo)
    return true
  }
  let written = false
  try {
    const result = await write(rewrite)
    written = result !== null
    return result
  } finally {
    if (undo) {
      editor.pending.delete(undo)
      if (!written) {
        const {inverse, beforeCaret} = undo
        editorView.dispatch({
          changes: inverse,
          selection: EditorSelection.cursor(inverse.mapPos(editorView.state.selection.main.head, beforeCaret ? 1 : -1)),
        })
        flushEditorContent(editorView)
      }
    }
  }
}

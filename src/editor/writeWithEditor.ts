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
import { Annotation, EditorSelection, Facet, type ChangeSet, type ChangeSpec, type Extension } from '@codemirror/state'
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

/** Where the caret was when a key was pressed, and what has been typed there
 *  since: the text from `pos` to `typedTo`. */
interface CaretMark {
  pos: number
  typedTo: number
  /** Whether any other text has been edited since. */
  editedAround: boolean
  /** Whether Backspace was pressed to undo the key before the key was done. */
  takenBack: boolean
}

/** What a gesture sees of its {@link CaretMark}. */
export interface GestureMark {
  /** Null once the caret has left the mark, or text other than what was typed
   *  there has been edited: that is newer than the gesture, and not the
   *  gesture's to cut up. */
  read(): {pos: number; caret: number} | null
  isTakenBack(): boolean
}

/** On the transaction a rewrite is dispatched in. */
const rewriteTransaction = Annotation.define<true>()

const pendingRewrites = ViewPlugin.fromClass(class {
  readonly pending = new Set<PendingRewrite>()
  readonly marks = new Set<CaretMark>()
  mounted = true
  update(update: ViewUpdate) {
    for (const transaction of update.transactions) {
      const rewrite = transaction.annotation(rewriteTransaction) === true
      for (const mark of this.marks) {
        transaction.changes.iterChanges((from, to, _fromB, _toB, inserted) => {
          // Another key's split cuts away text on one side, and leaves the text
          // on the other as it was.
          const cut = rewrite && inserted.length === 0 && (to <= mark.pos || from >= mark.typedTo)
          if (!cut && (from < mark.pos || to > mark.typedTo)) mark.editedAround = true
        })
        mark.pos = transaction.changes.mapPos(mark.pos, -1)
        mark.typedTo = transaction.changes.mapPos(mark.typedTo, 1)
      }
    }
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

/** What the owner of a view does for the rewrites of its text. A view without one
 *  (a bare test editor) stores nothing. */
export interface EditorRewriteHost {
  /** The store now holds `text`, put in this view by a rewrite. */
  stored(text: string): void
  /** Save `text`: the view closed before it could be put back there. */
  save(text: string): void
}

export const editorRewriteHost = Facet.define<EditorRewriteHost, EditorRewriteHost | undefined>({
  combine: hosts => hosts[0],
})

/** Run `gesture` with the place of the caret now, kept in step with the text
 *  while it runs. */
export const withCaretMarked = async <T>(
  editorView: EditorView,
  gesture: (mark: GestureMark) => Promise<T>,
): Promise<T> => {
  const {head} = editorView.state.selection.main
  const mark: CaretMark = {pos: head, typedTo: head, editedAround: false, takenBack: false}
  const marks = editorView.plugin(pendingRewrites)?.marks
  marks?.add(mark)
  try {
    return await gesture({
      read: () => {
        const caret = editorView.state.selection.main.head
        return mark.editedAround || caret < mark.pos || caret > mark.typedTo ? null : {pos: mark.pos, caret}
      },
      isTakenBack: () => mark.takenBack,
    })
  } finally {
    marks?.delete(mark)
  }
}

/** Backspace pressed before an Enter has moved the caret: take that Enter back.
 *  Left to the editor, it would delete the character before the caret, which it
 *  would not have had the Enter been done. False when there is none. The gesture
 *  acts on it: it writes nothing, or undoes what it has written. */
export const takeBackLastGesture = (editorView: EditorView): boolean => {
  const {empty, head} = editorView.state.selection.main
  const mark = [...editorView.plugin(pendingRewrites)?.marks ?? []].at(-1)
  if (!mark || !empty || mark.takenBack || mark.editedAround || mark.pos !== head || mark.typedTo !== head) return false
  mark.takenBack = true
  return true
}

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
 *
 * ACCEPTED: a debounced save that fires while `write` waits for the write lock
 * holds the text from before the rewrite and lands after it. The next save
 * corrects the row; an undo step in between shows the earlier text.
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
  const host = editorView.state.facet(editorRewriteHost)
  let rewritten: string | undefined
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
      annotations: [ExternalChange.of(state.doc === saved), rewriteTransaction.of(true)],
    })
    editor.pending.add(undo)
    rewritten = editorView.state.doc.toString()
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
      const {inverse, beforeCaret} = undo
      if (written) {
        host?.stored(rewritten!)
      } else if (editor.mounted) {
        editorView.dispatch({
          changes: inverse,
          selection: EditorSelection.cursor(inverse.mapPos(editorView.state.selection.main.head, beforeCaret ? 1 : -1)),
        })
        flushEditorContent(editorView)
      } else {
        // Closing saved the cut text, if anything had been typed into it.
        const restored = inverse.apply(editorView.state.doc)
        if (!restored.eq(saved)) host?.save(restored.toString())
      }
    }
  }
}

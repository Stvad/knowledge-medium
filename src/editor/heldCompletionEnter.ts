import { acceptCompletion, completionStatus } from '@codemirror/autocomplete'
import type { EditorState, Extension } from '@codemirror/state'
import { type EditorView, keymap, ViewPlugin, type ViewUpdate } from '@codemirror/view'
import { isInsideUnclosedBlockref, isInsideUnclosedWikilink } from './triggerMatch.js'

/** Only a caret between the brackets of a `[[…]]` or `((…))` counts, because
 *  every keystroke in prose starts a search too. The other triggers (`#`, `::`,
 *  `@`) are left out: nothing closes them, so they look like prose until picked,
 *  and a split at their end tears nothing. */
const isInsideOpenReference = ({doc, selection}: EditorState): boolean => {
  const {from, to} = selection.main
  const line = doc.lineAt(from)
  const start = from - line.from
  const after = line.text.slice(to - line.from)
  return (isInsideUnclosedWikilink(line.text, start) && /^[^[\]]*\]\]/.test(after))
    || (isInsideUnclosedBlockref(line.text, start) && /^[^()]*\)\)/.test(after))
}

const RETRY_MS = 15

/** Enter pressed inside a reference before the menu can take it.
 *
 *  A menu takes no key while the search for its rows runs, nor for CodeMirror's
 *  `interactionDelay` after it opens. Enter would then reach the block split and
 *  tear the reference in two, so the editor keeps the key and accepts the first
 *  row once the menu is ready. If the search finds nothing the key is spent, and
 *  the next one meets no menu. */
class HeldEnter {
  private retry: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly view: EditorView) {}

  hold(): boolean {
    const {state} = this.view
    if (state.readOnly || completionStatus(state) === null || !isInsideOpenReference(state)) return false
    this.drop()
    this.retry = setTimeout(this.settle, RETRY_MS)
    return true
  }

  drop() {
    clearTimeout(this.retry)
  }

  /** Polled: nothing announces the end of `interactionDelay`, and `update` may
   *  not dispatch. Waits out `pending`, during which a menu can already show the
   *  rows of a faster source than the reference's own. */
  private readonly settle = () => {
    const status = completionStatus(this.view.state)
    if (status === null || (status === 'active' && acceptCompletion(this.view))) return
    this.retry = setTimeout(this.settle, RETRY_MS)
  }

  update({docChanged, selectionSet}: ViewUpdate) {
    if (docChanged || selectionSet) this.drop()
  }

  destroy() {
    this.drop()
  }
}

const heldEnter = ViewPlugin.fromClass(HeldEnter, {
  eventObservers: {
    // Any later key means the user has moved on.
    keydown() { this.drop() },
    // Not `update`'s `focusChanged`, which CodeMirror reports only after a delay.
    blur() { this.drop() },
  },
})

/** Keeps this Enter for the menu. False when it is not the menu's to have. */
export const holdEnterForCompletion = (view: EditorView): boolean =>
  view.plugin(heldEnter)?.hold() ?? false

/** Goes after the completion keymap, which takes Enter whenever it can. That
 *  keymap already sets `stopPropagation` for the key; repeated here so that this
 *  binding does not depend on it. */
export const heldCompletionEnter: Extension = [
  heldEnter,
  keymap.of([{key: 'Enter', run: holdEnterForCompletion, stopPropagation: true}]),
]

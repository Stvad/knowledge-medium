import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import { diff } from '@codemirror/merge'
import { EditorSelection, type ChangeSet, type EditorState, type Extension, type SelectionRange, type StateCommand } from '@codemirror/state'
import { EditorView, ViewPlugin, keymap, type KeyBinding } from '@codemirror/view'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { tags } from '@lezer/highlight'
import { javascript } from '@codemirror/lang-javascript'
import { insertNewline } from '@codemirror/commands'
import { acceptCompletion, completionStatus } from '@codemirror/autocomplete'
import type { BasicSetupOptions } from '@uiw/react-codemirror'
import { holdEnterForCompletion } from '@/editor/heldCompletionEnter.js'
import { isIOS } from '@/utils/platform.js'

/** `stored` as a view holds it. CodeMirror takes CR and CRLF for line breaks and
 *  gives every line break back as LF, so stored text goes through here before it
 *  is compared with a view's text or measured for an offset in one. */
export const storedTextInView = (stored: string): string => stored.replace(/\r\n?/g, '\n')

/** Clamp every range of a selection into `[0, docLength]`. For
 *  dispatching a REMEMBERED selection against a doc that may have
 *  shrunk since it was captured, such as the debounce-persisted one
 *  restored on focus. CodeMirror throws "Selection points outside of
 *  document" on a raw out-of-range anchor. */
export const clampSelectionToLength = (
  selection: EditorSelection,
  docLength: number,
): EditorSelection =>
  EditorSelection.create(
    selection.ranges.map(range =>
      EditorSelection.range(
        // Both bounds: persisted selections are synced data a bridge /
        // import can corrupt. An overlong offset throws at dispatch; a
        // negative one is silently ACCEPTED into state (checkSelection
        // only rejects past-end), leaving a corrupt selection live.
        Math.max(0, Math.min(range.anchor, docLength)),
        Math.max(0, Math.min(range.head, docLength)),
      )),
    selection.mainIndex,
  )

/** Bounds the search for shared text, so two long texts with little in common
 *  can't hold up the frame. */
const DIFF_SCAN_LIMIT = 500

/** Turn the document into `text`, given as a view holds it, changing only what
 *  differs: each end of the selection, and a composition, stays with the text
 *  around it.
 *
 *  The selection is mapped here because CodeMirror's own mapping leaves a range
 *  whose text was replaced with its start past its end, and the next key typed
 *  over that throws. Text put in at an end of the selection stays outside it. */
export const changeDocTo = (
  state: EditorState,
  text: string,
): {changes: ChangeSet; selection: EditorSelection} => {
  const changes = state.changes(
    diff(state.doc.toString(), text, {scanLimit: DIFF_SCAN_LIMIT})
      .map(({fromA, toA, fromB, toB}) => ({from: fromA, to: toA, insert: text.slice(fromB, toB)})),
  )
  const ranges = state.selection.ranges.map(range => {
    const from = changes.mapPos(range.from, 1)
    const to = changes.mapPos(range.to, -1)
    if (from > to) return EditorSelection.cursor(to)
    return range.anchor < range.head ? EditorSelection.range(from, to) : EditorSelection.range(to, from)
  })
  return {changes, selection: EditorSelection.create(ranges, state.selection.mainIndex)}
}

/** Produce the change/range spec for one selection range that either
 *  inserts an empty `open`/`close` pair at the cursor or wraps the
 *  selection with them, keeping the selection inside the wrappers.
 *  Shared by the markdown formatting commands (bold/italic/etc.) and
 *  the mobile toolbar's page-ref / block-ref completion triggers. */
export const wrapRangeWithPair = (
  state: EditorState,
  range: SelectionRange,
  open: string,
  close: string = open,
) => {
  if (range.empty) {
    return {
      changes: {from: range.from, insert: `${open}${close}`},
      range: EditorSelection.cursor(range.from + open.length),
    }
  }

  const selectedText = state.sliceDoc(range.from, range.to)
  return {
    changes: {from: range.from, to: range.to, insert: `${open}${selectedText}${close}`},
    range: EditorSelection.range(range.from + open.length, range.to + open.length),
  }
}

const markdownInlineFormatCommand = (open: string, close = open): StateCommand =>
  ({state, dispatch}) => {
    const transaction = state.changeByRange(range => {
      // A non-empty selection that itself contains the markers (e.g. the whole
      // `**bold**` is selected) — unwrap the inner pair. Checked before the
      // surrounded-by-markers case below so that selecting the inner `*a*` of a
      // nested `**a**` unwraps the inner pair rather than stripping the outer.
      if (!range.empty) {
        const selectedText = state.sliceDoc(range.from, range.to)
        const isWrappedSelection =
          selectedText.startsWith(open) &&
          selectedText.endsWith(close) &&
          selectedText.length >= open.length + close.length

        if (isWrappedSelection) {
          const unwrappedText = selectedText.slice(open.length, selectedText.length - close.length)
          return {
            changes: {from: range.from, to: range.to, insert: unwrappedText},
            range: EditorSelection.range(range.from, range.from + unwrappedText.length),
          }
        }
      }

      // Markers sit immediately OUTSIDE the range — strip them. Handles both the
      // empty cursor-between-markers case and the non-empty surrounded case: for
      // an empty range `EditorSelection.range(x, x)` collapses to a cursor at x.
      const beforeSelection = range.from - open.length
      const afterSelection = range.to + close.length
      const isSurroundedByMarkers =
        beforeSelection >= 0 &&
        afterSelection <= state.doc.length &&
        state.sliceDoc(beforeSelection, range.from) === open &&
        state.sliceDoc(range.to, afterSelection) === close

      if (isSurroundedByMarkers) {
        return {
          changes: [
            {from: beforeSelection, to: range.from},
            {from: range.to, to: afterSelection},
          ],
          range: EditorSelection.range(beforeSelection, range.to - open.length),
        }
      }

      return wrapRangeWithPair(state, range, open, close)
    })

    dispatch(state.update(transaction))
    return true
  }

export const toggleMarkdownBold = markdownInlineFormatCommand('**')
export const toggleMarkdownItalic = markdownInlineFormatCommand('*')
export const toggleMarkdownInlineCode = markdownInlineFormatCommand('`')
export const toggleMarkdownStrikethrough = markdownInlineFormatCommand('~~')

const markdownFormattingBinding = (key: string, run: StateCommand): KeyBinding => ({
  key,
  run,
  stopPropagation: true,
})

export const markdownFormattingKeymap: readonly KeyBinding[] = [
  markdownFormattingBinding('Mod-b', toggleMarkdownBold),
  markdownFormattingBinding('Mod-i', toggleMarkdownItalic),
  markdownFormattingBinding('Mod-e', toggleMarkdownInlineCode),
  markdownFormattingBinding('Mod-Shift-x', toggleMarkdownStrikethrough),
]

const mdNoQuoteClose = markdownLanguage.data.of({
  closeBrackets: {
    brackets: ["(", "[", "{", "`", "<"],   // drop "'" and '"'
  //   plausibly want do do "before anything?"
  }
});

// Shift+Enter inserts a single soft line break inside the block. The block
// editor (CodeMirrorContentRenderer) disables CM's defaultKeymap and binds no
// Enter/Shift-Enter handler, so the break is produced by the native
// `insertLineBreak` beforeinput. iOS WebKit applies that native break TWICE
// inside a contentEditable (CM then observes "\n\n"), while desktop applies it
// once — the source of the iPad double-newline bug. Take the input over: insert
// exactly one line break and preventDefault so no engine can double it.
// preventDefault on `beforeinput` IS honoured on iOS (unlike on keydown),
// verified on-device. Plain Enter (block split) arrives as `insertParagraph`
// and is owned by the Enter shortcut, so we don't touch it.
export const softLineBreakOnBeforeInput = EditorView.domEventHandlers({
  beforeinput(event, view) {
    if (event.inputType !== 'insertLineBreak') return false
    if (view.state.readOnly) return false // insertNewline has no read-only guard of its own
    insertNewline(view)
    event.preventDefault()
    return true
  },
})

// iOS-only: accept an open autocomplete on Enter BEFORE CodeMirror defers the key.
//
// On iOS, CM's InputState.keydown defers Enter/Backspace/Delete (`pendingIOSKey`)
// and runs its keymap only on a later, non-bubbling synthetic Enter — a workaround
// for a WebKit bug where preventDefaulting these keys freezes the *software*
// keyboard's autocapitalization. Side effect: the real Enter bubbles past CM
// (unhandled, un-stopped) to the window-level `split_block_cm` shortcut, so with a
// completion open the block splits instead of accepting. We can't reconfigure the
// deferral, and no keymap / domEventHandler can run ahead of it — they're all
// dispatched by `runHandlers`, which the deferral short-circuits (handleEvent runs
// InputState.keydown first and returns early when it defers). CM's own keydown
// listener is a BUBBLE-phase handler on contentDOM, so a CAPTURE-phase listener on
// the editor wrapper (an ancestor) runs first: we accept the completion there and
// stop the event dead, so CM never defers it and no window shortcut sees it.
// This preventDefault is the very thing CM's deferral avoids — but verified
// on-device (iPad, iOS 26): accepting a completion this way does NOT disturb
// software-keyboard autocapitalization (and hardware presses, the common case that
// reaches here, never involved autocaps anyway). So no keyboard-type gate is needed.
class AcceptCompletionOnEnterCapture {
  private readonly onKeydown: (event: KeyboardEvent) => void
  constructor(private readonly view: EditorView) {
    this.onKeydown = (event) => {
      if (
        event.key !== 'Enter' ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.shiftKey ||
        event.altKey ||
        event.metaKey ||
        event.ctrlKey
      )
        return
      const {view} = this
      const taken = acceptCompletion(view) || holdEnterForCompletion(view)
      // A menu that is open but too new to accept still swallows the key. 'pending'
      // must not: every keystroke in prose is briefly 'pending', with no popup.
      if (!taken && completionStatus(view.state) !== 'active') return
      // Swallow the key: preventDefault stops the native paragraph;
      // stopImmediatePropagation stops both CM's deferral (its listener is on
      // contentDOM, a descendant) and the window-level split shortcut (bubble phase).
      event.preventDefault()
      event.stopImmediatePropagation()
    }
    view.dom.addEventListener('keydown', this.onKeydown, true)
  }

  destroy() {
    this.view.dom.removeEventListener('keydown', this.onKeydown, true)
  }
}

/** The capture-phase completion-accept plugin. Exported so tests can force it on
 *  regardless of platform (the shipped extension below only attaches it on iOS). */
export const acceptCompletionOnEnterCapture = ViewPlugin.fromClass(AcceptCompletionOnEnterCapture)

/** iOS-only; empty elsewhere (off iOS, CM's completion keymap accepts + stops
 *  Enter before it can reach a window shortcut). */
export const acceptCompletionBeforeIOSDefer: Extension = isIOS() ? acceptCompletionOnEnterCapture : []

/** Keys the EDIT_MODE_CM shortcuts read as outline edits: Enter splits the block,
 *  Tab and Shift+Tab re-nest it, Backspace and Delete at its edges merge it with a
 *  neighbour. */
const OUTLINE_EDIT_KEYS: ReadonlySet<string> = new Set(['Enter', 'Tab', 'Backspace', 'Delete'])

/** `onKeyDown` for a `BlockEditor` holding source, where those keys edit the text
 *  and must not reach the window-level block shortcuts. Pressed with Alt, Ctrl or
 *  Cmd they are left to the app.
 *
 *  Bubble phase on purpose: CodeMirror has run its keymap or deferred it by now, so
 *  its keymap keeps deciding what the key does, and only the way on to window is
 *  cut. Taking the key in the capture phase would mean re-implementing that keymap:
 *  accepting a completion, the next snippet field, a key typed in the search panel. */
export const keepOutlineEditKeysInEditor = (event: ReactKeyboardEvent) => {
  if (event.altKey || event.ctrlKey || event.metaKey) return
  if (OUTLINE_EDIT_KEYS.has(event.key)) event.stopPropagation()
}

/** `@uiw/react-codemirror`'s basic setup as the block editor takes it. What it
 *  doesn't name stays on. Of its keymaps only bracket closing's, fold's and lint's do;
 *  keys and history come from the app, and autocompletion brings its own keymap
 *  whatever this says. */
export const BLOCK_EDITOR_BASIC_SETUP = {
  closeBrackets: true,
  lineNumbers: false,
  foldGutter: false,
  dropCursor: false,
  allowMultipleSelections: false,
  indentOnInput: false,
  highlightSelectionMatches: false,
  searchKeymap: false,
  defaultKeymap: false,
  history: false,
  historyKeymap: false,
  highlightActiveLine: false,
  completionKeymap: false,
} as const satisfies BasicSetupOptions

/** Markdown syntax in the block editor is marked with STATIC classes and
 *  painted from the palette tokens in index.css (`.km-md-*`), so every theme
 *  reaches it — and so can an extension's stylesheet. @uiw's basicSetup
 *  supplies `defaultHighlightStyle` only as a FALLBACK, so removing this
 *  main highlighter leaves light-only hardcoded colors, not no highlighting. */
const markdownHighlightStyle = HighlightStyle.define([
  {tag: tags.url, class: 'km-md-url'},
  {tag: tags.link, class: 'km-md-link'},
  {tag: tags.heading, class: 'km-md-heading'},
  {tag: tags.emphasis, class: 'km-md-emphasis'},
  {tag: tags.strong, class: 'km-md-strong'},
  {tag: tags.strikethrough, class: 'km-md-strikethrough'},
  {tag: tags.monospace, class: 'km-md-code'},
  // The marks themselves: `#`, `**`, `-`, `>`, link brackets, `[ ]`.
  {tag: [tags.processingInstruction, tags.atom], class: 'km-md-mark'},
  // Apparatus that is neither prose nor a mark: `---`, a reference-style
  // link label or a fence's language word, a comment. Not `tags.string`:
  // in markdown it also covers entities and emoji shortcodes, which are text.
  {tag: [tags.contentSeparator, tags.labelName, tags.comment], class: 'km-md-meta'},
])

export const createMinimalMarkdownConfig = (
  pluginExtensions: readonly Extension[] = [],
): Extension[] => {
  const extensions = [
    markdown({addKeymap: false, base: markdownLanguage}),
    syntaxHighlighting(markdownHighlightStyle),
    keymap.of(markdownFormattingKeymap),
    softLineBreakOnBeforeInput,
    acceptCompletionBeforeIOSDefer,
    mdNoQuoteClose,
    // CodeMirror defaults all three input-assist attributes OFF. We opt browser
    // spellcheck and sentence auto-capitalization back ON for prose note-taking
    // (autocorrect stays off — it fights the `[[ ]]`/`(( ))` completion and mangles
    // technical text). autocapitalize only ever influences the SOFT keyboard (the
    // hardware keyboard's caps is a separate iOS setting, not this attribute), and
    // acceptCompletionBeforeIOSDefer's preventDefault leaves it intact (verified
    // on-device).
    EditorView.contentAttributes.of({
      autocapitalize: 'sentences',
      spellcheck: 'true',
    }),
    EditorView.theme({
      '&': {
        // Default CodeMirror styles paint the editor white; setting
        // every typographic property to `inherit` and background to
        // transparent lets the editor blend with the surrounding
        // block, so the active palette (including the selection /
        // focus tints on the parent) shows through cleanly.
        fontSize: 'inherit',
        fontFamily: 'inherit',
        color: 'inherit',
        background: 'transparent',
        lineHeight: 'inherit',
        outline: 'none',
      },
      '&.cm-focused': {outline: 'none'},
      ".cm-scroller": {
        fontFamily: "inherit",
        fontSize: "inherit",
        color: "inherit",
        lineHeight: "inherit",
        // Each block is its own auto-height editor that must never scroll
        // internally — the surrounding page is the only scroll container.
        // CodeMirror's base theme makes `.cm-scroller` `overflow: auto`, and
        // the selection layer reports a few px of phantom scrollHeight beyond
        // the content (the touch selection handles past the last line). On iOS
        // WebKit, dragging a multi-line selection through the last line fires a
        // native scroll-to-selection that scrolls the editor into that phantom
        // gap and leaves `scrollTop` stuck > 0 — the whole block's text appears
        // to shift up by those few px. `clip` makes the scroller a non-scroll
        // container (so scroll-to-selection can't move it) and clips the
        // overhang. Verified on-device (iPad, iOS 26): the shift is gone.
        overflow: "clip",
      },
      '.cm-editor': {outline: 'none'},
      '.cm-focused': {outline: 'none'},
      '.cm-content': {
        padding: '0',
        // CodeMirror's base theme sets caret-color to transparent and
        // relies on the drawSelection extension's painted cursor. We
        // opt out of @uiw/react-codemirror's bundled `light` theme via
        // theme="none", so neither path supplies a visible color on
        // dark palettes. Point both at currentColor (inherited from
        // the surrounding text) so the caret tracks the active theme.
        caretColor: 'currentColor',
      },
      '.cm-line': {padding: '0'},
      '.cm-selectionBackground': {
        backgroundColor: 'hsl(var(--foreground) / 0.15)',
      },
      '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': {
        backgroundColor: 'hsl(var(--primary) / 0.3)',
      },
      /* Caret fix: zero the half-pixel shift, and recolor the drawn
         cursor (default is black) so it's visible against any palette. */
      ".cm-cursor, .cm-dropCursor": {
        marginLeft: "0px",
        borderLeftColor: "currentColor",
      },
    }),
    EditorView.lineWrapping,
  ]

  extensions.push(...pluginExtensions)

  return extensions
}

export const createTypeScriptConfig = (): Extension[] =>
  createSourceEditorConfig(javascript({jsx: true, typescript: true}))

/** An editor for source in `language` rather than a block's markdown. */
export const createSourceEditorConfig = (language: Extension): Extension[] => [
  language,
  EditorView.theme({
    '&': {background: 'transparent', color: 'inherit'},
    '&.cm-focused': {outline: 'none'},
    '.cm-editor': {border: '1px solid hsl(var(--border))', borderRadius: '4px'},
    '.cm-content': {padding: '8px'},
    // Wrapping (below) means no horizontal scroll, so the scroller can be a
    // non-scroll container — same as the markdown block editor. This also
    // avoids the iOS multi-line-selection scroll-shift (see the `.cm-scroller`
    // note in createMinimalMarkdownConfig).
    '.cm-scroller': {overflow: 'clip'},
  }),
  // Wrap long code lines instead of scrolling horizontally — in a narrow
  // outliner column, off-screen horizontal scroll hides content.
  EditorView.lineWrapping,
]

/**
 * These are only a little bit cursed rn, other options for doing this seem more cursed.
 * Basic idea is we're trying to move selection to next or prev line in wrap aware fashion, and
 * if we end up at 0/doc length - we're in the first/last visual line
 */
export function isOnFirstVisualLine(view: EditorView): boolean {
  const selection = view.state.selection.main;           // active range
  const firstVis = view.moveToLineBoundary(selection, false, /*includeWrap*/ true).head;
  return firstVis === 0;
}

export function isOnLastVisualLine(view: EditorView): boolean {
  const selection = view.state.selection.main;
  const lastVis = view.moveToLineBoundary(selection, true, /*includeWrap*/ true).head
  return lastVis === view.state.doc.length;
}

export function getVisualColumn(view: EditorView): number {
  const selection = view.state.selection.main                  // active cursor
  const visualStart = view.moveToLineBoundary(selection, false, true).head
  return selection.head - visualStart                          // code-units from wrap start
}

const BLOCK_ID_IN_PARENS = /\(+[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\)+/gi

/** Moves a caret off a block id, to the end of its reference. The id isn't in
 *  the rendered line someone clicked, and typing inside it breaks the link. */
export const caretOutsideBlockId = (doc: string, pos: number): number => {
  for (const {index, 0: reference} of doc.matchAll(BLOCK_ID_IN_PARENS)) {
    if (index < pos && pos < index + reference.length) return index + reference.length
  }
  return pos
}

export const placeCursorAtCoords = (view: EditorView, coords: {x: number, y: number}) => {
  const pos = view.posAtCoords(coords)      // number | null
  if (pos != null) {
    view.dispatch({selection: {anchor: caretOutsideBlockId(view.state.doc.toString(), pos)}})
  }
}

export function placeCursorAtX(view: EditorView, x: number, takeBottomLine = false) {
  // Find a y just inside the editor
  const rect = view.dom.getBoundingClientRect()
  const y = takeBottomLine ? rect.bottom - 2 : rect.top + 2

  // Translate coords → doc position
  placeCursorAtCoords(view, {x, y})
}

export const getCaretRect = (editorView: EditorView) => {
  const {head} = editorView.state.selection.main
  return editorView.coordsAtPos(head)
}

export const cursorIsAtEnd = (editorView: EditorView) =>
  editorView.state.selection.main.head === editorView.state.doc.length

export const cursorIsAtStart = (editorView: EditorView) =>
  editorView.state.selection.main.head === 0

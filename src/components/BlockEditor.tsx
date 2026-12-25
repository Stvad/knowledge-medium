import CodeMirror, { ExternalChange, ReactCodeMirrorRef, ReactCodeMirrorProps } from '@uiw/react-codemirror'
import { Block } from '../data/block'
import {
  editorSelection,
  exitEditModeForBlock,
  storeEditorSelectionIfFocused,
  type EditorSelectionState,
} from '@/data/properties.js'
import {
  editorFocusRequests,
  liveEditorCaret,
  recordLiveEditorCaret,
  storeTypedEdit,
  subscribeEditStored,
  subscribeEditorFocusRequests,
  typeEdit,
  unstoredEdit,
  type TypedEdit,
} from '@/data/openEditorState.js'
import { useRef, useEffect, useLayoutEffect, useCallback, useMemo, useState, useSyncExternalStore, type Ref } from 'react'
import { useInEditMode, useIsEditing, useUIStateBlock } from '@/data/globalState'
import { debounce } from 'lodash-es'
import { clampSelectionToLength, placeCursorAtX, placeCursorAtCoords } from '@/utils/codemirror.js'
import { useContentRevision } from '@/hooks/block.js'
import { shouldExitEditModeAfterBlur } from '@/utils/dom.js'
import { EditorView, tooltips } from '@codemirror/view'
import { EditorSelection, type Extension } from '@codemirror/state'
import { keyboardAwareScroll } from '@/utils/keyboardAwareScroll.js'
import { useShortcutSurfaceActivations } from '@/extensions/useShortcutSurfaceActivations.js'
import { useBlockContext } from '@/context/block.js'
import { resolveEditModeKeepalive } from '@/components/editModeKeepalive.js'
import { notifyBlockEditSettled } from '@/editor/editSettleSignal.js'
import { editorContentFlushFacet } from '@/editor/contentFlush.js'
import { registerPendingContentFlush } from '@/data/pendingEditorContent.js'
import { dropJournaledEditorText, writeJournaled } from '@/data/pendingEditorJournal.js'
import { showUnsavedEditorText } from '@/components/unsavedEditorText.js'

interface BlockEditorProps extends Omit<ReactCodeMirrorProps, 'value' | 'onChange' | 'onUpdate' | 'onBlur' | 'ref'> {
  block: Block
  ref?: Ref<ReactCodeMirrorRef>
}

export const BlockEditor = ({
  block,
  ref,
  ...codeMirrorProps
}: BlockEditorProps) => {
  const blockEditData = useContentRevision(block)

  const cm = useRef<ReactCodeMirrorRef>(null)
  const [editorView, setEditorView] = useState<EditorView | null>(null)

  const [isEditing] = useIsEditing()
  const inEditMode = useInEditMode(block.id)
  const blockContext = useBlockContext()
  const {editorTooltipParent} = blockContext
  const renderScopeId = typeof blockContext.renderScopeId === 'string'
    ? blockContext.renderScopeId
    : undefined
  // An outgoing editor of this block (its row moved to another parent) may
  // still be saving what was typed in it: this one carries that edit on.
  const [inheritedEdit] = useState(() => unstoredEdit(block))
  const [initialContent] = useState(inheritedEdit?.text ?? blockEditData?.content ?? '')
  // The stored text this editor last showed as its own: what it saved, or
  // adopted. While the view matches it, the view holds nothing the store lacks.
  const lastCommittedContent = useRef(blockEditData?.content ?? '')
  // The latest typed text, from the keystroke until its own write is stored.
  // Meanwhile a stored change can be an echo of an older write of this editor,
  // and comparing texts can't tell: typing back to the last committed text
  // looks the same as not having typed.
  const unsavedEdit = useRef<TypedEdit | null>(inheritedEdit ?? null)
  const uiStateBlock = useUIStateBlock()
  const focusRequestId = useSyncExternalStore(
    subscribeEditorFocusRequests,
    useCallback(() => editorFocusRequests(uiStateBlock), [uiStateBlock]),
  )

  // The last text the debounce below handed to a write.
  const lastHandedContent = useRef<string | null>(null)

  /** Show the stored content if someone else changed it, unless the view holds
   *  text the store lacks: that text's own write is still to come and wins.
   *  Which of two versions is newer is the cache's call (`applyIfNewer`): it
   *  takes a synced row that ties on `updatedAt`, so refusing one here would
   *  leave this editor on old text, to be saved over that row. */
  const adoptStoredContent = useCallback(() => {
    const view = cm.current?.view
    const stored = block.peek()
    if (!view || !stored) return
    if (unsavedEdit.current) {
      if (!unsavedEdit.current.stored) return
      lastCommittedContent.current = unsavedEdit.current.text
      unsavedEdit.current = null
    }
    const live = view.state.doc.toString()
    if (live === stored.content) {
      lastCommittedContent.current = stored.content
      return
    }
    // The view differs from what was saved without the user having typed: a
    // paste shows its text ahead of its own transaction.
    if (live !== lastCommittedContent.current) return
    view.dispatch({
      changes: {from: 0, to: live.length, insert: stored.content},
      // Clamped because the new text can end before the cursor. Leaving the
      // selection out would collapse it to 0, as it sits inside the replaced
      // range.
      selection: clampSelectionToLength(view.state.selection, stored.content.length),
      // Not typing: saving it back would commit a no-op, which clears redo.
      annotations: ExternalChange.of(true),
    })
    lastCommittedContent.current = stored.content
    lastHandedContent.current = null
  }, [block])

  // A write from elsewhere may have been skipped while this view's edit was in
  // flight, saved by this editor or by the one it was inherited from.
  useLayoutEffect(() => subscribeEditStored(adoptStoredContent), [adoptStoredContent])

  const pushChange = useRef(
    // eslint-disable-next-line react-hooks/refs -- the body runs when the debounce fires, never during render
    debounce((edit: TypedEdit) => {
      const bases = [lastCommittedContent.current, lastHandedContent.current]
      lastHandedContent.current = edit.text
      void storeTypedEdit(block, edit, () => saveEditorText(block, edit.text, bases))
    }, 300),
  ).current

  // A cross-block navigation writes its target's selection with the focus
  // move, and this write can fire at any point of it — on the debounce, or
  // from `flushDebouncers` as this editor unmounts — so it skips once focus
  // has moved (see storeEditorSelectionIfFocused).
  const pushSelection = useRef(
    debounce((selection: EditorSelectionState) => {
      void storeEditorSelectionIfFocused(uiStateBlock, selection, renderScopeId)
    }, 150),
  ).current

  const flushDebouncers = useCallback(() => {
    pushChange.flush()
    pushSelection.flush()
  }, [pushChange, pushSelection])

  // Layout (not passive) effect: layout cleanups run BEFORE React
  // detaches the host nodes, so by the time anyone observes the editor
  // DOM as disconnected, the pending content/selection writes are
  // already enqueued ahead of them on the FIFO write lock. The
  // supertags failure-restore path relies on exactly this ordering —
  // with a passive cleanup there is a one-frame window where the view
  // is detached but the deletion never persisted, and a
  // restore-vs-flush race can drop the user's text.
  useLayoutEffect(() => flushDebouncers, [flushDebouncers])

  // Content only: whoever reads "not being edited" needs the text stored, not
  // the selection, and flushing the selection too would queue one more
  // transaction ahead of the focus write.
  const flushContent = useCallback(() => { pushChange.flush() }, [pushChange])
  useLayoutEffect(() => registerPendingContentFlush(flushContent), [flushContent])

  // Leaving this block's editor (unmount / block switch) is the "done
  // editing" signal. The debounced content commit above may still be in
  // flight when this fires.
  useEffect(() => () => notifyBlockEditSettled(block.id), [block.id])

  useEffect(() => {
    if (blockEditData && editorView) adoptStoredContent()
  }, [blockEditData, editorView, adoptStoredContent])

  // Focus in place, in the task of the commit that swaps editors: that commit
  // unmounts the editor edit mode is leaving, so until this runs nothing
  // editable has focus and typed keys are dropped. A rAF here drops exactly
  // the keys typed right after Enter or a navigation, since the browser
  // dispatches input queued during the swap before the next frame.
  // `editorView` arrives via commit-phase state updates, which React flushes
  // within that task. A layout rather than passive effect is defence in
  // depth: the swap renders on the sync lane, whose passive effects flush in
  // that task too, but a layout effect does not depend on the lane.
  useLayoutEffect(() => {
    if (!isEditing || !inEditMode || !editorView) return

    // The user may be typing in an editor that has focus: its caret is theirs.
    const hadFocus = editorView.hasFocus
    editorView.focus()

    const live = liveEditorCaret(uiStateBlock)
    const selection = live?.blockId === block.id ? live : uiStateBlock.peekProperty(editorSelection)
    if (!hadFocus && selection?.blockId === block.id) {
      if (selection.x !== undefined && selection.y !== undefined) {
        placeCursorAtCoords(editorView, {x: selection.x, y: selection.y})
      } else if (selection.x !== undefined) {
        placeCursorAtX(editorView, selection.x, selection.line === 'last')
      } else if (selection.start !== undefined) {
        // The stored selection is debounce-persisted and can outlive
        // a doc-shrinking dispatch (e.g. the supertags `#`
        // autocomplete deleting its trigger text) — clamp it (see
        // clampSelectionToLength, shared with the adoption path
        // above).
        editorView.dispatch({selection: clampSelectionToLength(
          EditorSelection.single(selection.start, selection.end ?? selection.start),
          editorView.state.doc.length,
        )})
      }
    }

    // Pull the caret into view on edit-entry. `view.focus()` uses
    // preventScroll (CodeMirror's default), so nothing else scrolls
    // here — and when the on-screen keyboard is already up (tapping a
    // second block while editing) no visualViewport resize fires for
    // keyboardAwareScroll's plugin to catch, making this the only
    // chance to lift the caret above the keyboard. The scrollMargins
    // contributed by keyboardAwareScroll keep that landing keyboard-
    // aware; on desktop the margin is 0 and this is a cheap no-op for
    // an already-visible caret.
    editorView.dispatch({
      effects: EditorView.scrollIntoView(editorView.state.selection.main.head),
    })
  }, [block.id, editorView, focusRequestId, inEditMode, isEditing, uiStateBlock])

  // Activate the EDIT_MODE_CM shortcut surface so actions bound to that
  // context (Escape, Tab, etc.) fire whenever this editor is mounted — for any
  // consumer (markdown editor, extension editor, future). A consumer holding
  // source opts out of the outline-edit keys: keepOutlineEditKeysInEditor.
  const shortcutSurfaceOptions = useMemo(() => ({editorView: editorView ?? undefined}), [editorView])
  useShortcutSurfaceActivations(block, 'codemirror', shortcutSurfaceOptions)

  // Every block editor gets keyboard-aware scrolling so the caret stays
  // above the on-screen keyboard (see keyboardAwareScroll). Prepended so
  // a caller-supplied extension can still override anything if it needs to.
  const {extensions: providedExtensions, ...restCodeMirrorProps} = codeMirrorProps
  const mergedExtensions = useMemo<Extension[]>(
    // Publish this editor's content flush into the view so completion
    // sources can persist pending keystrokes at accept time (see
    // contentFlush.ts). `flushDebouncers` is a stable ref-backed
    // callback, so this doesn't churn the config.
    () => [
      keyboardAwareScroll(),
      // The facet only STORES the flush callback for completion sources
      // to invoke later — it isn't called during render. `flushDebouncers`
      // is a stable ref-backed callback (same identity across renders).
      // eslint-disable-next-line react-hooks/refs -- facet stores, never calls during render
      editorContentFlushFacet.of(flushDebouncers),
      ...(providedExtensions ?? []),
      editorTooltipParent ? tooltips({parent: editorTooltipParent}) : [],
    ],
    [providedExtensions, flushDebouncers, editorTooltipParent],
  )

  if (!blockEditData) return null

  const forwardRefValue = (value: ReactCodeMirrorRef | null) => {
    if (!ref) return

    if (typeof ref === 'function') {
      ref(value)
    } else {
      ref.current = value
    }
  }

  return (
    <CodeMirror
      // `theme="none"` opts out of @uiw/react-codemirror's bundled
      // light-mode theme — that theme paints .cm-editor and .cm-content
      // white, which leaks through every block in any palette other
      // than plain white. Our own `createMinimalMarkdownConfig` sets
      // background: transparent so the surrounding block's palette
      // shows through. Callers can still pass `theme` via the spread
      // below to force a specific look.
      theme="none"
      ref={(value) => {
        cm.current = value
        setEditorView(value?.view ?? null)
        forwardRefValue(value)
      }}
      // CodeMirror is uncontrolled here — we feed the *first-render*
      // content via initialContent and apply later updates by dispatching
      // changes (see the useEffect above).
      value={initialContent}
      onChange={(text) => {
        unsavedEdit.current = typeEdit(block, text)
        pushChange(unsavedEdit.current)
      }}
      onUpdate={(viewUpdate) => {
        if (viewUpdate.selectionSet) {
          const {from, to} = viewUpdate.state.selection.main
          const caret = {blockId: block.id, start: from, end: to}
          recordLiveEditorCaret(uiStateBlock, caret)
          pushSelection(caret)
        }
      }}
      onBlur={() => {
        flushDebouncers()
        requestAnimationFrame(() => {
          if (!document.hasFocus() || !shouldExitEditModeAfterBlur(document.activeElement)) return
          // A keepalive hold (mobile toolbar around structural actions /
          // the file picker, or the command palette while open) means a
          // surface pulled focus without intending to end editing. Honor
          // it instead of exiting: 'refocus' snaps focus back to the
          // editor (the focus loss was incidental), 'yield' leaves focus
          // alone (a surface owns it and refocuses us on close). See
          // editModeKeepalive.
          const keepalive = resolveEditModeKeepalive()
          if (keepalive === 'refocus') {
            cm.current?.view?.focus()
            return
          }
          if (keepalive === 'yield') return
          // Clear edit mode only if THIS block still owns it. A block→block
          // tap may have already handed edit mode to the tapped block; an
          // unconditional clear would race that handoff and drop it (the
          // "keyboard hides / needs a second tap" bug). See exitEditModeForBlock.
          void exitEditModeForBlock(uiStateBlock, block.id, renderScopeId)
        })
      }}
      extensions={mergedExtensions}
      {...restCodeMirrorProps}
    />
  )
}

BlockEditor.displayName = 'BlockEditor'

/** Store `content` in `block`, journaled until it is (`writeJournaled`).
 *  `bases` are the stored contents it was typed over. Text a deleted block
 *  refuses stays journaled while the user reads it in a toast, until they copy
 *  it or close the toast. Starts the write synchronously. */
const saveEditorText = async (
  block: Block,
  content: string,
  bases: ReadonlyArray<string | null>,
): Promise<boolean> => {
  const workspaceId = block.peek()?.workspaceId ?? block.repo.activeWorkspaceId
  if (workspaceId === null) {
    await block.setContent(content)
    return true
  }
  const entry = {
    blockId: block.id,
    workspaceId,
    userId: block.repo.user.id,
    content,
    bases: [...new Set(bases.filter((base): base is string => base !== null))],
  }
  const refused = await writeJournaled(entry, () => block.setContent(content))
  if (refused) {
    showUnsavedEditorText(content, 'This block was deleted before your last edit was saved.', () =>
      dropJournaledEditorText(refused))
  }
  return refused === null
}

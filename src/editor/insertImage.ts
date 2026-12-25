/**
 * Pick image file(s) from the OS and insert their captured `((assetBlockId))`
 * reference(s) at the editor's caret — the editor-layer counterpart to the
 * paste path, reusable from any edit-mode surface (the mobile keyboard toolbar
 * button, the command palette, a future desktop button).
 *
 * It deliberately owns the whole awkward async-picker dance so callers don't
 * have to: snapshot the caret up front (the picker blurs the editor), hold edit
 * mode alive across the round-trip, capture through the shared media seam, and
 * refocus when done. Capture goes through {@link captureMediaVerb} (the
 * attachments plugin's effect) so byte storage / upload / content-dedup live in
 * exactly one place and this never imports the plugin.
 */
import { EditorSelection } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { ChangeScope } from '@/data/api'
import type { Block } from '@/data/block.js'
import { holdsSource, takesTextEdit } from '@/data/blockTypes'
import type { Repo } from '@/data/repo.js'
import { gestureFailureMessage, workspaceOfBlock } from '@/data/workspaceBinding.js'
import { captureMediaVerb } from '@/paste/captureMediaVerb.js'
import { resolveEditModeKeepalive, withEditModeKeepalive } from '@/components/editModeKeepalive.js'
import { showError } from '@/utils/toast.js'

export const INSERT_IMAGE_ACTION_ID = 'edit.cm.insert_image'
/** Normal-mode variant (no caret) — appends the image to the focused block. */
export const INSERT_IMAGE_NORMAL_MODE_ACTION_ID = 'insert_image'

/** Open the OS file picker for image(s); resolves with the chosen files, or an
 *  empty array if the user dismissed it. MUST be called synchronously inside a
 *  user gesture (it clicks a transient `<input>` before returning) or the
 *  browser won't open the picker. */
function pickImageFiles(): Promise<File[]> {
  return new Promise<File[]>(resolve => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = 'image/*'
    input.multiple = true
    // Off-screen-in-document rather than detached: some browsers only open the
    // picker for an input that's actually in the document.
    input.style.position = 'fixed'
    input.style.left = '-9999px'
    let settled = false
    let backstop = 0
    const cleanup = (files: File[]) => {
      if (settled) return
      settled = true
      input.removeEventListener('change', onChange)
      input.removeEventListener('cancel', onCancel)
      window.removeEventListener('focus', onWindowFocus)
      window.clearTimeout(backstop)
      input.remove()
      resolve(files)
    }
    const onChange = () => cleanup(input.files ? Array.from(input.files) : [])
    const onCancel = () => cleanup([])
    // Dismissal fallback. The `cancel` event isn't fired by older iOS Safari /
    // WebViews (< Safari 16.4), so a dismissed picker would otherwise resolve
    // neither `change` nor `cancel` — hanging the promise and leaking the
    // caller's edit-mode keepalive (pinning edit mode app-wide). So when focus
    // returns to the window with no files chosen, treat it as a dismissal,
    // deferred a tick so a real `change` (which populates `input.files` first)
    // wins.
    //
    // Known trade-off: alt-tabbing back while the picker is still open can
    // false-cancel and drop a subsequent selection — recoverable by re-picking,
    // and far better than a hung promise. We deliberately do NOT gate this on a
    // prior window `blur`: the cancel-less WebViews this exists for may not fire
    // one when the picker opens, which would suppress the release on exactly the
    // environments that need it.
    const onWindowFocus = () => {
      window.setTimeout(() => {
        if (!input.files || input.files.length === 0) cleanup([])
      }, 300)
    }
    // Absolute backstop: guarantee the promise resolves (and the keepalive
    // releases) even in an environment that fires neither `cancel` nor window
    // `focus`. Generous so a slow real pick — which still resolves via `change` —
    // is never cut short; only a truly event-less dismissal waits this out.
    backstop = window.setTimeout(() => cleanup([]), 3 * 60_000)
    input.addEventListener('change', onChange)
    input.addEventListener('cancel', onCancel)
    window.addEventListener('focus', onWindowFocus)
    document.body.appendChild(input)
    input.click()
  })
}

/** Append reference text to a block's content on its own line(s), one per line as
 *  the paste path separates them. Reads the row it writes in the same tx: the picker
 *  stays open while an edit, a delete or a type change syncs in, and a deleted or
 *  source block is left alone. Shared by the normal-mode append and the edit-mode
 *  editor-unmounted fallback. */
async function appendReferencesToBlock(block: Block, references: readonly string[]): Promise<void> {
  const appended = await block.repo.tx(async tx => {
    const row = await tx.get(block.id)
    if (!takesTextEdit(row)) return false
    const refsText = references.join('\n')
    // Trim trailing whitespace so the append doesn't open a blank line (or strand
    // a whitespace-only block before the image).
    const base = row.content.replace(/\s+$/, '')
    await tx.update(block.id, {content: base ? `${base}\n${refsText}` : refsText})
    return true
  }, {scope: ChangeScope.BlockDefault, description: 'insert image'})
  if (!appended) showError('Could not add the image: its block was deleted or no longer takes text.')
}

/** Insert the captured references for an edit-mode pick. With a live editor,
 *  insert at the editor's CURRENT selection — read NOW, not from a stale
 *  pre-picker snapshot: the doc can change while the picker is open (a remote
 *  edit, or the editor's own late commit), and CodeMirror has already remapped
 *  its selection through that change. Inserting at a stale offset could land
 *  mid-word or *inside* an existing `((ref))` and corrupt it. If the editor
 *  unmounted while the picker was open there's no trustworthy caret left, so
 *  append to the block rather than splice at a stale position. Exported for
 *  tests. */
export async function insertReferences(
  editorView: EditorView,
  block: Block,
  references: readonly string[],
): Promise<void> {
  if (editorView.dom.isConnected) {
    const insertText = references.join('\n')
    const { from, to } = editorView.state.selection.main
    editorView.dispatch({
      changes: { from, to, insert: insertText },
      selection: EditorSelection.cursor(from + insertText.length),
    })
    editorView.focus()
    return
  }
  await appendReferencesToBlock(block, references)
}

/** `block`'s workspace, or null after telling the user the block is gone. */
const imageWorkspace = (block: Block): string | null => {
  const workspaceId = workspaceOfBlock(block)
  if (!workspaceId) showError('Could not attach the image: its block was deleted.')
  return workspaceId
}

/** Pick image files for `block`, capture them into its workspace, and hand their
 *  references to `insert`. Reaches the picker synchronously. */
async function pickImagesFor(block: Block, insert: (references: readonly string[]) => Promise<void>): Promise<void> {
  if (!imageWorkspace(block)) return
  const files = await pickImageFiles()
  if (files.length === 0) return
  // Again, before anything is stored: the block can be deleted while the picker is open.
  const workspaceId = imageWorkspace(block)
  if (!workspaceId) return
  const references = await captureFilesToReferences(block.repo, workspaceId, files)
  if (references.length === 0) return
  try {
    await insert(references)
  } catch (error) {
    console.warn('[insertImage] insert failed', error)
    showError(gestureFailureMessage(error, 'Could not add the image to the block.'))
  }
}

/** Capture already-read files into `((assetBlockId))` reference strings via the
 *  shared media seam. Returns [] when there's nothing to insert (no runtime) or
 *  when capture failed. Per-file failures the impl anticipates (oversize, locked
 *  workspace) come back as a resolved outcome and are toasted there — but
 *  `captureMediaVerb` is `onError: 'rethrow'`, so an UNEXPECTED throw (e.g. a
 *  file the OS revoked between pick and read) would otherwise surface nowhere:
 *  both callers only `console.error` a rejection. Catch it here and toast, so a
 *  failed capture never silently swallows the user's pick. */
async function captureFilesToReferences(repo: Repo, workspaceId: string, files: readonly File[]): Promise<string[]> {
  const runtime = repo.facetRuntime
  if (!runtime) return []
  try {
    const { references } = await captureMediaVerb.run(runtime, { repo, workspaceId, files: [...files] })
    return [...references]
  } catch (error) {
    console.warn('[insertImage] media capture failed', error)
    showError(gestureFailureMessage(error, 'Could not attach the image.'))
    return []
  }
}

/** Pick image file(s) and insert their captured references at the editor's
 *  caret. MUST be reached synchronously from a user gesture (it clicks the
 *  picker before its first await) so the OS picker actually opens. Source
 *  content takes no image, so a source block refuses before the picker. */
export async function pickAndInsertImages(
  { editorView, block }: { editorView: EditorView; block: Block },
): Promise<void> {
  if (holdsSource(block)) return
  try {
    // Keep edit mode alive across the picker: it blurs the editor, and the
    // deferred exit-on-blur would otherwise see focus on the file input (or, on
    // return, on nothing) and tear edit mode down. 'refocus' keeps edit mode AND
    // snaps focus back; withEditModeKeepalive holds it past the round-trip and
    // the late post-insert commit. See editModeKeepalive.
    await withEditModeKeepalive('refocus', () =>
      pickImagesFor(block, references => insertReferences(editorView, block, references)))
  } finally {
    requestAnimationFrame(() => {
      // Don't pull focus back if another surface (an open palette holding a
      // 'yield-focus' keepalive) owns it — mirror the blur handler's
      // yield-over-refocus precedence. Skip a torn-down editor.
      if (resolveEditModeKeepalive() !== 'yield' && editorView.dom.isConnected) {
        editorView.focus()
      }
    })
  }
}

/** Pick image file(s) and append their captured references to a block's
 *  content — the normal-mode counterpart to {@link pickAndInsertImages}, for
 *  when there's no editor/caret (a focused-but-not-editing block). No keepalive:
 *  there's no edit-mode session to preserve. Appends on its own line(s) — the
 *  image renders inline after the block's existing content, matching the
 *  at-caret insert's "inline in this block" semantics. MUST be reached
 *  synchronously from a user gesture so the picker opens. */
export async function pickImagesIntoBlock(block: Block): Promise<void> {
  if (holdsSource(block)) return
  await pickImagesFor(block, references => appendReferencesToBlock(block, references))
}

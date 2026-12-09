import {useEffect, useMemo, useRef, useState, type KeyboardEvent} from 'react'
import {deleteCharBackward, deleteCharForward, insertNewlineAndIndent} from '@codemirror/commands'
import {html} from '@codemirror/lang-html'
import {keymap} from '@codemirror/view'
import {CodeXml, Maximize2, Minimize2} from 'lucide-react'
import {BlockEditor} from '@/components/BlockEditor.js'
import {ReferenceLink} from '@/components/references/ReferenceLink.tsx'
import {EXTENSION_TYPE, HTML_DOCUMENT_TYPE} from '@/data/blockTypes'
import {useInEditMode} from '@/data/globalState.js'
import type {
  BlockContentRendererContribution,
  BlockLayout,
  BlockLayoutContribution,
} from '@/extensions/blockInteraction.js'
import {defineVariant} from '@/facets/variantFacet.js'
import {useContent} from '@/hooks/block.js'
import type {BlockRenderer, BlockRendererProps} from '@/types.js'
import {BLOCK_EDITOR_BASIC_SETUP, createSourceEditorConfig, keepOutlineEditKeysInEditor} from '@/utils/codemirror.js'
import {cn} from '@/lib/utils.js'
import {showError} from '@/utils/toast.js'
import {confirmRunScripts} from './confirmRunScripts.tsx'
import {AnnotatedFrame} from './frameAnnotations.tsx'
import {useDocumentScripts} from './useDocumentScripts.ts'

const STRIP_ACTION = 'rounded px-1 text-foreground hover:bg-muted'

/** The strip above the frame is the app's own, drawn where a document cannot
 *  reach: it is the only place scripts can be allowed from, and it is the click
 *  target for editing, since clicks inside the frame never reach the block.
 *  "Edit source" is not a button: a plain click on it falls through to the
 *  block's own click-to-edit. */
export const HtmlDocumentView = ({block}: BlockRendererProps) => {
  const source = useContent(block)
  const {mode, allow, stop} = useDocumentScripts(block.id, source)
  const [asking, setAsking] = useState(false)
  const [fullscreen, setFullscreen] = useState<'native' | 'dialog' | null>(null)
  const expanded = fullscreen !== null
  const box = useRef<HTMLDivElement>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const view = box.current
    if (!view) return
    const syncFullscreen = () => setFullscreen(document.fullscreenElement === view ? 'native' : null)
    view.addEventListener('fullscreenchange', syncFullscreen)
    return () => view.removeEventListener('fullscreenchange', syncFullscreen)
  }, [])

  const toggleFullscreen = async (button: HTMLButtonElement) => {
    const view = box.current
    const fallback = dialog.current
    if (!view || !fallback) return
    try {
      if (document.fullscreenElement === view) await document.exitFullscreen()
      else if (fallback.open) fallback.close()
      else if (document.fullscreenEnabled) await view.requestFullscreen()
      else {
        fallback.showModal()
        button.focus({preventScroll: true})
        setFullscreen('dialog')
      }
    } catch (error) {
      console.error('html-document: could not toggle full screen', error)
      showError('Could not toggle full screen')
    }
  }

  const askThenRun = async (run: () => void) => {
    setAsking(true)
    // To the top, so the dialog in the middle of the screen doesn't cover the ring.
    box.current?.scrollIntoView({block: 'start'})
    const confirmed = await confirmRunScripts()
    setAsking(false)
    if (confirmed) run()
  }
  const fullscreenLabel = expanded ? 'Exit full screen' : 'Full screen'
  // Global workspace shortcuts still run in app modals. Fullscreen covers their UI.
  const containKey = expanded ? (event: KeyboardEvent) => event.stopPropagation() : undefined
  return (
    // Keep the dialog visible inline so either top-layer API can expand the same frame.
    <dialog
      ref={dialog}
      role={fullscreen === 'dialog' ? undefined : 'presentation'}
      aria-label={fullscreen === 'dialog' ? 'HTML document' : undefined}
      onClose={() => setFullscreen(null)}
      onKeyDown={containKey}
      onKeyUp={containKey}
      style={{display: 'block'}}
      className={cn(
        'static m-0 w-full max-w-none border-0 bg-transparent p-0 text-foreground',
        fullscreen === 'dialog' && 'fixed inset-0 h-dvh max-h-none overflow-hidden',
      )}
    >
      <div ref={box} data-block-interaction={expanded ? 'ignore' : undefined} className={cn(
        'w-full scroll-mt-16 overflow-hidden rounded-md border border-border',
        expanded && 'grid h-full grid-rows-[auto_minmax(0,1fr)] rounded-none border-0 bg-background',
        expanded && 'pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)]',
        // Native fullscreen hides the status bar, so the top inset is only a camera cutout and the
        // header sits in it; under the dialog fallback a real status bar still covers that band.
        fullscreen === 'dialog' && 'pt-[env(safe-area-inset-top)]',
        asking && 'ring-4 ring-primary',
      )}>
        <div className={cn(
          'flex items-center justify-between gap-2 border-b border-border bg-muted/40 px-2 py-0.5 text-xs text-muted-foreground select-none',
          fullscreen === 'native' && 'min-h-[env(safe-area-inset-top)]',
        )}>
          <span role="img" aria-label="HTML document" title="HTML document" className="flex">
            <CodeXml className="size-3.5"/>
          </span>
          <span className="flex items-center gap-2">
            {allow && !expanded && <button type="button" className={STRIP_ACTION} onClick={() => void askThenRun(allow)}>Run scripts</button>}
            {stop && <button type="button" className={STRIP_ACTION} onClick={stop}>Stop scripts</button>}
            {!block.repo.isReadOnly && !expanded && <span>Edit source</span>}
            <button
              type="button"
              aria-label={fullscreenLabel}
              title={fullscreenLabel}
              className={cn(STRIP_ACTION, 'grid size-6 place-items-center p-0', expanded && 'size-9')}
              onClick={event => void toggleFullscreen(event.currentTarget)}
            >
              {expanded ? <Minimize2 className="size-4"/> : <Maximize2 className="size-3.5"/>}
            </button>
          </span>
        </div>
        <AnnotatedFrame blockId={block.id} source={source} scripts={mode} expanded={expanded}/>
      </div>
    </dialog>
  )
}

/** Only what edits the text. The rest of CodeMirror's default keymap stays off, as in
 *  the markdown editor, so a chord means what it does in any other block and arrows
 *  leave the block at its edges. */
const SOURCE_KEYS = keymap.of([
  {key: 'Enter', run: insertNewlineAndIndent, shift: insertNewlineAndIndent},
  {key: 'Backspace', run: deleteCharBackward, shift: deleteCharBackward},
  {key: 'Delete', run: deleteCharForward},
])

export const HtmlSourceEditor = ({block}: BlockRendererProps) => {
  // Auto-closing doubles every closing tag typed by hand. Source stays as written.
  const extensions = useMemo(() => [...createSourceEditorConfig(html({autoCloseTags: false})), SOURCE_KEYS], [])
  return (
    <BlockEditor
      block={block}
      extensions={extensions}
      className="w-full rounded-md border border-border"
      basicSetup={BLOCK_EDITOR_BASIC_SETUP}
      onKeyDown={keepOutlineEditKeysInEditor}
    />
  )
}

/** Picks at render time so the variant's identity stays stable across edit-mode
 *  toggles (see `plain-outliner/interactions.tsx`). Leaving the editor restarts
 *  the document, which picks up the edit. */
const HtmlDocumentContent: BlockRenderer = props =>
  useInEditMode(props.block.id)
    ? <HtmlSourceEditor {...props}/>
    : <HtmlDocumentView {...props}/>
HtmlDocumentContent.displayName = 'HtmlDocumentContent'

/** An extension's source is what its reviewer reads before trusting it, so a
 *  block that is also an extension stays in the extension viewer: tagging one
 *  must not swap that for a page of the tagger's choosing. */
export const htmlDocumentContentContribution: BlockContentRendererContribution = ctx =>
  ctx.types.includes(HTML_DOCUMENT_TYPE) && !ctx.types.includes(EXTENSION_TYPE)
    ? defineVariant('html-document.frame', 'HTML document', HtmlDocumentContent)
    : null

const HtmlDocumentReference: BlockLayout = ({block}) => (
  <ReferenceLink block={block}>HTML document</ReferenceLink>
)

/** A `((id))` citation reads the block's raw content, which here would drop the
 *  whole source into a line of text. An embed still gets the frame. */
export const htmlDocumentReferenceLayout: BlockLayoutContribution = ctx =>
  ctx.blockContext?.isReference && ctx.types.includes(HTML_DOCUMENT_TYPE)
    ? {id: 'html-document.reference', label: 'HTML document reference', render: HtmlDocumentReference}
    : null

import { useContext, useMemo, type ClipboardEvent } from 'react'
import { PropertyDisplayScopeContext } from '@/context/propertyDisplay'
import {
  isInteractiveContentEvent,
  type BlockShellDecoratorContribution,
  type BlockShellDecoratorProps,
  type BlockShellState,
} from '@/extensions/blockInteraction.js'
import { useAppRuntime } from '@/extensions/runtimeContext.js'
import { focusBlock, isFocusedBlock } from '@/data/properties.js'
import { workspaceOfBlock } from '@/data/workspaceBinding.js'
import { readClipboardContent, shellPasteRequest } from '@/paste/clipboard.js'
import { pasteArmedCut, pasteResolvedDecision, resolvePasteWithMediaCapture } from '@/paste/operations.js'

/**
 * Block-shell paste, as a shell decorator rather than a hardcoded handler on the
 * block wrapper. Contributing `onPaste` here (instead of baking it into
 * `DefaultBlockRenderer`'s shell props) puts paste on the same footing as the
 * other interactions — click (`blockClickHandlersFacet`), selection/focus (their
 * own shell decorators) — so it composes, can be overridden/disabled per the
 * plugin toggle, and keeps the renderer out of the paste/media plumbing.
 *
 * Fires only on the FOCUSED block, NOT in edit mode (the editor owns paste then).
 * Reads live focus at fire time via `isFocusedBlock` (peekProperty) rather than
 * capturing reactive focus, so the closure stays stable.
 */
export function BlockPasteShellDecorator({
  resolveContext,
  state,
  children,
}: BlockShellDecoratorProps) {
  const runtime = useAppRuntime()
  const { block, repo, uiStateBlock, scopeRootId, blockContext } = resolveContext
  const propertyDisplay = useContext(PropertyDisplayScopeContext)
  const renderScopeId = typeof blockContext?.renderScopeId === 'string'
    ? blockContext.renderScopeId
    : undefined

  const handlePaste = useMemo(
    () => async (e: ClipboardEvent<HTMLElement>) => {
      if (e.defaultPrevented || isInteractiveContentEvent(e)) return
      if (!isFocusedBlock(uiStateBlock, block.id, renderScopeId)) return

      e.preventDefault()
      const content = readClipboardContent(e.clipboardData)
      if (!content) return

      const surface = {scopeRootId, propertyDisplay, renderScopeId}
      const cutPaste = await pasteArmedCut(content.text, block, repo, surface)
      if (cutPaste) {
        if (cutPaste.kind === 'moved' && cutPaste.blocks[0]) {
          void focusBlock(uiStateBlock, cutPaste.blocks[0].id, { renderScopeId })
        }
        return
      }

      // Block-shell paste (block focused, NOT in edit mode) has no text caret. Resolve
      // the decision, capturing any pasted media first (its reference text is spliced
      // in, landing per the text policy — NOT a forced child). `null` ⇒ nothing to paste.
      const workspaceId = workspaceOfBlock(block)
      const resolved = await resolvePasteWithMediaCapture(runtime, shellPasteRequest(content, block), { repo, workspaceId })
      if (!resolved) return
      const pasted = await pasteResolvedDecision(resolved, block, repo, surface)
      if (pasted[0]) {
        void focusBlock(uiStateBlock, pasted[0].id, { renderScopeId })
      }
    },
    [block, propertyDisplay, renderScopeId, repo, runtime, scopeRootId, uiStateBlock],
  )

  const nextState = useMemo<BlockShellState>(
    () => ({
      shellProps: {
        ...state.shellProps,
        onPaste: (event) => { void handlePaste(event) },
      },
      shortcutSurfaceOptions: state.shortcutSurfaceOptions,
    }),
    [state, handlePaste],
  )

  return <>{children(nextState)}</>
}

export const blockPasteShellDecorator: BlockShellDecoratorContribution = () =>
  BlockPasteShellDecorator

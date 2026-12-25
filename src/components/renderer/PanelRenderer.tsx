import { BlockComponent } from '@/components/BlockComponent.js'
import { BlockRendererProps } from '@/types.js'
import { NestedBlockContextProvider, useBlockContext } from '@/context/block.js'
import { PropertyDisplayScope } from '@/components/propertyDisplay/PropertyDisplayScope'
import { Button } from '@/components/ui/button.js'
import { ChevronLeft, ChevronRight, Maximize2, Minimize2, X } from 'lucide-react'
import {
  focusedBlockLocationProp,
  isPanelRowMaximized,
  panelRowViewMode,
  peekFocusedBlockLocation,
  scrollTopProp,
} from '@/data/properties.js'
import { useIsActivePanel, useSelectionState } from '@/data/globalState'
import { useRepo } from '@/context/repo'
import { getActionKeyHint, shortcutTitle } from '@/shortcuts/actionKeyHints.js'
import {
  CLOSE_CURRENT_PANEL_ACTION_ID,
  EDIT_MODE_CM_ACTION_PREFIX,
  TOGGLE_MAXIMIZE_PANEL_ACTION_ID,
} from '@/shortcuts/defaultShortcuts.js'
import { formatChord } from '@/shortcuts/formatChord.js'
import { useActionContext } from '@/shortcuts/useActionContext'
import { useEffectiveActions } from '@/shortcuts/useActionDiscovery.js'
import { ActionContextTypes, type ActionConfig } from '@/shortcuts/types'
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import { PanelControlsContext } from '@/context/panelControls'
import { PropertyDisplayScopeContext } from '@/context/propertyDisplay'
import { useHandle } from '@/hooks/block.js'
import { useAppRuntime } from '@/extensions/runtimeContext.js'
import { panelMountsFacet } from '@/extensions/core.js'
import { ExtensionRenderBoundary } from '@/extensions/ExtensionRenderBoundary.js'
import { FocusedRowLazyMount } from '@/components/util/FocusedRowLazyMount.js'
import {
  goBackInPanel,
  goForwardInPanel,
  panelHistory,
  usePanelHistory,
  type VisitState,
} from '@/utils/panelHistory.js'
import { alignScrollportToRow } from '@/utils/panelScrollAnchor.js'
import { isMobileViewport } from '@/utils/viewport.js'
import {
  activatePanelRow,
  deletePanelRow,
  panelBlockId,
  togglePanelMaximized,
} from '@/utils/panelLayoutProjection.js'
import { outlineRenderScopeId, panelRenderScopeId } from '@/utils/renderScope.js'
import { prefersReducedMotion } from '@/utils/reducedMotion.js'
import type { MouseEvent, PointerEvent } from 'react'

const SCROLL_WRITE_DELAY_MS = 200
const PAGE_FADE_MS = 150
const PANEL_ACTION_BUTTON_CLASS =
  'pointer-events-auto h-6 w-6 bg-background/60 text-muted-foreground hover:bg-accent hover:text-foreground'
const PANEL_HISTORY_BUTTON_CLASS =
  `${PANEL_ACTION_BUTTON_CLASS} disabled:text-muted-foreground/40 disabled:hover:bg-background/60 disabled:hover:text-muted-foreground/40`

function PanelMultiSelectActionContext({scopeRootId}: {scopeRootId: string}) {
  const [selectionState] = useSelectionState()
  const repo = useRepo()
  const propertyDisplay = useContext(PropertyDisplayScopeContext)

  const multiSelectDeps = useMemo(() => {
    if (!selectionState.selectedBlockIds.length) return null

    return {
      selectedBlocks: selectionState.selectedBlockIds.map(id => repo.block(id)),
      anchorBlock: selectionState.anchorBlockId ? repo.block(selectionState.anchorBlockId) : null,
      // Multi-select operates over the panel's outline, so its scope
      // root is the panel's zoom root. Forwarded to per-block structural
      // actions (indent/outdent/delete) via applyToAllBlocksInSelection.
      scopeRootId,
      propertyDisplay,
    }
  }, [selectionState, repo, scopeRootId, propertyDisplay])

  useActionContext(
    ActionContextTypes.MULTI_SELECT_MODE,
    multiSelectDeps,
    Boolean(multiSelectDeps),
  )

  return null
}

/** PANEL_RIGHT_CLEARANCE (`@/utils/panelClearance`), on what holds a centred
 *  `max-w-3xl` frame, capped at PANEL_TEXT_MIN_WIDTH_PX. */
const FRAME_RIGHT_CLEARANCE_CLASS = 'pr-[min(var(--panel-right-clearance,0px),max(0px,calc(100%-480px)))]'

/** The pane's horizontal clip, on the wrapper between the scrollport and the
 *  rows, and the only one there is. A one-axis clip on a row or inside one
 *  makes WebKit before the fix for its bug 295662 give every row that is a
 *  compositing layer a viewport-sized backing store, which kills a long page
 *  on iOS. So a box inside a row (a table cell, the video-notes column) does
 *  not cut a row wider than itself; clipping both axes there instead would
 *  make the box a bound on what counts as visible for its rows
 *  (`getElementScrollportBounds`).
 *
 *  Not on the scrollport, where a clip beside a scrolling axis computes to
 *  `hidden`. Not `overflow-x: hidden` on the wrapper, which would make it a
 *  second scroll container. Not on the text frame, which would cut whatever is
 *  drawn beside the reading column. */
const PANE_X_CLIP_CLASS = 'overflow-x-clip'

const panelActionHint = (actions: readonly ActionConfig[], id: string): string | undefined => {
  const normal = getActionKeyHint(actions, ActionContextTypes.NORMAL_MODE, id)
  const edit = getActionKeyHint(actions, ActionContextTypes.EDIT_MODE_CM, `${EDIT_MODE_CM_ACTION_PREFIX}.${id}`)
  if (!normal && !edit) return undefined
  const hint = normal === edit
    ? `${normal} in edit mode or Vim normal mode`
    : [normal && `${normal} in Vim normal mode`, edit && `${edit} in edit mode`].filter(Boolean).join(', ')
  if ([normal, edit].includes(formatChord('$mod+w'))) {
    return `${hint}. Your browser may close the tab`
  }
  return hint
}

export function PanelRenderer({block}: BlockRendererProps) {
  // The layout's own readers rather than `usePropertyValue`, which decodes
  // STRICTLY: a malformed value from sync or a raw bridge write would throw this
  // pane into its error boundary, while `LayoutRenderer` reads the same value as
  // absent and renders on. Losing an invalid flag must not cost the pane.
  const topLevelBlockId = useHandle(block, {
    selector: doc => (doc ? panelBlockId(doc) : undefined),
  })
  const panelViewMode = useHandle(block, {
    selector: doc => (doc ? panelRowViewMode(doc) : undefined),
  })
  const panelMaximized = useHandle(block, {
    selector: doc => (doc ? isPanelRowMaximized(doc) : false),
  })
  const blockContext = useBlockContext()
  const {canClose, canMaximize} = useContext(PanelControlsContext)
  const stackedPanel = Boolean(blockContext.stackedPanel)
  const layoutSessionBlockId = typeof blockContext.layoutSessionBlockId === 'string'
    ? blockContext.layoutSessionBlockId
    : undefined
  const trackPanelFocus = Boolean(blockContext.trackPanelFocus)

  const repo = useRepo()

  const isActivePanel = useIsActivePanel(block)
  const actions = useEffectiveActions()
  const shortcutActions = isActivePanel ? actions : []

  const {canBack, canForward} = usePanelHistory(block.id)
  const runtime = useAppRuntime()
  const panelMounts = useMemo(() => runtime.read(panelMountsFacet), [runtime])
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const pendingScrollTopRef = useRef<number | undefined>(undefined)
  const scrollWriteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingActivationRef = useRef(false)
  // The restore this pane already drained, kept so StrictMode's effect replay
  // sees the same answer the first setup did. `consumeRestore` is destructive,
  // and the replay would otherwise find nothing, peek the cursor
  // `writePanelContent` MANUFACTURES for a cursorless visit, and anchor to the
  // top — undoing the offset the first pass had just restored. Keyed by
  // (pane, content) so a real navigation drains a fresh one; only ever one
  // slot, so A → B → A re-consumes correctly.
  const consumedRestoreRef = useRef<{key: string; state: VisitState | undefined} | null>(null)

  const activatePanel = useCallback(() => {
    if (!layoutSessionBlockId) return
    if (pendingActivationRef.current) return

    pendingActivationRef.current = true
    void activatePanelRow(repo, layoutSessionBlockId, block.id)
      .finally(() => {
        pendingActivationRef.current = false
      })
  }, [block.id, layoutSessionBlockId, repo])

  useEffect(() => {
    if (isActivePanel) pendingActivationRef.current = false
  }, [isActivePanel])

  const flushScrollTop = useCallback(() => {
    if (scrollWriteTimerRef.current) {
      clearTimeout(scrollWriteTimerRef.current)
      scrollWriteTimerRef.current = null
    }
    const next = pendingScrollTopRef.current
    pendingScrollTopRef.current = undefined
    if (next === undefined) return
    if (block.peekProperty(scrollTopProp) === next) return
    void block.set(scrollTopProp, next)
  }, [block])

  const scheduleScrollTopWrite = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    pendingScrollTopRef.current = el.scrollTop
    if (scrollWriteTimerRef.current) clearTimeout(scrollWriteTimerRef.current)
    scrollWriteTimerRef.current = setTimeout(flushScrollTop, SCROLL_WRITE_DELAY_MS)
  }, [flushScrollTop])

  // DELETABLE SHIM (2026-07): legacy outline:-scope migration; remove after
  // deploys settle. Pre-deploy panel rows persisted focus locations under the
  // pane's old `outline:<topLevelBlockId>` scope; renders now use
  // `panel:<panelId>:<topLevelBlockId>`, and the strict scope compare (focus
  // highlight, NORMAL_MODE surface activation) would leave keyboard nav dead
  // until the first click. Rewrite the stored location once on mount.
  useEffect(() => {
    if (!topLevelBlockId) return
    const location = peekFocusedBlockLocation(block)
    if (!location) return
    const isLegacyScope = location.renderScopeId === outlineRenderScopeId(topLevelBlockId) ||
      location.renderScopeId === outlineRenderScopeId(location.blockId)
    if (!isLegacyScope) return
    void block.set(focusedBlockLocationProp, {
      ...location,
      renderScopeId: panelRenderScopeId(block.id, topLevelBlockId),
    })
  }, [block, topLevelBlockId])

  // Register a snapshotter so panelHistory can capture (focused block,
  // scroll, view mode) before any navigation away from the current
  // top-level. The panel block holds focusedBlockLocationProp and
  // panelViewModeProp; scroll lives in the DOM and we read it from the ref.
  useEffect(() => {
    return panelHistory.registerSnapshotter(block.id, () => {
      const row = block.peek()
      return {
        focusedLocation: peekFocusedBlockLocation(block),
        scrollTop: scrollRef.current?.scrollTop,
        viewMode: row ? panelRowViewMode(row) : undefined,
      }
    })
  }, [block])

  // Consume any pending restore queued by goBackInPanel /
  // goForwardInPanel. focusedBlockLocationProp was already restored
  // synchronously by the helper (so the new render starts with the
  // right cursor); scroll restoration has to wait for the new content
  // to lay out, which is exactly what this post-effect window gives us.
  //
  // The cursor is the anchor, not the stored pixel offset: rows mount lazily
  // and their measured heights die with the page, so the same `scrollTop`
  // means a different place after a reload (see `panelScrollAnchor`). The
  // offset is still the fallback for a pane with no cursor at all — a page
  // opened and scrolled but never clicked or navigated in.
  useEffect(() => {
    if (!topLevelBlockId) return
    const restoreKey = `${block.id}:${topLevelBlockId}`
    let restore: VisitState | undefined
    if (consumedRestoreRef.current?.key === restoreKey) {
      restore = consumedRestoreRef.current.state
    } else {
      restore = panelHistory.consumeRestore(block.id)
      consumedRestoreRef.current = {key: restoreKey, state: restore}
    }
    const scrollEl = scrollRef.current
    if (!scrollEl) return
    // A history snapshot answers for itself. A visit that was scrolled but never
    // focused captured a `scrollTop` and no cursor — and `writePanelContent`
    // then MANUFACTURES a cursor on the destination's top-level block, so
    // peeking at the pane here would read that invention and anchor to the top,
    // throwing away the offset the snapshot exists to replay. That case is the
    // norm for anyone who scrolls without clicking, since scrolling alone never
    // creates a cursor.
    const location = restore ? restore.focusedLocation : peekFocusedBlockLocation(block)
    const scrollTop = restore?.scrollTop ?? block.peekProperty(scrollTopProp)
    if (location) {
      // The offset rides along as the floor, not as the alternative: a cursor
      // whose row can never be re-resolved (see `fallbackScrollTop`) would
      // otherwise strand the pane at the top, which is worse than the pixel
      // restore this replaced.
      return alignScrollportToRow(scrollEl, location, {
        ...(scrollTop != null ? {fallbackScrollTop: scrollTop} : {}),
      })
    }
    if (scrollTop != null) scrollEl.scrollTop = scrollTop
  }, [topLevelBlockId, block])

  useEffect(() => flushScrollTop, [flushScrollTop])

  // Only a page that replaces another fades in, not the one a pane opens with.
  const textFrameRef = useRef<HTMLDivElement | null>(null)
  const shownBlockIdRef = useRef(topLevelBlockId)
  useLayoutEffect(() => {
    if (shownBlockIdRef.current === topLevelBlockId) return
    shownBlockIdRef.current = topLevelBlockId
    if (!prefersReducedMotion()) textFrameRef.current?.animate([{opacity: 0}, {opacity: 1}], {duration: PAGE_FADE_MS})
  }, [topLevelBlockId])

  useEffect(() => {
    if (typeof document === 'undefined') return
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flushScrollTop()
    }
    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [flushScrollTop])

  const handleClosePointerDown = (event: PointerEvent<HTMLButtonElement>) => {
    event.stopPropagation()
  }

  const handleClose = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation()
    void deletePanelRow(repo, block.id)
  }

  if (!topLevelBlockId) {
     console.warn(`Panel ${block.id} has no topLevelBlockId, skipping render.`)
     return null
  }

  const maximizeLabel = panelMaximized ? 'Restore panel' : 'Maximize panel'
  const maximizeHint = panelActionHint(shortcutActions, TOGGLE_MAXIMIZE_PANEL_ACTION_ID)
  const closeHint = panelActionHint(shortcutActions, CLOSE_CURRENT_PANEL_ACTION_ID)
  const actionButtons = (
    <>
      <Button
        variant="ghost"
        size="icon"
        className={PANEL_HISTORY_BUTTON_CLASS}
        onFocus={trackPanelFocus ? activatePanel : undefined}
        onClick={() => {
          activatePanel()
          void goBackInPanel(block)
        }}
        disabled={!canBack}
        aria-label="Back"
        title="Back"
      >
        <ChevronLeft className="h-4 w-4" />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        className={PANEL_HISTORY_BUTTON_CLASS}
        onFocus={trackPanelFocus ? activatePanel : undefined}
        onClick={() => {
          activatePanel()
          void goForwardInPanel(block)
        }}
        disabled={!canForward}
        aria-label="Forward"
        title="Forward"
      >
        <ChevronRight className="h-4 w-4" />
      </Button>
      {/* `|| panelMaximized`: a flag must never be unclearable from the pane
          that carries it. `canMaximize` goes false whenever maximizing
          would be pointless — mobile, or the siblings closed down to one —
          and a pane that got flagged BEFORE that would otherwise keep its
          state with no way to drop it. */}
      {(canMaximize || panelMaximized) && (
        <Button
          variant="ghost"
          size="icon"
          className={PANEL_ACTION_BUTTON_CLASS}
          onFocus={trackPanelFocus ? activatePanel : undefined}
          onClick={() => {
            void togglePanelMaximized(repo, block.id, {canRenderSplit: !isMobileViewport()})
          }}
          aria-label={maximizeLabel}
          title={shortcutTitle(maximizeLabel, maximizeHint)}
        >
          {panelMaximized ? <Minimize2 className="h-4 w-4"/> : <Maximize2 className="h-4 w-4"/>}
        </Button>
      )}
      {canClose && (
        <Button
          variant="ghost"
          size="icon"
          className={PANEL_ACTION_BUTTON_CLASS}
          onPointerDown={handleClosePointerDown}
          onClick={handleClose}
          aria-label="Close panel"
          title={shortcutTitle('Close panel', closeHint)}
        >
          <X className="h-4 w-4" />
        </Button>
      )}
    </>
  )

  const panelBody = (
    // panelViewMode rides the context so renderer resolution (useRenderer /
    // canRender) can pick a mode-specific renderer for the top-level block.
    // NOTE: NestedBlockContextProvider children INHERIT context, so nested
    // BlockComponents see the field too unless a renderer clears it —
    // VideoNotesLayout does exactly that around its notes region.
    <NestedBlockContextProvider
      overrides={{
        layoutBoundary: false,
        renderScopeId: panelRenderScopeId(block.id, topLevelBlockId),
        scopeRootId: topLevelBlockId,
        panelViewMode,
      }}
    >
      <BlockComponent blockId={topLevelBlockId}/>
    </NestedBlockContextProvider>
  )

  return (
    <div
      data-panel-id={block.id}
      data-panel-active={isActivePanel ? 'true' : undefined}
      onPointerDown={activatePanel}
      className={`panel min-w-0 max-w-full flex flex-col relative ${
        stackedPanel ? 'overflow-visible' : 'h-full flex-grow overflow-hidden'
      } ${isActivePanel ? 'panel-active' : ''}`}>
      {/* Around the whole panel, not only the outline: the multi-select
          context and the panel mounts dispatch gestures over that outline. */}
      <PropertyDisplayScope>
        {isActivePanel && <PanelMultiSelectActionContext scopeRootId={topLevelBlockId}/>}
        {/* Keeps this panel's focused row mounted even when it's still a lazy
            placeholder — see the component. Renders null. */}
        <FocusedRowLazyMount block={block} scopeRootId={topLevelBlockId}/>
        {/* `.panel-actions` ends the buttons where the content ends (`index.css`). */}
        <div className="panel-actions pointer-events-none absolute inset-x-0 top-1 z-10 flex justify-end gap-0.5">
          {actionButtons}
        </div>
        <div
          ref={scrollRef}
          // Stable handle for the pane's scrollport. Callers inside it find it by
          // walking ancestors for a scrolling overflow (nearestScrollableAncestor),
          // which is robust to wrappers; this handle is for tests, and for panel
          // mounts, which sit beside the scrollport rather than inside it.
          data-panel-scrollport=""
          // Bottom clearance: below md the bottom nav's; from md up, whatever
          // fixed bar floats over the pane declares in PANEL_BOTTOM_CLEARANCE
          // (`@/utils/panelClearance`), named literally here for Tailwind.
          className={stackedPanel ? 'overflow-visible' : 'flex-grow overflow-y-auto scrollbar-none pb-[calc(env(safe-area-inset-bottom)+4rem)] md:pb-[var(--panel-bottom-clearance,0px)]'}
          onPointerDownCapture={activatePanel}
          onFocusCapture={trackPanelFocus ? activatePanel : undefined}
          onScroll={scheduleScrollTopWrite}
        >
          {/* The clearance is this box's padding, not the scrollport's: the clip
              is at the padding edge, and side content is drawn in the clearance. */}
          <div className={`grid min-h-full ${PANE_X_CLIP_CLASS} ${FRAME_RIGHT_CLEARANCE_CLASS}`}>
            <div ref={textFrameRef} data-panel-text-frame="" className="col-start-1 row-start-1 mx-auto w-full min-w-0 max-w-3xl self-start">
              {panelBody}
            </div>
            {/* Side content shares the outline's scroll origin and contributes its height. */}
            <div data-panel-side-content="" className="pointer-events-none relative grid col-start-1 row-start-1 min-w-0"/>
          </div>
        </div>
        {/* Per-panel mount points — chrome contributed via
            `panelMountsFacet` (e.g. swipe-quick-actions menu). Mounted
            inside `.panel` so position:fixed/absolute children sit in the
            panel's positioning context, and isolated under render
            boundaries so a loading or misbehaving plugin can't tear down
            the panel. */}
        {panelMounts.map(({id, component: Component}) => (
          <ExtensionRenderBoundary key={id}>
            <Component block={block}/>
          </ExtensionRenderBoundary>
        ))}
      </PropertyDisplayScope>
    </div>
  )
}

PanelRenderer.canRender = ({context}: BlockRendererProps) => !!(context?.layoutBoundary && context.panelId)
PanelRenderer.priority = () => 5

import type { BlockRenderer, BlockRendererProps, RendererRegistry } from '../types'
import { rendererProp } from '@/data/properties.js'
import { safeDecodeRowProperty } from '@/data/rowProperty.js'
import { useData } from '@/hooks/block.js'
import { blockRenderersFacet } from '@/extensions/core.js'
import { refreshAppRuntime } from '@/facets/runtimeEvents.js'
import { useAppRuntime } from '@/extensions/runtimeContext.js'

export { defaultRegistry } from '@/extensions/defaultRenderers.js'

export const refreshRendererRegistry = async () => {
  refreshAppRuntime()
}

/** Renderers picked only by where a block is drawn. They draw other blocks, or
 *  the same block again, or nothing, so a row that could name one could recurse
 *  without end or hide its page. */
const POSITIONAL_RENDERER_IDS: ReadonlySet<string> = new Set(['topLevel', 'layout', 'panel', 'missingData'])

/** The registered renderer a block's own `renderer` property names, if any.
 *  A block in a pane may choose how it is drawn; the shell, the layout and the
 *  panes may not, since their rows sync and any member of the workspace can
 *  write them. */
const chosenRenderer = (
  {block, context}: BlockRendererProps, registry: RendererRegistry,
): BlockRenderer | undefined => {
  if (!context?.panelId || context.layoutBoundary) return undefined
  const row = block.peek()
  const id = row ? safeDecodeRowProperty(row, rendererProp) : undefined
  return id !== undefined && !POSITIONAL_RENDERER_IDS.has(id) && Object.hasOwn(registry, id) ? registry[id] : undefined
}

/** Plugins and extensions answer this for every block, the shell and the panes
 *  included, so one that throws is taken as a no: it must not cost a block it
 *  has nothing to do with. */
const canRender = (renderer: BlockRenderer, props: BlockRendererProps): boolean => {
  try {
    return renderer.canRender?.(props) ?? false
  } catch (error) {
    console.error('[useRenderer] a renderer threw when asked whether it draws a block; skipping it', error)
    return false
  }
}

export const useRenderer = ({block, context}: BlockRendererProps) => {
  'use no memo'
  useData(block)
  /**
   * The above is a cludge to make this re-render on useData changes, compiler would over-memoize this otherwise
   * Ideally we make the dependency clear and structural tho
   */

  const runtime = useAppRuntime()
  const registry = runtime.read(blockRenderersFacet)

  const chosen = chosenRenderer({block, context}, registry)
  if (chosen) return chosen

  /**
   * todo, caching of renderer for each block?
   * maybe do per/type?
   * also allowing people to switch between renderers would be good
   */

  const possibleRenderers = Object.values(registry)
    .filter(renderer => canRender(renderer, {block, context}))

  const firstPriority = possibleRenderers.sort((a, b) =>
    (b.priority?.({block, context}) || 0) - (a.priority?.({block, context}) || 0))[0]

  return firstPriority ?? registry.default
}

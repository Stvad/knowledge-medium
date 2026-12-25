import { Block } from '../data/block'
import { useRenderer } from '../hooks/useRendererRegistry.tsx'
import { useBlockContext } from '@/context/block.js'
import { PropertyRowListingContext } from '@/context/propertyDisplay.js'
import { useRepo } from '@/context/repo.js'
import { Suspense } from 'react'
import { BlockLoadingPlaceholder } from '@/components/BlockLoadingPlaceholder.js'
import { FallbackComponent } from '@/components/util/error.js'
import { ErrorBoundary } from 'react-error-boundary'
import { useRetainedFieldRows } from '@/hooks/useRetainedFieldRows.js'
import { LazyBlockComponent } from './LazyBlockComponent.tsx'

interface BlockComponentProps {
  blockId: string;
}

/** Everything a block's row decides, picking its renderer included, happens
 *  under the block's own boundary: outside it, a throw replaces the parent. */
export function BlockComponent({blockId}: BlockComponentProps) {
  return <ErrorBoundary FallbackComponent={FallbackComponent}>
    <RenderedBlock blockId={blockId}/>
  </ErrorBoundary>
}

function RenderedBlock({blockId}: BlockComponentProps) {
  const repo = useRepo()
  const block = repo.block(blockId)
  const context = useBlockContext()
  const Renderer = useRenderer({block, context})

  // Block-shaped placeholder keeps the layout frame stable whenever
  // anything in the renderer chain suspends, matching the shape
  // `LazyViewportMount` shows for not-yet-mounted blocks.
  return <Suspense fallback={<BlockLoadingPlaceholder/>}>
    {/* Renderer is selected from the runtime registry, not constructed
        here — its identity is stable across renders for a given key.
        The static-components rule can't see through the lookup. */}
    {/* eslint-disable-next-line react-hooks/static-components */}
    <Renderer block={block} context={context}/>
  </Suspense>
}

/**
 * An interesting idea here is to keep building the context as we go deeper,
 * so push all the properties from the parent to the context - overrides would automatically happen in the hierarchy
 * we can also add things like "youtube parent" and such
 *
 * two concerns:
 * - memory usage
 * - this diverges the behavior in ui vs pure block operation, given the block in isolation, we won't have the context
 *
 * youtube context seems more immediately meaningful/actionable
 */
export const BlockChildren = ({block}: { block: Block }) => {
  // LazyBlockComponent renders an empty placeholder until the block is
  // about to enter the viewport, then mounts the real BlockComponent.
  // For trees of thousands of blocks this drops initial-mount cost from
  // O(N) to O(visible-window) without flattening the tree.
  //
  // The scope is read ONCE here and passed down rather than each child reading
  // context for itself: a deferred row publishes it (see `LazyViewportMount`),
  // and a `useContext` per placeholder would make every context change re-render
  // thousands of them — the per-block subscription fan-out the spatial-nav
  // shell decorator documents as the pitfall to avoid. Children render in this
  // context, so its scope is the one they will have.
  const {renderScopeId, eagerChildrenScope} = useBlockContext()
  const Child = renderScopeId !== undefined && renderScopeId === eagerChildrenScope ? BlockComponent : LazyBlockComponent
  const {childIds, hasUnlistedChild, mode} = useRetainedFieldRows(block, renderScopeId)

  return <PropertyRowListingContext value={mode !== 'none' || hasUnlistedChild ? block.id : null}>
    {childIds.map((childId) => (
      <Child
        key={childId}
        blockId={childId}
        renderScopeId={renderScopeId}
      />
    ))}
  </PropertyRowListingContext>
}

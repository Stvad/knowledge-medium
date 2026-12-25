import type { Block } from '@/data/block'
import { useBlockContext } from '@/context/block.js'
import { renderedChildIds } from '@/data/visibleChildren.js'
import { useUIStateBlock } from '@/data/globalState.js'
import { useHandle } from '@/hooks/block.js'
import { grabSoftKeyboard } from '@/utils/softKeyboardGrab.js'
import { startFirstLine } from '@/utils/startFirstLine.js'
import { showError } from '@/utils/toast.js'
import { BulletDot } from '@/components/renderer/DefaultBlockRenderer.js'
import { useIsMobile } from '@/utils/react.js'

/** Stands in for the first line of a block that has no outline children, drawn
 *  as a row so there is somewhere to click. Showing it writes nothing; clicking
 *  it creates the line. */
export function EmptyOutlinePrompt({block}: {block: Block}) {
  const uiStateBlock = useUIStateBlock()
  const {renderScopeId} = useBlockContext()
  const isMobile = useIsMobile()
  // undefined while the list loads: the prompt must not flash on a page that has lines.
  const isEmpty = useHandle(renderedChildIds(block, 'none'), {
    selector: ids => ids?.length === 0,
  })
  // A property row's children are its values, so a line there would set one.
  const isPropertyRow = useHandle(block, {selector: data => data?.isFieldForm === true})
  if (!isEmpty || isPropertyRow || block.repo.isReadOnly) return null

  return (
    <button
      type="button"
      className="flex w-full items-start gap-1 rounded-sm text-left text-muted-foreground/70 hover:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      onClick={() => {
        // Before the first await: see grabSoftKeyboard.
        grabSoftKeyboard()
        startFirstLine(block, uiStateBlock, renderScopeId).catch(error => {
          console.error('[outline] creating the first line failed', error)
          showError('Could not create the first line')
        })
      }}
    >
      <span className="block-controls flex items-center" aria-hidden>
        {!isMobile && <span className="h-6 w-3"/>}
        <span className="flex h-6 w-5 items-center justify-center opacity-50"><BulletDot/></span>
      </span>
      <span className="min-h-8 flex-grow">Start writing…</span>
    </button>
  )
}

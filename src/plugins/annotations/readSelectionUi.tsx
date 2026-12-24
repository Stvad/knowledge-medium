import {useState, type ReactNode} from 'react'
import type {Block} from '@/data/block'
import {useBlockContext} from '@/context/block.js'
import {
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuShortcut,
  useDeferredContextMenu,
} from '@/components/ui/context-menu.js'
import type {AppMountContribution} from '@/extensions/core.js'
import {cachedContentDecorator, type BlockContentDecoratorContribution} from '@/extensions/blockInteraction.js'
import type {BlockRenderer} from '@/types.js'
import {useActionKeyHints} from '@/shortcuts/actionKeyHints.js'
import {useActionContext} from '@/shortcuts/useActionContext.js'
import {
  READ_SELECTION_CONTEXT,
  readSelectionGesturesIn,
  readSelectionTarget,
  reportFailure,
  runOnReadTarget,
  type ReadSelectionGesture,
  type SelectionTarget,
} from './actions.ts'
import {useHoldsReadSelection} from './readSelection.ts'

const NO_DEPS = {}

const ReadSelectionShortcuts = () => {
  useActionContext(READ_SELECTION_CONTEXT, NO_DEPS)
  return null
}

export const readSelectionShortcutsMount: AppMountContribution = {
  id: 'annotations.read-selection-shortcuts',
  component: ReadSelectionShortcuts,
}

const ReadSelectionMenuItems = ({gestures, target}: {
  gestures: readonly ReadSelectionGesture[]
  target: SelectionTarget | string | null
}) => {
  const hints = useActionKeyHints(READ_SELECTION_CONTEXT)
  return gestures.map(gesture => {
    const hint = hints.get(gesture.actionId)
    return (
      <ContextMenuItem
        key={gesture.actionId}
        className="flex cursor-pointer items-center px-2 py-1.5 text-sm outline-none hover:bg-muted rounded-sm"
        textValue={gesture.label}
        onSelect={() => { runOnReadTarget(target, gesture.step).catch(reportFailure) }}
      >
        <gesture.icon className="mr-2 h-4 w-4"/>
        {gesture.label}
        {hint && (
          <ContextMenuShortcut aria-hidden="true" className="pl-4" title="Use on the selection with the menu closed">
            {hint}
          </ContextMenuShortcut>
        )}
      </ContextMenuItem>
    )
  })
}

/**
 * A block's content, with the read-mode gestures on a right-click inside a
 * selection in it. Anywhere else the browser's own menu shows: the content
 * triggers the menu only while this block holds the selection.
 *
 * The target is read as the menu opens, before focus moves into it.
 */
export const ReadSelectionMenu = ({block, className, children}: {
  block: Block
  className?: string
  children: ReactNode
}) => {
  const {renderScopeId} = useBlockContext()
  const gestures = readSelectionGesturesIn(renderScopeId)
  const offersMenu = useHoldsReadSelection(block.id, renderScopeId) && gestures.length > 0
  const [target, setTarget] = useState<SelectionTarget | string | null>(null)
  const {triggerProps, menu} = useDeferredContextMenu(
    <ContextMenuContent
      className="min-w-[160px] bg-background rounded-md p-1 shadow-md border border-border"
    >
      <ReadSelectionMenuItems gestures={gestures} target={target}/>
    </ContextMenuContent>,
    {
      ready: offersMenu,
      onOpenChange: open => setTarget(open ? readSelectionTarget(block.repo, document.getSelection()) : null),
    },
  )
  return (
    <>
      {/* The content keeps the touch callout its ancestors give it (touch
          selection turns it off), so the trigger's own style is left out. */}
      <div {...(offersMenu ? {...triggerProps, style: undefined} : {})} className={className}>
        {children}
      </div>
      {menu}
    </>
  )
}

const NestedReadSelectionMenu = ({block, Inner}: {block: Block; Inner: BlockRenderer}) => (
  <ReadSelectionMenu block={block} className="min-w-0 w-full"><Inner block={block}/></ReadSelectionMenu>
)

const decorateNestedMenu = cachedContentDecorator(NestedReadSelectionMenu, 'WithReadSelectionMenu')

export const nestedReadSelectionMenuContribution: BlockContentDecoratorContribution = ({blockContext}) =>
  blockContext?.isNestedSurface && !blockContext.isReference && !blockContext.isBreadcrumb ? decorateNestedMenu : null

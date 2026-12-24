import type { ComponentProps, MouseEvent } from 'react'
import { useRepo } from '@/context/repo'
import { useBlockContext } from '@/context/block'
import {
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuShortcut,
  useDeferredContextMenu,
} from '@/components/ui/context-menu'
import { navigate } from '@/utils/navigation'
import { formatLinkClickGesture, linkClickActions } from '@/utils/linkClickGestures'
import { classifyLinkInteraction } from './linkInteraction'

const ownsLinkMenuGesture = (event: MouseEvent): boolean =>
  !event.shiftKey
  && classifyLinkInteraction(event) === null
  && window.getSelection()?.isCollapsed !== false

interface LinkTarget {
  blockId: string
  workspaceId: string
}

const LinkMenu = ({blockId, workspaceId}: LinkTarget) => {
  const repo = useRepo()
  const {panelId} = useBlockContext()

  return (
    <ContextMenuContent
      onPointerDown={event => event.stopPropagation()}
      onClick={event => event.stopPropagation()}
    >
      {linkClickActions.map(action => (
        <ContextMenuItem key={action.target} className="gap-6" onSelect={() => {
          void navigate(repo, {
            blockId,
            workspaceId,
            target: action.target,
            ...(action.target === 'main' ? {} : {sourcePanelId: panelId}),
            origin: 'follow-link',
          })
        }}>
          {action.label}
          <ContextMenuShortcut className="tracking-normal">
            {formatLinkClickGesture(action.modifiers)}
          </ContextMenuShortcut>
        </ContextMenuItem>
      ))}
      <ContextMenuSeparator/>
      <ContextMenuLabel className="text-xs font-normal text-muted-foreground">
        Shift-right-click for browser menu
      </ContextMenuLabel>
    </ContextMenuContent>
  )
}

/** The left-out handlers are the link menu's own. */
type BlockLinkProps = Omit<ComponentProps<'a'>, 'onFocus' | 'onContextMenu'> & LinkTarget

/** Touch holds belong to the content gesture recognizers, so of the menu's
 * triggers a link takes only the ones a mouse or a keyboard makes. */
export function BlockLink({blockId, workspaceId, ...props}: BlockLinkProps) {
  const {triggerProps: {onContextMenu, onFocus}, menu} = useDeferredContextMenu(
    <LinkMenu blockId={blockId} workspaceId={workspaceId}/>,
  )

  return (
    <>
      <a
        {...props}
        onFocus={onFocus}
        onContextMenu={event => {
          if (!ownsLinkMenuGesture(event)) return
          event.stopPropagation()
          onContextMenu(event)
        }}
      />
      {menu}
    </>
  )
}

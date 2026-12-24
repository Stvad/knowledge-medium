import * as React from "react"
import { flushSync } from "react-dom"
import * as ContextMenuPrimitive from "@radix-ui/react-context-menu"
import { Check, ChevronRight, Circle } from "lucide-react"

import { cn } from "@/lib/utils"

const ContextMenu = ContextMenuPrimitive.Root

const ContextMenuTrigger = ContextMenuPrimitive.Trigger

const ContextMenuGroup = ContextMenuPrimitive.Group

const ContextMenuPortal = ContextMenuPrimitive.Portal

const ContextMenuSub = ContextMenuPrimitive.Sub

const ContextMenuRadioGroup = ContextMenuPrimitive.RadioGroup

/** Preserve focus an item moved outside the menu; otherwise restore the previous focus. */
export const keepFocusAnItemMoved = (event: Event) => {
  const active = document.activeElement
  const menu = event.currentTarget
  if (active && active !== document.body && menu instanceof Node && !menu.contains(active)) event.preventDefault()
}

type TriggerHandlers = Pick<
  React.ComponentProps<typeof ContextMenuPrimitive.Trigger>,
  "onContextMenu" | "onPointerDown" | "onPointerMove" | "onPointerUp" | "onPointerCancel"
>

/** Stands in for the trigger element: draws nothing, publishes Radix's handlers. */
const TriggerHandlersOnly = ({ref, ...handlers}: TriggerHandlers & {ref?: React.Ref<TriggerHandlers>}) => {
  React.useImperativeHandle(ref, () => handlers)
  return null
}

/**
 * The context menu of an element a page has thousands of. A mounted Radix menu
 * adds document listeners on every key press even while closed, so this mounts
 * one at the first gesture that can open it, and keeps it from then on.
 *
 * Spread `triggerProps` on the element and render `menu` beside it. The element
 * is not Radix's trigger, because mounting a trigger around it would replace it
 * mid-gesture; its events are handed to the trigger instead. An element that
 * takes the pointer handlers also needs a `WebkitTouchCallout` of `none`, or
 * iOS answers the long press with its own callout.
 *
 * `ready` mounts the menu ahead of any gesture, for an element that knows it
 * may be about to open one. `disabled` leaves every gesture to the browser and
 * gives up a long press in progress. To stop offering the menu, pass it rather
 * than withhold `triggerProps`: the press is timed by the menu, not the element.
 */
export function useDeferredContextMenu(
  content: React.ReactNode,
  {ready = false, disabled = false, onOpenChange}: {
    ready?: boolean
    disabled?: boolean
    onOpenChange?: (open: boolean) => void
  } = {},
) {
  const [used, setUsed] = React.useState(false)
  const trigger = React.useRef<TriggerHandlers>(null)
  // Synchronous, so the gesture that mounts the menu also reaches it.
  const mount = () => { if (!disabled) flushSync(() => setUsed(true)) }

  return {
    triggerProps: {
      // Radix must hear the menu key's own keydown to focus the first item.
      onFocus: () => { if (!disabled) setUsed(true) },
      onContextMenu: (event: React.MouseEvent<HTMLElement>) => {
        mount()
        trigger.current?.onContextMenu?.(event)
      },
      onPointerDown: (event: React.PointerEvent<HTMLElement>) => {
        mount()
        trigger.current?.onPointerDown?.(event)
      },
      onPointerMove: (event: React.PointerEvent<HTMLElement>) => trigger.current?.onPointerMove?.(event),
      onPointerUp: (event: React.PointerEvent<HTMLElement>) => trigger.current?.onPointerUp?.(event),
      onPointerCancel: (event: React.PointerEvent<HTMLElement>) => trigger.current?.onPointerCancel?.(event),
    },
    menu: (used || ready) && (
      <ContextMenu onOpenChange={onOpenChange}>
        <ContextMenuTrigger asChild disabled={disabled} ref={trigger as React.Ref<never>}>
          <TriggerHandlersOnly/>
        </ContextMenuTrigger>
        {content}
      </ContextMenu>
    ),
  }
}

const ContextMenuSubTrigger = ({
  className,
  inset,
  children,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.SubTrigger> & {
  inset?: boolean
}) => (
  <ContextMenuPrimitive.SubTrigger
    className={cn(
      "flex cursor-default select-none items-center rounded-sm px-2 py-1.5 text-sm outline-none focus:bg-accent focus:text-accent-foreground data-[state=open]:bg-accent data-[state=open]:text-accent-foreground",
      inset && "pl-8",
      className
    )}
    {...props}
  >
    {children}
    <ChevronRight className="ml-auto h-4 w-4" />
  </ContextMenuPrimitive.SubTrigger>
)
ContextMenuSubTrigger.displayName = ContextMenuPrimitive.SubTrigger.displayName

const ContextMenuSubContent = ({
  className,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.SubContent>) => (
  <ContextMenuPrimitive.SubContent
    className={cn(
      "z-50 min-w-[8rem] overflow-hidden rounded-md border bg-popover p-1 text-popover-foreground shadow-lg data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2",
      className
    )}
    {...props}
  />
)
ContextMenuSubContent.displayName = ContextMenuPrimitive.SubContent.displayName

const ContextMenuContent = ({
  className,
  onCloseAutoFocus = keepFocusAnItemMoved,
  onKeyDown,
  onKeyUp,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Content>) => (
  <ContextMenuPrimitive.Portal>
    <ContextMenuPrimitive.Content
      className={cn(
        "z-50 min-w-[8rem] overflow-hidden rounded-md border bg-popover p-1 text-popover-foreground shadow-md data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2",
        className
      )}
      {...props}
      onCloseAutoFocus={onCloseAutoFocus}
      onKeyDown={event => {
        onKeyDown?.(event)
        event.stopPropagation()
      }}
      onKeyUp={event => {
        onKeyUp?.(event)
        event.stopPropagation()
      }}
    />
  </ContextMenuPrimitive.Portal>
)
ContextMenuContent.displayName = ContextMenuPrimitive.Content.displayName

const ContextMenuItem = ({
  className,
  inset,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Item> & {
  inset?: boolean
}) => (
  <ContextMenuPrimitive.Item
    className={cn(
      "relative flex cursor-default select-none items-center rounded-sm px-2 py-1.5 text-sm outline-none focus:bg-accent focus:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50",
      inset && "pl-8",
      className
    )}
    {...props}
  />
)
ContextMenuItem.displayName = ContextMenuPrimitive.Item.displayName

const ContextMenuCheckboxItem = ({
  className,
  children,
  checked,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.CheckboxItem>) => (
  <ContextMenuPrimitive.CheckboxItem
    className={cn(
      "relative flex cursor-default select-none items-center rounded-sm py-1.5 pl-8 pr-2 text-sm outline-none focus:bg-accent focus:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50",
      className
    )}
    checked={checked}
    {...props}
  >
    <span className="absolute left-2 flex h-3.5 w-3.5 items-center justify-center">
      <ContextMenuPrimitive.ItemIndicator>
        <Check className="h-4 w-4" />
      </ContextMenuPrimitive.ItemIndicator>
    </span>
    {children}
  </ContextMenuPrimitive.CheckboxItem>
)
ContextMenuCheckboxItem.displayName =
  ContextMenuPrimitive.CheckboxItem.displayName

const ContextMenuRadioItem = ({
  className,
  children,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.RadioItem>) => (
  <ContextMenuPrimitive.RadioItem
    className={cn(
      "relative flex cursor-default select-none items-center rounded-sm py-1.5 pl-8 pr-2 text-sm outline-none focus:bg-accent focus:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50",
      className
    )}
    {...props}
  >
    <span className="absolute left-2 flex h-3.5 w-3.5 items-center justify-center">
      <ContextMenuPrimitive.ItemIndicator>
        <Circle className="h-4 w-4 fill-current" />
      </ContextMenuPrimitive.ItemIndicator>
    </span>
    {children}
  </ContextMenuPrimitive.RadioItem>
)
ContextMenuRadioItem.displayName = ContextMenuPrimitive.RadioItem.displayName

const ContextMenuLabel = ({
  className,
  inset,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Label> & {
  inset?: boolean
}) => (
  <ContextMenuPrimitive.Label
    className={cn(
      "px-2 py-1.5 text-sm font-semibold text-foreground",
      inset && "pl-8",
      className
    )}
    {...props}
  />
)
ContextMenuLabel.displayName = ContextMenuPrimitive.Label.displayName

const ContextMenuSeparator = ({
  className,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Separator>) => (
  <ContextMenuPrimitive.Separator
    className={cn("-mx-1 my-1 h-px bg-border", className)}
    {...props}
  />
)
ContextMenuSeparator.displayName = ContextMenuPrimitive.Separator.displayName

const ContextMenuShortcut = ({
  className,
  ...props
}: React.ComponentProps<"span">) => {
  return (
    <span
      className={cn(
        "ml-auto text-xs tracking-widest text-muted-foreground",
        className
      )}
      {...props}
    />
  )
}
ContextMenuShortcut.displayName = "ContextMenuShortcut"

export {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuCheckboxItem,
  ContextMenuRadioItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuGroup,
  ContextMenuPortal,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuRadioGroup,
}

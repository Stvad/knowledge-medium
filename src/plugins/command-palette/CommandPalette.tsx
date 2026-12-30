import { formatChord } from '@/shortcuts/formatChord.js'
import { type ReactNode, useMemo, useState, useSyncExternalStore } from 'react'
import { useCommandState } from 'cmdk'
import {
  CommandDialog,
  CommandInput,
  CommandList,
  CommandEmpty,
  CommandGroup,
  CommandItem,
} from '@/components/ui/command'
import { useActionContext } from '@/shortcuts/useActionContext.js'
import { useRunAction } from '@/shortcuts/runAction.js'
import { useEditModeYieldKeepalive } from '@/components/useEditModeYieldKeepalive.js'
import { actionRuntimeKey } from '@/shortcuts/effectiveActions.js'
import {
  type ActionConfig,
  type ShortcutBinding,
  type ActionContextType,
} from '@/shortcuts/types.js'
import { Kbd } from '@/components/ui/kbd'
import { groupBy } from 'lodash-es'
import { commandPaletteToggle } from './toggleStore.ts'
import { COMMAND_PALETTE_CONTEXT } from './context.ts'
import { useCommandPaletteActions } from './useCommandPaletteActions.ts'
import { captureSelection, restoreSelection } from './selection.ts'
import { rankGroups, type SearchableItem } from './ranking.ts'

interface PaletteItem extends SearchableItem {
  action: ActionConfig
}

interface PaletteGroup {
  contextType: ActionContextType
  heading: string
  items: readonly PaletteItem[]
}

// The palette filters and orders its rows itself, in React. cmdk's own pass
// reorders DOM nodes: it never moves a group, and it runs before a row that
// starts matching again has rendered, so that row stays where React put it.
const COMMAND_PROPS = {shouldFilter: false}

/** Renders the groups matching cmdk's query, best match first. Its own
 *  component because the query is readable only below the cmdk root. */
function RankedGroups({groups, children}: {
  groups: readonly PaletteGroup[]
  children: (group: PaletteGroup) => ReactNode
}) {
  const search = useCommandState(state => state.search)
  const ranked = useMemo(() => rankGroups(groups, search), [groups, search])
  return ranked.map(children)
}

const formatShortcutKeys = (bindings: readonly ShortcutBinding[]): string[] => {
  if (!bindings || bindings.length === 0) {
    return []
  }
  return bindings.flatMap(binding =>
    Array.isArray(binding.keys) ? binding.keys : [binding.keys],
  )
}

export function CommandPalette() {
  const open = useSyncExternalStore(
    commandPaletteToggle.subscribe,
    commandPaletteToggle.isOpen,
    commandPaletteToggle.isOpen,
  )
  const [selectionSession, setSelectionSession] = useState(() => ({
    open,
    selection: open ? captureSelection() : null,
  }))
  if (selectionSession.open !== open) {
    setSelectionSession({open, selection: open ? captureSelection() : null})
  }

  const shortcutDependencies = useMemo(() => ({}), [])

  useActionContext(COMMAND_PALETTE_CONTEXT, shortcutDependencies, open)

  // Hold edit mode open (and return focus to the editor on close) when the
  // palette was opened from edit mode — see the hook for the full contract.
  useEditModeYieldKeepalive(open)

  const {actions, activeContexts, bindingsFor} = useCommandPaletteActions(
    open, selectionSession.selection,
  )
  const runAction = useRunAction()

  const groups = useMemo<PaletteGroup[]>(() => {
    if (!open) return []
    const actionsByContext = groupBy(actions, 'context') as Record<ActionContextType, ActionConfig[]>
    // Reverse order of activation
    return [...activeContexts].reverse().flatMap(({config}) => {
      const actionsInGroup = actionsByContext[config.type]
      if (!actionsInGroup || actionsInGroup.length === 0) return []
      const heading = config.displayName || config.type
      // cmdk tracks selection by `value`, so it MUST be unique across
      // the whole list, and a bare `action.id` is not: a description
      // can be shared (ArrowUp/ArrowLeft "move to previous block" CM
      // nav), and an id can be shared by distinct actions live in
      // different contexts at once (global `undo`/`redo` + vim
      // normal-mode `undo`/`redo`). A duplicate value makes cmdk
      // highlight both rows and loop arrow-nav between them, so key on
      // the context-qualified runtime key. `keywords` keeps the human
      // group/description text searchable; onSelect runs the bare id.
      const items = actionsInGroup.map(action => ({
        action,
        value: actionRuntimeKey(action),
        keywords: [heading, action.description],
        own: `${action.id} ${action.description}`,
      }))
      return [{contextType: config.type, heading, items}]
    })
  }, [open, actions, activeContexts])

  const runCommand = (actionId: string) => {
    const logFailure = (error: unknown) =>
      console.error(`[CommandPalette] Failed to execute action: ${actionId}`, error)
    try {
      restoreSelection(selectionSession.selection)
      // `runAction` returns the handler's `void | Promise<void>`. The try/catch
      // only catches a synchronous throw (e.g. resolve failing), so attach a
      // `.catch` to surface an async handler rejection too rather than leaking
      // it as an unhandled rejection.
      void Promise.resolve(
        runAction(actionId, new CustomEvent('command-pallet-trigger')),
      ).catch(logFailure)
    } catch (error) {
      logFailure(error)
    } finally {
      commandPaletteToggle.close()
    }
  }

  return (
    <CommandDialog
      open={open}
      onOpenChange={commandPaletteToggle.set}
      contentClassName="top-[12vh] translate-y-0"
      commandProps={COMMAND_PROPS}
    >
      <CommandInput placeholder="Type a command or search..."/>
      <CommandList>
        <CommandEmpty>No results found.</CommandEmpty>
        <RankedGroups groups={groups}>
          {({contextType, heading, items}) => (
            <CommandGroup key={contextType} heading={heading}>
              {items.map(({action, value}) => {
                const bindings = bindingsFor(action)
                const shortcutKeys = formatShortcutKeys(bindings)
                return (
                  <CommandItem
                    key={value}
                    value={value}
                    onSelect={() => runCommand(action.id)}
                    className="flex justify-between items-center"
                  >
                    <span>{action.description}</span>
                    {shortcutKeys.length > 0 && (
                      <div className="flex gap-1">
                        {shortcutKeys.map((keyStr, index) => (
                          <Kbd key={index}>{formatChord(keyStr)}</Kbd>
                        ))}
                      </div>
                    )}
                  </CommandItem>
                )
              })}
            </CommandGroup>
          )}
        </RankedGroups>
      </CommandList>
    </CommandDialog>
  )
}

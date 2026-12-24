import { useMemo, type MouseEvent } from 'react'
import type { Handle } from '@/data/api'
import type { Block } from '@/data/block'
import { Button } from '@/components/ui/button.js'
import { useAppRuntime } from '@/extensions/runtimeContext.js'
import { useUIStateBlock } from '@/data/globalState.js'
import { useHandle } from '@/hooks/block.js'
import { dispatchActionWithDeps } from '@/shortcuts/runAction.js'
import { getEffectiveActions } from '@/shortcuts/effectiveActions.js'
import {
  ActionContextTypes,
  type ActionConfig,
  type ActionIcon,
  type MultiSelectModeDependencies,
} from '@/shortcuts/types.js'
import type { GroupedBacklinksGroupHeaderAction, GroupHeaderActionScope, NarrowedTriggerDetail } from './facet.ts'

interface GroupHeaderActionButtonProps {
  actionId: string
  /** Blocks to pass as `selectedBlocks` to the resolved action. */
  sourceBlocks: readonly Block[]
  /** Size of the group `sourceBlocks` was narrowed from. Shown beside the icon
   *  when the action skips some of it. */
  groupSize?: number
  /** Falls back to the action's `icon` when omitted. */
  icon?: ActionIcon
  /** Falls back to the action's `description` when omitted. */
  label?: string
  /** Merged into the CustomEvent `detail` passed to the handler.
   *  Lets one action serve multiple buttons by carrying which
   *  variant the user picked. */
  triggerDetail?: Record<string, unknown>
}

/** Renders a single grouped-backlinks header button that invokes a
 *  registered `MULTI_SELECT_MODE` action with the group's blocks.
 *
 *  Resolves the action from the runtime at render time rather than
 *  at facet-contribution time so contributions don't have to be
 *  ordered with the action registration. If the action isn't
 *  registered, or its `isVisible` predicate rejects the synthesized
 *  deps, the button renders nothing — same affordance-hiding
 *  contract as the command palette. */
export const GroupHeaderActionButton = ({
  actionId,
  sourceBlocks,
  groupSize = sourceBlocks.length,
  icon: iconOverride,
  label: labelOverride,
  triggerDetail,
}: GroupHeaderActionButtonProps) => {
  const runtime = useAppRuntime()
  const uiStateBlock = useUIStateBlock()

  const action = useMemo(
    () => {
      const effective = getEffectiveActions(runtime)
      return effective.find(
        candidate =>
          candidate.id === actionId &&
          candidate.context === ActionContextTypes.MULTI_SELECT_MODE,
      ) as
        | ActionConfig<typeof ActionContextTypes.MULTI_SELECT_MODE>
        | undefined
    },
    [runtime, actionId],
  )

  if (!action) return null

  const deps: MultiSelectModeDependencies = {
    selectedBlocks: sourceBlocks as Block[],
    anchorBlock: null,
    uiStateBlock,
  }
  if (action.isVisible && !action.isVisible(deps)) return null

  const Icon = iconOverride ?? action.icon
  const isPartial = sourceBlocks.length < groupSize
  const label = (labelOverride ?? action.description) +
    (isPartial ? ` (${sourceBlocks.length} of ${groupSize})` : '')

  const handleClick = (event: MouseEvent<HTMLButtonElement>): void => {
    event.stopPropagation()
    const trigger = new CustomEvent(`group-header:${actionId}`, {
      detail: triggerDetail,
    })
    // Route through the supplied-deps dispatch (resolveDeps validation +
    // canDispatch gate + error logging) rather than invoking the handler
    // directly. The button only renders once `isVisible` passed and the
    // synthesized MULTI_SELECT_MODE deps validate, so the action resolves; the
    // returned boolean is unused — an unclaimed click is a no-op, there's no
    // fallback to fall through to.
    dispatchActionWithDeps(actionId, deps, trigger)
  }

  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className={`h-6 shrink-0 rounded-sm text-muted-foreground hover:text-foreground ${isPartial ? 'w-auto gap-1 px-1' : 'w-6'}`}
      title={label}
      aria-label={label}
      onClick={handleClick}
    >
      {Icon && <Icon className="h-3.5 w-3.5" />}
      {isPartial && <span className="text-xs">{sourceBlocks.length}/{groupSize}</span>}
    </Button>
  )
}

interface GroupHeaderActionProps {
  entry: GroupedBacklinksGroupHeaderAction
  /** Every member of the group. */
  sourceBlocks: readonly Block[]
  scope: GroupHeaderActionScope
}

/** One facet entry's button, on the members its `actsOn` allows. */
export const GroupHeaderAction = ({entry, sourceBlocks, scope}: GroupHeaderActionProps) => {
  const runtime = useAppRuntime()
  const allowed = useMemo(() => entry.actsOn?.(scope, runtime), [entry, scope, runtime])
  return allowed
    ? <NarrowedGroupHeaderAction entry={entry} sourceBlocks={sourceBlocks} allowed={allowed}/>
    : <EntryButton entry={entry} sourceBlocks={sourceBlocks}/>
}

const NarrowedGroupHeaderAction = ({entry, sourceBlocks, allowed}: {
  entry: GroupedBacklinksGroupHeaderAction
  sourceBlocks: readonly Block[]
  allowed: Handle<readonly string[]>
}) => {
  const memberIds = useHandle(allowed, {
    selector: ids => sourceBlocks.map(block => block.id).filter(id => ids?.includes(id)),
  })
  const members = useMemo(
    () => sourceBlocks.filter(block => memberIds.includes(block.id)),
    [memberIds, sourceBlocks],
  )
  if (members.length === 0) return null
  return <EntryButton entry={entry} sourceBlocks={members} groupSize={sourceBlocks.length} allowed={allowed}/>
}

const EntryButton = ({entry, sourceBlocks, groupSize, allowed}: {
  entry: GroupedBacklinksGroupHeaderAction
  sourceBlocks: readonly Block[]
  groupSize?: number
  allowed?: Handle<readonly string[]>
}) => (
  <GroupHeaderActionButton
    actionId={entry.actionId}
    sourceBlocks={sourceBlocks}
    groupSize={groupSize}
    icon={entry.icon}
    label={entry.label}
    triggerDetail={allowed ? {...entry.triggerDetail, allowed} satisfies NarrowedTriggerDetail : entry.triggerDetail}
  />
)

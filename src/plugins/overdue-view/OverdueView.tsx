import { useMemo, useState } from 'react'
import type { Block } from '@/data/block'
import { useAppRuntime } from '@/extensions/runtimeContext.js'
import { usePluginPrefsProperty } from '@/data/globalState.js'
import { useHandle, usePropertyValue, useWorkspaceId } from '@/hooks/block.js'
import { backlinksPrefsType, dailyNoteBacklinksDefaultsProp } from '@/plugins/backlinks/dailyNoteDefaults.js'
import { dailyNoteBlockId, todayIso } from '@/plugins/daily-notes/dailyNotes.js'
import { eventTypesFacet, type DatedItemKind } from '@/plugins/daily-notes/datedItems.js'
import { useStartOfToday } from '@/plugins/daily-notes/today.js'
import { BacklinkGroup, useSourceParents } from '@/plugins/grouped-backlinks/BacklinkGroup.js'
import type { GroupHeaderActionScope } from '@/plugins/grouped-backlinks/facet.js'
import { useGroupedBacklinksConfig } from '@/plugins/grouped-backlinks/useGroupedBacklinksConfig.js'
import { useStickyGroupedResult } from '@/plugins/grouped-backlinks/useStickyGroupedResult.js'
import type { BlockRendererProps } from '@/types.js'
import { ownBacklogTypesFacet } from './facet.ts'
import { OVERDUE_ITEMS_QUERY } from './query.ts'
import { SinceField } from './SinceField.tsx'
import { effectiveSince, overdueDays, sinceProp } from './schema.ts'

const KINDS: readonly {kind: DatedItemKind; label: string; title: string}[] = [
  {kind: 'card', label: 'Cards', title: 'Review cards due on a past day'},
  {kind: 'date', label: 'Dates', title: 'Lines holding only a date: deferrals of the item above them'},
  {kind: 'reminder', label: 'Reminders', title: 'Notes written before the one date they mention: tasks and plans. Spread skips these'},
  {kind: 'mention', label: 'Mentions', title: 'Records, log entries, events and date ranges. Spread skips these'},
]
const DEFAULT_KINDS: readonly DatedItemKind[] = ['card', 'date', 'reminder']

const TEXT_BUTTON = 'rounded-sm px-1 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring'
const NO_PARENTS: never[] = []

const toggled = <T,>(set: ReadonlySet<T>, item: T): ReadonlySet<T> => {
  const next = new Set(set)
  if (!next.delete(item)) next.add(item)
  return next
}

export const OverdueView = ({block}: BlockRendererProps) => (
  <OverdueList key={block.id} block={block}/>
)
OverdueView.displayName = 'OverdueView'

const OverdueList = ({block}: {block: Block}) => {
  const {repo} = block
  const workspaceId = useWorkspaceId(block, repo.activeWorkspaceId ?? '')
  const [storedSince, setSince] = usePropertyValue(block, sinceProp)
  const since = useHandle(block, {selector: data => data ? effectiveSince(storedSince, data) : null})
  const today = todayIso(new Date(useStartOfToday()))
  const [filter] = usePluginPrefsProperty(backlinksPrefsType, dailyNoteBacklinksDefaultsProp)
  const groupingConfig = useGroupedBacklinksConfig(block)
  const [shownKinds, setShownKinds] = useState<ReadonlySet<DatedItemKind>>(new Set(DEFAULT_KINDS))
  const [openGroups, setOpenGroups] = useState<ReadonlySet<string>>(new Set())

  const dayIds = useMemo(
    () => since === null ? [] : overdueDays(since, today).map(iso => dailyNoteBlockId(workspaceId, iso)),
    [since, today, workspaceId],
  )
  const runtime = useAppRuntime()
  const settings = useMemo(() => ({
    workspaceId,
    eventTypes: [...runtime.read(eventTypesFacet)],
    ownBacklogTypes: [...runtime.read(ownBacklogTypesFacet)],
    kinds: KINDS.map(({kind}) => kind).filter(kind => shownKinds.has(kind)),
    filter,
    groupingConfig,
  }), [workspaceId, runtime, shownKinds, filter, groupingConfig])
  const {result, failed} = useStickyGroupedResult(
    repo.query[OVERDUE_ITEMS_QUERY]({...settings, dayIds}),
    // Without the day list: at midnight one more day of items joins the list,
    // and the rest stay where they are.
    {baselineKey: JSON.stringify([settings, since])},
  )
  const parentsBySourceId = useSourceParents(repo, result?.sourceParents ?? NO_PARENTS)
  const actionScope = useMemo<GroupHeaderActionScope>(
    () => ({repo, workspaceId, targetIds: dayIds}), [repo, workspaceId, dayIds])

  const groups = result?.groups ?? []
  const allOpen = groups.length > 0 && groups.every(group => openGroups.has(group.groupId))

  return (
    <div className="mt-4 border-t border-border pt-3" onClick={event => event.stopPropagation()}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="text-sm font-medium text-muted-foreground">Overdue</span>
        <span className="text-xs text-muted-foreground/70">
          {result ? `${result.total} in ${groups.length} ${groups.length === 1 ? 'group' : 'groups'}` : failed ? '' : 'Loading…'}
        </span>
        <span className="flex items-center gap-1" role="group" aria-label="What to show">
          {KINDS.map(({kind, label, title}) => (
            <button
              key={kind}
              type="button"
              title={title}
              aria-pressed={shownKinds.has(kind)}
              className={`${TEXT_BUTTON} ${shownKinds.has(kind) ? 'bg-accent text-foreground' : ''}`}
              onClick={() => setShownKinds(prev => toggled(prev, kind))}
            >
              {label} {result?.counts[kind] ?? ''}
            </button>
          ))}
        </span>
        <SinceField since={since ?? ''} today={today} disabled={repo.isReadOnly} onChange={setSince}/>
        <button
          type="button"
          className={TEXT_BUTTON}
          onClick={() => setOpenGroups(allOpen ? new Set() : new Set(groups.map(group => group.groupId)))}
        >
          {allOpen ? 'Collapse all' : 'Expand all'}
        </button>
      </div>
      {failed && <div className="mt-3 text-xs text-destructive">Could not load overdue items.</div>}
      {result && groups.length === 0 && <div className="mt-3 text-xs text-muted-foreground">Nothing overdue here.</div>}
      {groups.length > 0 && (
        <div className="mt-3 flex flex-col gap-2">
          {groups.map(group => (
            <BacklinkGroup
              key={group.groupId}
              group={group}
              parentsBySourceId={parentsBySourceId}
              actionScope={actionScope}
              view="overdue"
              open={openGroups.has(group.groupId)}
              onToggle={() => setOpenGroups(prev => toggled(prev, group.groupId))}
            />
          ))}
        </div>
      )}
    </div>
  )
}

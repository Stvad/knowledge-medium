import { useCallback, useMemo, useState, type MouseEvent } from 'react'
import { Filter, Pause, Play } from 'lucide-react'
import { Block } from '@/data/block'
import { useWorkspaceId } from '@/hooks/block.js'
import { useRepo } from '@/context/repo.js'
import { useBlockOpener } from '@/utils/navigation.js'
import { BacklinkFilters } from '@/plugins/backlinks/BacklinkFilters.js'
import type { BacklinksViewRendererProps } from '@/plugins/backlinks-view/facet.js'
import { BacklinksEmptyState } from '@/plugins/backlinks-view/BacklinksEmptyState.js'
import {
  hasBacklinksFilter,
  type BacklinksFilter,
} from '@/plugins/backlinks/query.js'
import { useBacklinkFilterState } from '@/plugins/backlinks/useStoredBacklinkFilter.js'
import type { GroupedBacklinkGroup } from './grouping.ts'
import { useGroupedBacklinksConfig } from './useGroupedBacklinksConfig.ts'
import type { GroupedBacklinksConfig } from './config.ts'
import {
  GROUPED_BACKLINKS_FOR_BLOCK_QUERY,
  type GroupedBacklinksResult,
} from './query.ts'
import type { GroupHeaderActionScope } from './facet.ts'
import { BacklinkGroup, useSourceParents } from './BacklinkGroup.tsx'
import { useStickyGroupedResult } from './useStickyGroupedResult.ts'

interface GroupedQueryArgs {
  workspaceId: string
  id: string
  groupingConfig: GroupedBacklinksConfig
  filter?: BacklinksFilter
}

const EMPTY_GROUPED_BACKLINKS: GroupedBacklinksResult = {
  groups: [],
  total: 0,
  unfilteredSourceIds: [],
  sourceParents: [],
}

const buildGroupedQueryArgs = (
  workspaceId: string,
  blockId: string,
  groupingConfig: GroupedBacklinksConfig,
  effectiveFilter: BacklinksFilter,
): GroupedQueryArgs => ({
  workspaceId,
  id: blockId,
  groupingConfig,
  ...(hasBacklinksFilter(effectiveFilter) ? {filter: effectiveFilter} : {}),
})

const GroupedReferencesGroup = (props: {
  group: GroupedBacklinkGroup
  parentsBySourceId: ReadonlyMap<string, Block[]>
  actionScope: GroupHeaderActionScope
}) => {
  const [open, setOpen] = useState(true)
  return <BacklinkGroup {...props} view="group" open={open} onToggle={() => setOpen(prev => !prev)}/>
}

export function GroupedLinkedReferences({block, controls}: BacklinksViewRendererProps) {
  const repo = useRepo()
  const workspaceId = useWorkspaceId(block, repo.activeWorkspaceId ?? '')

  return (
    <GroupedLinkedReferencesInner
      key={`${workspaceId}:${block.id}`}
      block={block}
      workspaceId={workspaceId}
      controls={controls}
    />
  )
}

function GroupedLinkedReferencesInner({
  block,
  workspaceId,
  controls,
}: {
  block: Block
  workspaceId: string
  controls?: BacklinksViewRendererProps['controls']
}) {
  const repo = block.repo
  const {
    filter,
    defaultFilter,
    effectiveFilter,
    defaultFilterConfigBlock,
    setFilter: setStoredFilter,
  } = useBacklinkFilterState(block)
  const openBlock = useBlockOpener({plainClick: 'navigator'})
  const filterActive = hasBacklinksFilter(effectiveFilter)
  const groupingConfig = useGroupedBacklinksConfig(block)
  const [open, setOpen] = useState(true)
  const [filtersOpenOverride, setFiltersOpenOverride] = useState<boolean | null>(null)
  const filtersOpen = filtersOpenOverride ?? filterActive
  const [liveUpdates, setLiveUpdates] = useState(true)

  const groupedArgs = useMemo(
    () => buildGroupedQueryArgs(workspaceId, block.id, groupingConfig, effectiveFilter),
    [workspaceId, block.id, groupingConfig, effectiveFilter],
  )
  const groupedHandle = repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY](groupedArgs)
  const {result} = useStickyGroupedResult(groupedHandle, {live: liveUpdates})

  const setFilter = useCallback((next: BacklinksFilter) => {
    setStoredFilter(next)
    if (hasBacklinksFilter(next)) setFiltersOpenOverride(true)
  }, [setStoredFilter])
  const openDefaultFilterConfig = useCallback((event: MouseEvent) => {
    openBlock(event, {blockId: defaultFilterConfigBlock.id, workspaceId})
  }, [defaultFilterConfigBlock.id, openBlock, workspaceId])

  const grouped = result ?? EMPTY_GROUPED_BACKLINKS
  const parentsBySourceId = useSourceParents(repo, grouped.sourceParents)
  const unfilteredCount = grouped.unfilteredSourceIds.length
  const actionScope = useMemo<GroupHeaderActionScope>(
    () => ({repo, workspaceId, targetIds: [block.id]}),
    [repo, workspaceId, block.id],
  )

  if (unfilteredCount === 0) return <BacklinksEmptyState controls={controls}/>

  const countLabel = filterActive
    ? `${grouped.total} / ${unfilteredCount}`
    : String(grouped.total)

  return (
    <>
      <div className="mt-4 pt-3 border-t border-border">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => setOpen(prev => !prev)}
            className="flex min-w-0 items-center gap-2 text-sm font-medium text-muted-foreground hover:text-foreground"
          >
            <span className="text-base leading-none">{open ? '▾' : '▸'}</span>
            <span>Grouped References</span>
            <span className="text-xs text-muted-foreground/70">{countLabel}</span>
          </button>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => setLiveUpdates(prev => !prev)}
              className={`rounded-sm p-1 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring ${
                !liveUpdates ? 'bg-accent text-foreground' : ''
              }`}
              title={liveUpdates ? 'Pause live updates' : 'Resume live updates'}
              aria-label={liveUpdates ? 'Pause live updates' : 'Resume live updates'}
              aria-pressed={!liveUpdates}
            >
              {liveUpdates ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
            </button>
            <button
              type="button"
              onClick={() => setFiltersOpenOverride(prev => !(prev ?? filterActive))}
              className={`rounded-sm p-1 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring ${
                filterActive ? 'bg-accent text-foreground' : ''
              }`}
              title="Filters"
              aria-label="Filters"
              aria-pressed={filtersOpen}
            >
              <Filter className="h-4 w-4" />
            </button>
            {controls}
          </div>
        </div>

        {open && (
          <>
            {filtersOpen && workspaceId && (
              <BacklinkFilters
                workspaceId={workspaceId}
                filter={filter}
                baseFilter={defaultFilter}
                baseLabel="Daily note defaults"
                baseConfigLabel="Open daily note defaults"
                onBaseConfigClick={openDefaultFilterConfig}
                onChange={setFilter}
              />
            )}
            {grouped.total === 0 ? (
              <div className="mt-3 text-xs text-muted-foreground">
                No matching references.
              </div>
            ) : (
              <div className="mt-3 flex flex-col gap-4">
                {grouped.groups.map(group => (
                  <GroupedReferencesGroup
                    key={group.groupId}
                    group={group}
                    parentsBySourceId={parentsBySourceId}
                    actionScope={actionScope}
                  />
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </>
  )
}

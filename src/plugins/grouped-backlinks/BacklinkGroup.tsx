import { useMemo } from 'react'
import type { Block } from '@/data/block'
import { useAppRuntime } from '@/extensions/runtimeContext.js'
import { LazyBlockEntry } from '@/plugins/backlinks/BlockEntry.js'
import { LazyBlockEntryList } from '@/plugins/backlinks/LazyBlockEntryList.js'
import { groupedBacklinksGroupHeaderActionsFacet, type GroupHeaderActionScope } from './facet.ts'
import { GroupHeaderAction } from './GroupHeaderAction.tsx'
import type { GroupedBacklinkGroup } from './grouping.ts'
import type { GroupedBacklinkSourceParents } from './query.ts'

/** Each source's chain as blocks, for `BacklinkGroup`. */
export const useSourceParents = (
  repo: Block['repo'],
  sourceParents: readonly GroupedBacklinkSourceParents[],
): ReadonlyMap<string, Block[]> => useMemo(
  () => new Map(sourceParents.map(({sourceId, parentIds}) => [sourceId, parentIds.map(id => repo.block(id))])),
  [repo, sourceParents],
)

interface BacklinkGroupProps {
  group: GroupedBacklinkGroup
  /** The chain each entry paints, for as long as that source is the block it
   *  shows. It comes with the grouping, so a paused view keeps the ancestry its
   *  groups were built from. */
  parentsBySourceId: ReadonlyMap<string, Block[]>
  actionScope: GroupHeaderActionScope
  /** Names the view, so two on one page never share an entry's render scope. */
  view: string
  open: boolean
  onToggle: () => void
}

/** One group of a grouped backlinks list: its header, buttons and entries. */
export const BacklinkGroup = ({group, parentsBySourceId, actionScope, view, open, onToggle}: BacklinkGroupProps) => {
  const {repo} = actionScope
  const headerActions = useAppRuntime().read(groupedBacklinksGroupHeaderActionsFacet)
  const sourceBlocks = useMemo(() => group.sourceIds.map(id => repo.block(id)), [group.sourceIds, repo])

  return (
    <div className="border-l border-border/80 pl-3">
      <div className="flex min-w-0 items-center gap-1 py-1">
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-center gap-2 text-sm font-medium text-muted-foreground hover:text-foreground"
        >
          <span className="text-base leading-none">{open ? '▾' : '▸'}</span>
          <span className="truncate">{group.label}</span>
          <span className="text-xs text-muted-foreground/70">{group.sourceIds.length}</span>
        </button>
        {headerActions.length > 0 && (
          <div className="flex shrink-0 items-center gap-0.5">
            {headerActions.map((entry, index) => (
              <GroupHeaderAction
                key={`${entry.actionId}:${index}`}
                entry={entry}
                sourceBlocks={sourceBlocks}
                scope={actionScope}
              />
            ))}
          </div>
        )}
      </div>
      {open && (
        <div className="mt-1">
          <LazyBlockEntryList
            blocks={sourceBlocks}
            listKey={`${view}:${group.groupId}`}
            className="flex flex-col gap-2"
            renderEntry={source => (
              <LazyBlockEntry
                key={source.id}
                block={source}
                scopeId={`${view}:${group.groupId}:${source.id}`}
                initialParents={parentsBySourceId.get(source.id)}
              />
            )}
          />
        </div>
      )}
    </div>
  )
}

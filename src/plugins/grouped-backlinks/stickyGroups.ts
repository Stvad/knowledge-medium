import type { GroupedBacklinkGroup } from './grouping.ts'
import type { GroupedBacklinksResult } from './query.ts'

interface StickySourceClaims {
  claimedSourceIds: Set<string>
  fieldClaimedSourceIds: Set<string>
}

/** Every group and membership shown so far. Kept after a source leaves, so one
 *  that comes back (undo, say) returns to its place. */
export interface StickyGroupsState {
  groupOrder: string[]
  groupsById: ReadonlyMap<string, GroupedBacklinkGroup>
  ownedSourceIdsByGroupId: ReadonlyMap<string, readonly string[]>
  fallbackGroupId?: string
}

const currentSourceIdsForGroupedResult = (
  grouped: GroupedBacklinksResult,
): ReadonlySet<string> => {
  const parentSourceIds = grouped.sourceParents.map(entry => entry.sourceId)
  if (parentSourceIds.length > 0 || grouped.total === 0) return new Set(parentSourceIds)
  return new Set(grouped.groups.flatMap(group => group.sourceIds))
}

const groupCanShareClaimedSources = (groupId: string): boolean =>
  groupId.startsWith('field:')

const stickySourceIdsForGroup = ({
  groupId,
  previousGroup,
  nextGroup,
  currentSourceIds,
  claims,
  retainedSourceIds,
}: {
  groupId: string
  previousGroup?: GroupedBacklinkGroup
  nextGroup?: GroupedBacklinkGroup
  currentSourceIds: ReadonlySet<string>
  claims: StickySourceClaims
  retainedSourceIds?: ReadonlySet<string>
}): string[] => {
  const canShareClaimedSources = groupCanShareClaimedSources(groupId)
  const sourceIds: string[] = []
  const seenSourceIds = new Set<string>()
  const append = (sourceId: string) => {
    if (!currentSourceIds.has(sourceId)) return
    if (seenSourceIds.has(sourceId)) return
    if (
      claims.claimedSourceIds.has(sourceId) &&
      !retainedSourceIds?.has(sourceId) &&
      (!canShareClaimedSources || !claims.fieldClaimedSourceIds.has(sourceId))
    ) return
    seenSourceIds.add(sourceId)
    sourceIds.push(sourceId)
  }

  for (const sourceId of previousGroup?.sourceIds ?? []) append(sourceId)
  for (const sourceId of nextGroup?.sourceIds ?? []) append(sourceId)
  for (const sourceId of sourceIds) {
    claims.claimedSourceIds.add(sourceId)
    if (canShareClaimedSources) claims.fieldClaimedSourceIds.add(sourceId)
  }

  return sourceIds
}

const fallbackGroupFromStickyState = (
  sticky: StickyGroupsState | null,
): GroupedBacklinkGroup | undefined => (
  sticky?.fallbackGroupId ? sticky.groupsById.get(sticky.fallbackGroupId) : undefined
)

/** Keeps every source in the group it was first shown in, and every group in
 *  its place, while a live list is worked through. A fresh grouping would
 *  reshuffle as sources leave: a group down to one member dissolves into Other,
 *  and overlapping groups trade members. */
export const stabilizeGroupedResult = <R extends GroupedBacklinksResult>(
  grouped: R,
  previousState: StickyGroupsState | null,
): {result: R; sticky: StickyGroupsState} => {
  const nextGroups = grouped.groups.filter(group => !group.fallback)
  const previousGroups = previousState?.groupOrder
    .map(groupId => previousState.groupsById.get(groupId))
    .filter((group): group is GroupedBacklinkGroup => group !== undefined) ?? []
  const nextGroupsById = new Map(nextGroups.map(group => [group.groupId, group]))
  const previousGroupsById = new Map(previousGroups.map(group => [group.groupId, group]))
  const previousGroupOrder = previousState?.groupOrder ?? []
  const knownGroupIds = new Set(previousGroupOrder)
  const groupOrder = [
    ...previousGroupOrder,
    ...nextGroups
      .map(group => group.groupId)
      .filter(groupId => !knownGroupIds.has(groupId)),
  ]
  const currentSourceIds = currentSourceIdsForGroupedResult(grouped)
  const previousFallbackGroup = fallbackGroupFromStickyState(previousState)
  const previousOwnedSourceIdsByGroupId: ReadonlyMap<string, readonly string[]> =
    previousState?.ownedSourceIdsByGroupId ?? new Map()
  const retainedSourceIdsByGroupId = new Map<string, ReadonlySet<string>>()
  const claims: StickySourceClaims = {
    claimedSourceIds: new Set(),
    fieldClaimedSourceIds: new Set(),
  }
  for (const group of [...previousGroups, ...(previousFallbackGroup ? [previousFallbackGroup] : [])]) {
    const previousOwnedSourceIds = previousOwnedSourceIdsByGroupId.get(group.groupId) ?? group.sourceIds
    const retainedSourceIds = new Set(
      previousOwnedSourceIds.filter(sourceId => currentSourceIds.has(sourceId)),
    )
    if (retainedSourceIds.size === 0) continue
    retainedSourceIdsByGroupId.set(group.groupId, retainedSourceIds)
    for (const sourceId of retainedSourceIds) {
      claims.claimedSourceIds.add(sourceId)
      if (groupCanShareClaimedSources(group.groupId)) {
        claims.fieldClaimedSourceIds.add(sourceId)
      }
    }
  }
  const stickyGroupsById = new Map<string, GroupedBacklinkGroup>(
    previousState?.groupsById ?? [],
  )
  const stickyOwnedSourceIdsByGroupId = new Map<string, readonly string[]>(
    previousState?.ownedSourceIdsByGroupId ?? [],
  )
  const groups = groupOrder
    .map(groupId => {
      const previousGroup = previousGroupsById.get(groupId)
      const nextGroup = nextGroupsById.get(groupId)
      const group = nextGroup ?? previousGroup
      if (!group) return undefined
      const previousOwnedSourceIds = previousOwnedSourceIdsByGroupId.get(groupId) ?? previousGroup?.sourceIds ?? []
      const sourceIds = stickySourceIdsForGroup({
        groupId,
        previousGroup: previousGroup ? {...previousGroup, sourceIds: [...previousOwnedSourceIds]} : undefined,
        nextGroup,
        currentSourceIds,
        claims,
        retainedSourceIds: retainedSourceIdsByGroupId.get(groupId),
      })
      stickyGroupsById.set(groupId, {...group, sourceIds: []})
      const ownedSourceIds = [...new Set([...previousOwnedSourceIds, ...sourceIds])]
      if (ownedSourceIds.length > 0) stickyOwnedSourceIdsByGroupId.set(groupId, ownedSourceIds)
      if (sourceIds.length === 0) return undefined
      return {...group, sourceIds, fallback: false}
    })
    .filter((group): group is GroupedBacklinkGroup => group !== undefined)

  const nextFallbackGroup = grouped.groups.find(group => group.fallback)
  const fallbackGroup = nextFallbackGroup ?? previousFallbackGroup
  let fallbackGroupId = previousState?.fallbackGroupId
  if (fallbackGroup) {
    fallbackGroupId = fallbackGroup.groupId
    const previousOwnedSourceIds = previousOwnedSourceIdsByGroupId.get(fallbackGroup.groupId)
      ?? previousFallbackGroup?.sourceIds
      ?? []
    const sourceIds = stickySourceIdsForGroup({
      groupId: fallbackGroup.groupId,
      previousGroup: previousFallbackGroup ? {
        ...previousFallbackGroup,
        sourceIds: [...previousOwnedSourceIds],
      } : undefined,
      nextGroup: nextFallbackGroup,
      currentSourceIds,
      claims,
      retainedSourceIds: retainedSourceIdsByGroupId.get(fallbackGroup.groupId),
    })
    stickyGroupsById.set(fallbackGroup.groupId, {...fallbackGroup, sourceIds: [], fallback: true})
    const ownedSourceIds = [...new Set([...previousOwnedSourceIds, ...sourceIds])]
    if (ownedSourceIds.length > 0) {
      stickyOwnedSourceIdsByGroupId.set(fallbackGroup.groupId, ownedSourceIds)
    }
    if (sourceIds.length > 0) groups.push({...fallbackGroup, sourceIds, fallback: true})
  }

  return {
    result: {...grouped, groups},
    sticky: {
      groupOrder,
      groupsById: stickyGroupsById,
      ownedSourceIdsByGroupId: stickyOwnedSourceIdsByGroupId,
      fallbackGroupId,
    },
  }
}

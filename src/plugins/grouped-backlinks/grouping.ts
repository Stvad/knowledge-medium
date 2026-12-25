import {
  EMPTY_GROUPED_BACKLINKS_CONFIG,
  normalizeGroupedBacklinksConfig,
  type GroupedBacklinksConfig,
} from './config.ts'

export interface GroupedBacklinkCandidate {
  sourceId: string
  groupId: string
  groupLabel: string
  /** `'attribute'` comes from a context block's `groupWith` property
   *  expansion (roam-date's `addAttributeGroups` equivalent). `'type'`
   *  comes from `types` property enrichment — either the context block's
   *  own types, or types of blocks the context block references one hop
   *  out. Both are treated like `'ref'` for priority — they participate
   *  in the normal pool. */
  kind: 'ref' | 'root' | 'field' | 'attribute' | 'type'
}

export interface GroupedBacklinkGroup {
  groupId: string
  label: string
  sourceIds: string[]
  fallback: boolean
  /** The block this group is, or null for a field, type or fallback group,
   *  whose `groupId` is synthetic (`field:…`, `type:…`). */
  blockId: string | null
}

/** Candidate kinds whose `groupId` is a block id. */
const isBlockKind = (kind: GroupedBacklinkCandidate['kind']): boolean =>
  kind === 'ref' || kind === 'root' || kind === 'attribute'

/** Group ids a synthetic candidate claims: every field and type candidate's,
 *  and the fallback's. A block whose id equals one (only sync can deliver an
 *  id like `field:reviewer`) is not offered as a group, so a `groupId` names
 *  one group and a synthetic group never takes a block's members or header.
 *  Accepted: the claim holds even when that synthetic candidate is filtered
 *  out later, and the block's sources then fall to other groups. */
const reservedGroupIds = (candidates: readonly GroupedBacklinkCandidate[]): Set<string> => {
  const reserved = new Set([FALLBACK_GROUP_ID])
  for (const candidate of candidates) if (!isBlockKind(candidate.kind)) reserved.add(candidate.groupId)
  return reserved
}

interface CandidateGroup {
  groupId: string
  label: string
  sourceIds: Set<string>
  /** How many of `sourceIds` no emitted group has taken. */
  unclaimed: number
  priority: GroupPriority
  kind: GroupedBacklinkCandidate['kind']
}

type GroupPriority = 'high' | 'default' | 'low'

export const FALLBACK_GROUP_ID = '__grouped_backlinks_other__'
export const FALLBACK_GROUP_LABEL = 'Other'

interface GroupingMatcher {
  highPriorityTags: ReadonlySet<string>
  lowPriorityTags: ReadonlySet<string>
  excludedTags: ReadonlySet<string>
  excludedPatterns: readonly RegExp[]
}

const toSet = (values: readonly string[]): ReadonlySet<string> =>
  new Set(values.map(value => value.trim()).filter(Boolean))

const toRegExp = (pattern: string): RegExp | null => {
  try {
    return new RegExp(pattern)
  } catch {
    return null
  }
}

const buildMatcher = (config: GroupedBacklinksConfig): GroupingMatcher => ({
  highPriorityTags: toSet(config.highPriorityTags),
  lowPriorityTags: toSet(config.lowPriorityTags),
  excludedTags: toSet(config.excludedTags),
  excludedPatterns: config.excludedPatterns
    .map(toRegExp)
    .filter((pattern): pattern is RegExp => pattern !== null),
})

const matchesAnyPattern = (label: string, patterns: readonly RegExp[]): boolean =>
  patterns.some(pattern => pattern.test(label))

const classify = (
  candidate: GroupedBacklinkCandidate,
  matcher: GroupingMatcher,
): GroupPriority => {
  if (matcher.highPriorityTags.has(candidate.groupLabel)) return 'high'
  if (candidate.kind === 'root' || matcher.lowPriorityTags.has(candidate.groupLabel)) {
    return 'low'
  }
  return 'default'
}

const labelExcluded = (label: string, matcher: GroupingMatcher): boolean =>
  !label.trim() ||
  matcher.excludedTags.has(label) ||
  matchesAnyPattern(label, matcher.excludedPatterns)

const priorityRank = (priority: GroupPriority): number => {
  switch (priority) {
    case 'high': return 3
    case 'default': return 2
    case 'low': return 1
  }
}

/** The group with the most unclaimed sources, the first of them on a tie. */
const largestUnclaimed = (groups: Iterable<CandidateGroup>, minSize: number): CandidateGroup | null => {
  let best: CandidateGroup | null = null
  for (const group of groups) {
    if (group.unclaimed >= minSize && group.unclaimed > (best?.unclaimed ?? 0)) best = group
  }
  return best
}

export const buildGroupedBacklinks = ({
  targetIds,
  sourceOrder,
  candidates,
  groupingConfig = EMPTY_GROUPED_BACKLINKS_CONFIG,
  minGroupSize = 2,
}: {
  /** The blocks whose backlinks these are; none is a group of its own. */
  targetIds: readonly string[]
  sourceOrder: readonly string[]
  candidates: readonly GroupedBacklinkCandidate[]
  groupingConfig?: GroupedBacklinksConfig
  minGroupSize?: number
}): GroupedBacklinkGroup[] => {
  const targets = new Set(targetIds)
  const sourceSet = new Set(sourceOrder)
  const matcher = buildMatcher(normalizeGroupedBacklinksConfig(groupingConfig))
  const groups = new Map<string, CandidateGroup>()
  const reserved = reservedGroupIds(candidates)
  for (const candidate of candidates) {
    if (
      targets.has(candidate.groupId) ||
      !sourceSet.has(candidate.sourceId) ||
      (isBlockKind(candidate.kind) && reserved.has(candidate.groupId)) ||
      labelExcluded(candidate.groupLabel, matcher)
    ) {
      continue
    }
    const priority = classify(candidate, matcher)
    const existing = groups.get(candidate.groupId)
    if (existing) {
      existing.sourceIds.add(candidate.sourceId)
      existing.unclaimed = existing.sourceIds.size
      if (priorityRank(priority) > priorityRank(existing.priority)) {
        existing.priority = priority
      }
      continue
    }
    groups.set(candidate.groupId, {
      groupId: candidate.groupId,
      label: candidate.groupLabel,
      sourceIds: new Set([candidate.sourceId]),
      unclaimed: 1,
      priority,
      kind: candidate.kind,
    })
  }

  const position = new Map(sourceOrder.map((id, index) => [id, index]))
  const inSourceOrder = (ids: Iterable<string>): string[] =>
    [...ids].sort((a, b) => position.get(a)! - position.get(b)!)

  // Claiming a source updates only the groups that hold it. A page can have a
  // thousand groups, most of them emitted, so recounting the rest each time
  // costs groups squared times sources.
  const groupsOf = new Map<string, CandidateGroup[]>()
  for (const group of groups.values()) {
    for (const id of group.sourceIds) {
      const holders = groupsOf.get(id)
      if (holders) holders.push(group)
      else groupsOf.set(id, [group])
    }
  }
  const consumed = new Set<string>()
  const claim = (id: string): void => {
    if (consumed.has(id)) return
    consumed.add(id)
    for (const group of groupsOf.get(id) ?? []) group.unclaimed -= 1
  }
  const result: GroupedBacklinkGroup[] = []

  const fieldGroupsByPriority = new Map<GroupPriority, CandidateGroup[]>()
  const fieldGroups = Array.from(groups.values())
    .filter(group => group.kind === 'field')
    .sort((a, b) => a.label.localeCompare(b.label))
  for (const group of fieldGroups) {
    const priorityGroups = fieldGroupsByPriority.get(group.priority) ?? []
    priorityGroups.push(group)
    fieldGroupsByPriority.set(group.priority, priorityGroups)
    group.sourceIds.forEach(claim)
  }

  const consumePriority = (priority: GroupPriority) => {
    // High-priority groups are always surfaced — even a single-item group must
    // appear at the top rather than getting absorbed into the Other fallback.
    const minSize = priority === 'high' ? 1 : minGroupSize
    const priorityGroups = Array.from(groups.values())
      .filter(group => group.priority === priority && group.kind !== 'field')
    // Each round leaves the picked group with nothing unclaimed.
    for (;;) {
      const picked = largestUnclaimed(priorityGroups, minSize)
      if (!picked) return
      const members = inSourceOrder(picked.sourceIds).filter(id => !consumed.has(id))
      members.forEach(claim)
      result.push({
        groupId: picked.groupId,
        label: picked.label,
        sourceIds: members,
        fallback: false,
        blockId: isBlockKind(picked.kind) ? picked.groupId : null,
      })
    }
  }

  const emitFieldGroups = (priority: GroupPriority) => {
    for (const group of fieldGroupsByPriority.get(priority) ?? []) {
      result.push({
        groupId: group.groupId,
        label: group.label,
        sourceIds: inSourceOrder(group.sourceIds),
        fallback: false,
        blockId: null,
      })
    }
  }

  for (const priority of ['high', 'default', 'low'] as const) {
    consumePriority(priority)
    emitFieldGroups(priority)
  }

  const fallbackIds = sourceOrder.filter(id => !consumed.has(id))
  if (fallbackIds.length > 0) {
    result.push({
      groupId: FALLBACK_GROUP_ID,
      label: FALLBACK_GROUP_LABEL,
      sourceIds: fallbackIds,
      fallback: true,
      blockId: null,
    })
  }

  return result
}

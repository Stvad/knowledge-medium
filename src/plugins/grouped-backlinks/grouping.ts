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

const orderedMembers = (
  group: CandidateGroup,
  sourceOrder: readonly string[],
  consumed: ReadonlySet<string>,
): string[] => sourceOrder.filter(id => group.sourceIds.has(id) && !consumed.has(id))

const pickLargestGroup = (
  groups: readonly CandidateGroup[],
  sourceOrder: readonly string[],
  consumed: ReadonlySet<string>,
  minSize: number,
): { group: CandidateGroup; members: string[] } | null => {
  let best: { group: CandidateGroup; members: string[] } | null = null
  for (const group of groups) {
    const members = orderedMembers(group, sourceOrder, consumed)
    if (members.length < minSize) continue
    if (!best || members.length > best.members.length) {
      best = {group, members}
    }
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
      if (priorityRank(priority) > priorityRank(existing.priority)) {
        existing.priority = priority
      }
      continue
    }
    groups.set(candidate.groupId, {
      groupId: candidate.groupId,
      label: candidate.groupLabel,
      sourceIds: new Set([candidate.sourceId]),
      priority,
      kind: candidate.kind,
    })
  }

  const consumed = new Set<string>()
  const result: GroupedBacklinkGroup[] = []

  const fieldGroupsByPriority = new Map<GroupPriority, CandidateGroup[]>()
  const fieldGroups = Array.from(groups.values())
    .filter(group => group.kind === 'field')
    .sort((a, b) => a.label.localeCompare(b.label))
  for (const group of fieldGroups) {
    const members = orderedMembers(group, sourceOrder, new Set())
    if (members.length === 0) continue
    const priorityGroups = fieldGroupsByPriority.get(group.priority) ?? []
    priorityGroups.push(group)
    fieldGroupsByPriority.set(group.priority, priorityGroups)
    for (const id of members) consumed.add(id)
  }

  const consumePriority = (priority: GroupPriority) => {
    // High-priority groups are always surfaced — even a single-item group must
    // appear at the top rather than getting absorbed into the Other fallback.
    const minSize = priority === 'high' ? 1 : minGroupSize
    const priorityGroups = Array.from(groups.values())
      .filter(group => group.priority === priority && group.kind !== 'field')
    while (priorityGroups.length > 0) {
      const picked = pickLargestGroup(priorityGroups, sourceOrder, consumed, minSize)
      if (!picked) return
      result.push({
        groupId: picked.group.groupId,
        label: picked.group.label,
        sourceIds: picked.members,
        fallback: false,
        blockId: isBlockKind(picked.group.kind) ? picked.group.groupId : null,
      })
      for (const id of picked.members) consumed.add(id)
      const idx = priorityGroups.indexOf(picked.group)
      if (idx >= 0) priorityGroups.splice(idx, 1)
    }
  }

  const emitFieldGroups = (priority: GroupPriority) => {
    for (const group of fieldGroupsByPriority.get(priority) ?? []) {
      const members = orderedMembers(group, sourceOrder, new Set())
      result.push({
        groupId: group.groupId,
        label: group.label,
        sourceIds: members,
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

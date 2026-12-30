import { defaultFilter } from 'cmdk'

/** What a palette row is matched on: its cmdk `value` and `keywords`. */
export interface SearchableItem {
  value: string
  keywords: string[]
}

// cmdk's score moves by large factors with the shape of a match (a run that
// starts a word scores about 0.9, one that starts mid-word about 0.17) and by
// fractions of a percent with letter case and skipped separators. One decimal
// keeps the first and drops the second, so equally good matches tie.
const matchTier = (score: number): number => Math.round(score * 10)

/**
 * The groups and rows to show for `search`, in display order: each group
 * keeps only its matching rows, best first, and the group holding the better
 * match comes first. Groups whose best matches tie keep their incoming order,
 * as do equally scored rows.
 *
 * Enter runs the first row, so the first row must be the best match overall:
 * a loose match must never sit above an exact one because its group does.
 */
export const rankGroups = <Group extends {items: readonly SearchableItem[]}>(
  groups: readonly Group[],
  search: string,
): readonly Group[] =>
  groups
    .flatMap(group => {
      const matches = group.items
        .map(item => ({item, score: defaultFilter(item.value, search, item.keywords)}))
        .filter(({score}) => score > 0)
        .sort((a, b) => b.score - a.score)
      if (matches.length === 0) return []
      return [{
        group: {...group, items: matches.map(({item}) => item)},
        tier: matchTier(matches[0].score),
      }]
    })
    .sort((a, b) => b.tier - a.tier)
    .map(({group}) => group)

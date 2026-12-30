import { defaultFilter } from 'cmdk'

/** What a palette row is matched on. */
export interface SearchableItem {
  /** With `keywords`, everything a query may find the row by. */
  value: string
  keywords: string[]
  /** What the row shows. */
  label: string
}

// cmdk's score moves by large factors with the shape of a match (a run that
// starts a word scores about 0.9, one that starts mid-word about 0.17) and by
// fractions of a percent with letter case and skipped separators. One decimal
// keeps the first and drops the second, so equally good matches tie.
const matchTier = (score: number): number => Math.round(score * 10)

/**
 * The groups and rows to show for `search`, in display order.
 *
 * A row is shown when the query finds it anywhere in its searchable text. It
 * is ranked by how well the query matches its LABEL, the one part someone
 * reads and types from; the match on everything else (the action id, the
 * context, the group heading) only orders rows whose labels match equally
 * well. A group ranks as its best row does. Groups that tie keep their
 * incoming order, as do rows.
 *
 * The first row is the one selected after a keystroke, so Enter runs it: a
 * loose match must never sit above an exact one because its group does.
 */
export const rankGroups = <Group extends {items: readonly SearchableItem[]}>(
  groups: readonly Group[],
  search: string,
): readonly Group[] => {
  if (search.trim() === '') return groups
  return groups
    .flatMap(group => {
      const matches = group.items
        .map(item => ({item, found: defaultFilter(item.value, search, item.keywords)}))
        .filter(({found}) => found > 0)
        .map(match => ({...match, label: matchTier(defaultFilter(match.item.label, search))}))
        .sort((a, b) => b.label - a.label || b.found - a.found)
      if (matches.length === 0) return []
      const [best] = matches
      return [{
        group: {...group, items: matches.map(({item}) => item)},
        label: best.label,
        found: matchTier(best.found),
      }]
    })
    .sort((a, b) => b.label - a.label || b.found - a.found)
    .map(({group}) => group)
}

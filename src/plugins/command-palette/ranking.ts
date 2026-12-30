import { defaultFilter } from 'cmdk'

/** What a palette row is matched on. */
export interface SearchableItem {
  /** With `keywords`, everything a query may find the row by. That includes
   *  what the row shares with its whole group: the context and its heading. */
  value: string
  keywords: string[]
  /** The text that tells the row from the others in its group. */
  own: string
}

// cmdk's score moves by large factors with the shape of a match (a run that
// starts a word scores about 0.9, one that starts mid-word about 0.17) and by
// fractions of a percent with letter case and skipped separators. One decimal
// keeps the first and drops the second, so equally good matches tie.
const matchTier = (score: number): number => Math.round(score * 10)

/**
 * The groups and rows to show for `search`, in display order. A group keeps
 * the rows the query finds at all; they are ordered, and the groups after
 * them, by how well the query matches a row's OWN text. Text a group's rows
 * share finds them but cannot rank them: a query that is the start of a
 * context's name matches every row of that group equally and says nothing
 * about which row was meant. Groups whose best rows tie keep their incoming
 * order, as do equally scored rows.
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
        .map(item => ({
          item,
          found: defaultFilter(item.value, search, item.keywords),
          own: defaultFilter(item.own, search),
        }))
        .filter(({found}) => found > 0)
        .sort((a, b) => b.own - a.own)
      if (matches.length === 0) return []
      return [{
        group: {...group, items: matches.map(({item}) => item)},
        tier: matchTier(matches[0].own),
      }]
    })
    .sort((a, b) => b.tier - a.tier)
    .map(({group}) => group)

import { defaultFilter } from 'cmdk'

/** What a palette row is matched on. */
export interface SearchableItem {
  /** What the row shows. */
  label: string
  /** What else a query may find the row by. */
  value: string
  keywords: string[]
}

// cmdk's score says where a match starts: 1 when it is the whole text, 0.99
// when it starts the text, about 0.9 when it starts a later word, and 0.17 or
// less when it starts mid-word. Letter case and skipped separators move a
// score by fractions of a percent.
const WHOLE_TEXT = 0.995
const WORD_START = 0.5

/** One decimal keeps where a match starts and drops the fractions, so
 *  equally good matches tie. */
const tenths = (score: number): number => Math.round(score * 10)

/** A label's rank for a query: highest when the query is the whole label,
 *  and none unless the match starts a word of it. A scattered match says
 *  nothing about a label. */
const labelTier = (score: number): number => {
  if (score > WHOLE_TEXT) return 11
  return score < WORD_START ? 0 : tenths(score)
}

interface Rank {
  label: number
  found: number
}

const bestFirst = (a: Rank, b: Rank): number => b.label - a.label || b.found - a.found

/**
 * The groups and rows to show for `search`, best match first.
 *
 * A row is shown when the query matches its text anywhere. It is ranked by
 * the match on its LABEL, the one part someone reads and types from, and
 * then by the match on its whole text. A group ranks as its best row does.
 * Between groups the whole-text score is compared to one decimal, so groups
 * that match equally well keep their incoming order.
 *
 * The first row is the one selected after a keystroke, so Enter runs it: a
 * loose match must never sit above an exact one because its group does.
 */
export const rankGroups = <Group extends {items: readonly SearchableItem[]}>(
  groups: readonly Group[],
  search: string,
): readonly Group[] => {
  const query = search.trim()
  return groups
    .flatMap(group => {
      const rows = group.items
        .flatMap(item => {
          const found = defaultFilter(item.value, query, [...item.keywords, item.label])
          if (found === 0) return []
          return [{item, found, label: labelTier(defaultFilter(item.label, query))}]
        })
        .sort(bestFirst)
      if (rows.length === 0) return []
      const [best] = rows
      return [{
        group: {...group, items: rows.map(({item}) => item)},
        label: best.label,
        found: tenths(best.found),
      }]
    })
    .sort(bestFirst)
    .map(({group}) => group)
}

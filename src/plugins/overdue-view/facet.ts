import { defineFacet } from '@/facets/facet.js'

/** Types whose overdue blocks have a list of their own, so the overdue view
 *  leaves them out. Contributed by whoever owns that list. */
export const ownBacklogTypesFacet = defineFacet<string, readonly string[]>({
  id: 'overdue-view.own-backlog-types',
  validate: (value): value is string => typeof value === 'string' && value !== '',
})

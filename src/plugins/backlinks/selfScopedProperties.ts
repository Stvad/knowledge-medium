import { defineFacet } from '@/facets/facet.js'

/** Names of properties that say something about the block carrying them and
 *  nothing about what sits under it, so a filter on one asks the block alone.
 *  Contributed by the plugin that owns the property. A filter on any other
 *  property matches a block when it or an ancestor does. */
export const selfScopedPropertiesFacet = defineFacet<string, ReadonlySet<string>>({
  id: 'backlinks.self-scoped-properties',
  empty: () => new Set(),
  validate: (value): value is string => typeof value === 'string' && value !== '',
  combine: names => new Set(names),
})

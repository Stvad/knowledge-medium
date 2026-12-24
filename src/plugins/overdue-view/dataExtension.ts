import { definitionSeedsFacet, queriesFacet, typeSeedsFacet } from '@/data/facets.js'
import type { AppExtension } from '@/facets/facet.js'
import { overdueItemsQuery } from './query.ts'
import { overdueViewType, sinceProp } from './schema.ts'

export const overdueViewDataExtension: AppExtension = [
  definitionSeedsFacet.of(sinceProp, {source: 'overdue-view'}),
  typeSeedsFacet.of(overdueViewType, {source: 'overdue-view'}),
  queriesFacet.of(overdueItemsQuery, {source: 'overdue-view'}),
]

import { definitionSeedsFacet, typeSeedsFacet } from '@/data/facets.js'
import type { AppExtension } from '@/facets/facet.js'
import { noticeDaysProp, occurrenceType, recurringEventType, ruleProp, writtenDayProp } from './schema.ts'

const SOURCE = 'recurring-events'

export const recurringEventsDataExtension: AppExtension = [
  definitionSeedsFacet.of(ruleProp, {source: SOURCE}),
  definitionSeedsFacet.of(noticeDaysProp, {source: SOURCE}),
  definitionSeedsFacet.of(writtenDayProp, {source: SOURCE}),
  typeSeedsFacet.of(recurringEventType, {source: SOURCE}),
  typeSeedsFacet.of(occurrenceType, {source: SOURCE}),
]

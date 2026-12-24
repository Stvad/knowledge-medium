import { definitionSeedsFacet, typeSeedsFacet } from '@/data/facets.js'
import type { AppExtension } from '@/facets/facet.js'
import { eventTypesFacet } from '@/plugins/daily-notes/datedItems.js'
import {
  noticeDaysProp, OCCURRENCE_TYPE, occurrenceType, RECURRING_EVENT_TYPE, recurringEventType, ruleProp, writtenDayProp,
} from './schema.ts'

const SOURCE = 'recurring-events'

export const recurringEventsDataExtension: AppExtension = [
  definitionSeedsFacet.of(ruleProp, {source: SOURCE}),
  definitionSeedsFacet.of(noticeDaysProp, {source: SOURCE}),
  definitionSeedsFacet.of(writtenDayProp, {source: SOURCE}),
  typeSeedsFacet.of(recurringEventType, {source: SOURCE}),
  typeSeedsFacet.of(occurrenceType, {source: SOURCE}),
  eventTypesFacet.of(OCCURRENCE_TYPE, {source: SOURCE}),
  // An event may name a date in its own text, like the day it first happened.
  eventTypesFacet.of(RECURRING_EVENT_TYPE, {source: SOURCE}),
]

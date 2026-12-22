import { definitionSeedsFacet, typeSeedsFacet } from '@/data/facets'
import type { AppExtension } from '@/facets/facet'
import { backlinkEdgeExclusionsFacet } from '@/plugins/backlinks/edgeExclusions.js'
import { lessonType, stepIdProp, stepType, stepWatchesProp } from './schema.ts'

const SOURCE = 'onboarding'

export const onboardingDataExtension: AppExtension = [
  definitionSeedsFacet.of(stepIdProp, {source: SOURCE}),
  definitionSeedsFacet.of(stepWatchesProp, {source: SOURCE}),
  typeSeedsFacet.of(lessonType, {source: SOURCE}),
  typeSeedsFacet.of(stepType, {source: SOURCE}),
  // Plumbing, not a mention: the reading list would otherwise open with a
  // reference count the learner never made.
  backlinkEdgeExclusionsFacet.of({kind: 'field', field: stepWatchesProp.name}, {source: SOURCE}),
]

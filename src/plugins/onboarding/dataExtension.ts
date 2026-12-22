import { definitionSeedsFacet, typeSeedsFacet } from '@/data/facets'
import type { AppExtension } from '@/facets/facet'
import { lessonType, practiceProp, practiceType, stepIdProp, stepType } from './schema.ts'

const SOURCE = 'onboarding'

export const onboardingDataExtension: AppExtension = [
  [stepIdProp, practiceProp].map(seed => definitionSeedsFacet.of(seed, {source: SOURCE})),
  [lessonType, stepType, practiceType].map(seed => typeSeedsFacet.of(seed, {source: SOURCE})),
]

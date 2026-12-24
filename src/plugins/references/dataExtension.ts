import {
  contentReferencePrefillsFacet,
  referencesRederiveFacet,
  invalidationRulesFacet,
  localSchemaFacet,
  postCommitProcessorsFacet,
  sameTxProcessorsFacet,
} from '@/data/facets.js'
import type { AppExtension } from '@/facets/facet.js'
import { parseReferencesRederive, referencesPostCommitProcessors } from './referencesProcessor.ts'
import { exactBlockRefPrefill } from './contentPrefill.ts'
import {
  RENAME_BACKLINKS_PRECEDENCE,
  renameSameTxProcessors,
} from './renameProcessor.ts'
import { referencesSameTxProcessors } from './mergeRetargetProcessor.ts'
import { referencesLocalSchema } from './localSchema.ts'
import { referencesInvalidationRule } from './invalidation.ts'

export const referencesDataExtension: AppExtension = [
  localSchemaFacet.of(referencesLocalSchema, {source: 'references'}),
  // Rides the same toggle as the parse it predicts, which is the point of
  // contributing it rather than letting core derive it: with References off
  // nothing extracts references, and there is also nothing to prefill FOR.
  contentReferencePrefillsFacet.of(exactBlockRefPrefill, {source: 'references'}),
  invalidationRulesFacet.of(referencesInvalidationRule, {source: 'references'}),
  referencesRederiveFacet.of(parseReferencesRederive, {source: 'references'}),
  referencesSameTxProcessors.map(processor =>
    sameTxProcessorsFacet.of(processor, {source: 'references'}),
  ),
  // The rename rewriter carries an explicit PRECEDENCE rather than riding
  // registration order: it must run after the alias plugin's `alias.sync`,
  // and `alias.sync` is registered from a different extension whose
  // position relative to this one is not ours to control. Ordering by
  // position would mean lifting this one contribution out of the
  // references plugin and placing it by hand in every composition root —
  // which also lifts it out of the plugin's `systemToggle` boundary, so
  // disabling References would leave the rewriter running with
  // `parseReferences` gone. See the ORDERING note in
  // `renameProcessor.ts`.
  renameSameTxProcessors.map(processor =>
    sameTxProcessorsFacet.of(processor, {
      source: 'references',
      precedence: RENAME_BACKLINKS_PRECEDENCE,
    }),
  ),
  referencesPostCommitProcessors.map(processor =>
    postCommitProcessorsFacet.of(processor, {source: 'references'}),
  ),
]

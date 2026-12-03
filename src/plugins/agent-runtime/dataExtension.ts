import { definitionSeedsFacet, sameTxProcessorsFacet } from '@/data/facets.js'
import type { AppExtension } from '@/facets/facet.js'
import { FOREIGN_USER_PAGE_GUARD_PRECEDENCE, foreignUserPageGuard } from './foreignUserPageGuard.ts'
import { agentSubtreeKeyProp } from './schema.ts'

/** Data-layer ownership for agent-runtime: the `agent:subtreeKey` reconcile
 *  tag's property-definition seed and the guard on agent transactions. Kept
 *  UI-free so it can join the static-data graph without dragging the
 *  runtime/bridge module tree. */
export const agentRuntimeDataExtension: AppExtension = [
  definitionSeedsFacet.of(agentSubtreeKeyProp, {source: 'agent-runtime'}),
  sameTxProcessorsFacet.of(foreignUserPageGuard, {
    source: 'agent-runtime',
    precedence: FOREIGN_USER_PAGE_GUARD_PRECEDENCE,
  }),
]

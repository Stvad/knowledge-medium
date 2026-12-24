import { blockChildrenFooterFacet, type BlockChildrenFooterContribution } from '@/extensions/blockInteraction.js'
import type { AppExtension } from '@/facets/facet.js'
import { systemToggle } from '@/facets/togglable.js'
import { overdueViewDataExtension } from './dataExtension.ts'
import { OverdueView } from './OverdueView.tsx'
import { OVERDUE_VIEW_TYPE } from './schema.ts'

const overdueViewFooterContribution: BlockChildrenFooterContribution = ctx =>
  ctx.isTopLevel && ctx.types.includes(OVERDUE_VIEW_TYPE) ? OverdueView : null

/** Open a block typed `overdue-view` to see everything overdue across past
 *  daily notes in one live list. */
export const overdueViewPlugin: AppExtension = systemToggle({
  id: 'system:overdue-view',
  name: 'Overdue view',
  description: 'A page listing everything overdue across past daily notes, grouped like daily-note backlinks.',
}).of([
  overdueViewDataExtension,
  blockChildrenFooterFacet.of(overdueViewFooterContribution, {source: 'overdue-view'}),
])

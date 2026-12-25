import { kernelDataExtension } from '@/data/kernelDataExtension.js'
import type { AppExtension } from '@/facets/facet.js'
import { agentDispatchCompanionDataExtension } from '@/plugins/agent-dispatch-companion/dataExtension.js'
import { agentRuntimeDataExtension } from '@/plugins/agent-runtime/dataExtension.js'
import { attachmentsDataExtension } from '@/plugins/attachments/dataExtension.js'
import { aliasDataExtension } from '@/plugins/alias/dataExtension.js'
import { backlinksDataExtension } from '@/plugins/backlinks/dataExtension.js'
import { characterCounterDataExtension } from '@/plugins/character-counter/dataExtension.js'
import { contributorsDataExtension } from '@/plugins/contributors/dataExtension.js'
import { annotationsDataExtension } from '@/plugins/annotations/dataExtension.js'
import { dailyNotesDataExtension } from '@/plugins/daily-notes/dataExtension.js'
import { findReplaceDataExtension } from '@/plugins/find-replace/dataExtension.js'
import { geoDataExtension } from '@/plugins/geo/dataExtension.js'
import { groupedBacklinksDataExtension } from '@/plugins/grouped-backlinks/dataExtension.js'
import { htmlDocumentDataExtension } from '@/plugins/html-document/dataExtension.js'
import { referencesDataExtension } from '@/plugins/references/dataExtension.js'
import { onboardingDataExtension } from '@/plugins/onboarding/dataExtension.js'
import { overdueViewDataExtension } from '@/plugins/overdue-view/dataExtension.js'
import { tablesDataExtension } from '@/plugins/tables/dataExtension.js'
import { srsReschedulingDataExtension } from '@/plugins/srs-rescheduling/dataExtension.js'
import { todoDataExtension } from '@/plugins/todo/dataExtension.js'

/** Static data facets that must be available before the React app runtime
 *  resolves. Keep this list UI-free so repo bootstrap can install plugin
 *  data ownership without importing component trees.
 *
 *  This is the registry the onboarding tutorial seeds against at bootstrap
 *  (before the app runtime is applied): it tags demo blocks with the todo /
 *  char-counter / srs / place / map types, so those plugins' data extensions
 *  must be here. */
export const staticDataExtensions: AppExtension[] = [
  kernelDataExtension,
  dailyNotesDataExtension,
  findReplaceDataExtension,
  referencesDataExtension,
  aliasDataExtension,
  backlinksDataExtension,
  groupedBacklinksDataExtension,
  srsReschedulingDataExtension,
  todoDataExtension,
  characterCounterDataExtension,
  htmlDocumentDataExtension,
  geoDataExtension,
  agentDispatchCompanionDataExtension,
  agentRuntimeDataExtension,
  attachmentsDataExtension,
  contributorsDataExtension,
  annotationsDataExtension,
  tablesDataExtension,
  onboardingDataExtension,
  overdueViewDataExtension,
]

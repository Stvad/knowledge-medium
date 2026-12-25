import type { Repo } from '@/data/repo'
import { kernelDataExtension } from '@/data/kernelDataExtension.js'
import { defaultRenderersExtension } from '@/extensions/defaultRenderers.js'
import { toastAppMountExtension } from '@/extensions/toastAppMount.js'
import { armedCutAppMountExtension } from '@/extensions/armedCutAppMount.js'
import { pendingEditorJournalReplayExtension } from '@/extensions/pendingEditorJournalReplay.js'
import { blockDeletionGuardsFacet } from '@/extensions/core.js'
import { kernelPageDeletionGuard } from '@/extensions/kernelPageDeletionGuard.js'
import { appUpdatePromptExtension } from '@/plugins/app-update-prompt'
import { extensionPromptsExtension } from '@/plugins/extension-prompts'
import { defaultEditorInteractionExtension } from '@/editor/defaultInteractions.js'
import {
  defaultActionContextsExtension,
  defaultActionsExtension,
} from '@/shortcuts/defaultShortcuts.js'
import { kernelPropertyUiExtension } from '@/components/propertyEditors/typesPropertyUi.js'
import { kernelValuePresetsExtension } from '@/components/propertyEditors/kernelValuePresets.js'
import { accountHeaderPlugin } from '@/plugins/account-header'
import { commandPalettePlugin } from '@/plugins/command-palette'
import { shortcutHelpPlugin } from '@/plugins/shortcut-help'
import { dailyNotesPlugin } from '@/plugins/daily-notes'
import { findReplacePlugin } from '@/plugins/find-replace'
import { quickFindPlugin } from '@/plugins/quick-find'
import { recentsPlugin } from '@/plugins/recents'
import { defaultThemesPlugin } from '@/plugins/default-themes'
import { themeTogglePlugin } from '@/plugins/theme-toggle'
import { workspaceHeaderPlugin } from '@/plugins/workspace-header'
import { plainOutlinerPlugin } from '@/plugins/plain-outliner'
import { breadcrumbsPlugin } from '@/plugins/breadcrumbs'
import { leftSidebarPlugin } from '@/plugins/left-sidebar'
import { mobileBottomNavPlugin } from '@/plugins/mobile-bottom-nav'
import { mobileKeyboardToolbarPlugin } from '@/plugins/mobile-keyboard-toolbar'
import { swipeQuickActionsPlugin } from '@/plugins/swipe-quick-actions'
import { spatialNavigationPlugin } from '@/plugins/spatial-navigation'
import { cursorFollowsScrollPlugin } from '@/plugins/cursor-follows-scroll'
import { vimNormalModePlugin } from '@/plugins/vim-normal-mode'
import { onboardingPlugin } from '@/plugins/onboarding'
import { videoPlayerPlugin } from '@/plugins/video-player'
import { attachmentsPlugin } from '@/plugins/attachments'
import { richPastePlugin } from '@/plugins/rich-paste'
import { aliasPlugin } from '@/plugins/alias'
import { mergeBlocksPlugin } from '@/plugins/merge-blocks'
import { moveBlocksPlugin } from '@/plugins/move-blocks'
import { blockDragPlugin } from '@/plugins/block-drag'
import { touchSelectionPlugin } from '@/plugins/touch-selection'
import { referencesPlugin } from '@/plugins/references'
import { geoPlugin } from '@/plugins/geo'
import { backlinksPlugin } from '@/plugins/backlinks'
import { groupedBacklinksPlugin } from '@/plugins/grouped-backlinks'
import { backlinksViewPlugin } from '@/plugins/backlinks-view'
import { overdueViewPlugin } from '@/plugins/overdue-view'
import { updateIndicatorPlugin } from '@/plugins/update-indicator'
import { blockInfoPlugin } from '@/plugins/block-info'
import { agentRuntimePlugin } from '@/plugins/agent-runtime'
import { agentDispatchCompanionPlugin } from '@/plugins/agent-dispatch-companion'
import { contributorsPlugin } from '@/plugins/contributors'
import { annotationsPlugin } from '@/plugins/annotations'
import { appIntentsPlugin } from '@/plugins/app-intents'
import { roamImportPlugin } from '@/plugins/roam-import'
import { blockTaggingPlugin } from '@/plugins/block-tagging'
import { srsReschedulingPlugin } from '@/plugins/srs-rescheduling'
import { recurringEventsPlugin } from '@/plugins/recurring-events'
import { srsReviewPlugin } from '@/plugins/srs-review'
import { todoPlugin } from '@/plugins/todo'
import { systemStatusPlugin } from '@/plugins/system-status'
import { storagePersistencePlugin } from '@/plugins/storage-persistence'
import { searchHealthExtension } from '@/plugins/search-health'
import { dataIntegrityPlugin } from '@/plugins/data-integrity'
import { dbMaintenancePlugin } from '@/plugins/db-maintenance'
import { dbMirrorPlugin } from '@/plugins/db-mirror'
import { propertiesMigrationPlugin } from '@/plugins/properties-migration'
import { propertyRowsPlugin } from '@/plugins/property-rows'
import { tablesPlugin } from '@/plugins/tables'
import { startupMetricsPlugin } from '@/plugins/startup-metrics'
import { syncMetricsPlugin } from '@/plugins/sync-metrics'
import { interactionMetricsPlugin } from '@/plugins/interaction-metrics'
import { observeWorkspaceEffectContribution } from '@/plugins/interaction-metrics/sessionContext'
import { perfMonitorPlugin } from '@/plugins/perf-monitor'
import { extensionsSettingsPlugin } from '@/plugins/extensions-settings'
import { keybindingsSettingsPlugin } from '@/plugins/keybindings-settings'
import { extractTypePlugin } from '@/plugins/extract-type'
import { birthdayPlugin } from '@/plugins/birthday'
import { characterCounterPlugin } from '@/plugins/character-counter'
import { htmlDocumentPlugin } from '@/plugins/html-document'
import { supertagsPlugin } from '@/plugins/supertags'
import type { AppExtension } from '@/facets/facet.js'

export const staticAppExtensions = ({repo}: {repo: Repo}): AppExtension[] => [
  // kernelDataExtension contributes KERNEL_MUTATORS and core data
  // registries. repo.setFacetRuntime REPLACES those registries, so the
  // kernel contribution must be present in every static runtime.
  // Extensions meta-plugin owns the overrides map + cache sync.
  extensionsSettingsPlugin,
  // Keybindings meta-plugin owns the user shortcut-override map + cache.
  // Registered after extensions-settings so its prefs sub-block sits
  // below "Extensions" in the Preferences tree; functionally
  // independent (no shared facet contributions).
  keybindingsSettingsPlugin,
  kernelDataExtension,
  blockDeletionGuardsFacet.of(kernelPageDeletionGuard, {source: 'kernel'}),
  kernelPropertyUiExtension,
  kernelValuePresetsExtension,
  defaultRenderersExtension,
  toastAppMountExtension,
  pendingEditorJournalReplayExtension,
  // The pending cut's page surface: dims its blocks, and a native copy or cut
  // disarms it (`@/paste/armedCut.js`). Not cosmetic: without it a copied
  // editor selection identical to the cut's text would move the cut.
  armedCutAppMountExtension,
  appUpdatePromptExtension,
  // Surfaces extension trust prompts (needs-approval / update-available)
  // globally — a per-extension toast + a status-chip indicator — instead of
  // only inside the Extensions settings page.
  extensionPromptsExtension,
  // The dialog mount (DialogHost reading the openDialog queue) is no
  // longer a top-level toggle — it's pulled in by every dialog-using
  // plugin (block-tagging, daily-notes) inside its own AppExtension
  // array. Dedup by FacetContribution reference means a single
  // appMountsFacet contribution is registered no matter how many
  // plugins reference it; if every dialog-using plugin is disabled
  // the mount drops out automatically. This avoids a "shared infra"
  // toggle the user has no real reason to flip independently.
  breadcrumbsPlugin,
  defaultEditorInteractionExtension,
  defaultActionContextsExtension,
  defaultActionsExtension({repo}),
  // dailyNotesPlugin contributes both the workspace-landing resolver
  // (used by App.tsx pre-mount) and the open_today / prev / next
  // shortcut actions. Order vs other landing-contributing plugins:
  // higher-precedence resolvers should be appended LATER so the
  // facet's "last wins" arrangement does the right thing without an
  // explicit precedence number.
  dailyNotesPlugin({repo}),
  // Onboarding seeds first-run content via its own higher-precedence
  // landing resolver, then defers the landing target to daily-notes
  // above. Depends on daily-notes (get-or-create of today's note).
  onboardingPlugin({repo}),
  leftSidebarPlugin,
  workspaceHeaderPlugin,
  commandPalettePlugin,
  shortcutHelpPlugin,
  quickFindPlugin,
  recentsPlugin({repo}),
  findReplacePlugin,
  themeTogglePlugin,
  defaultThemesPlugin,
  accountHeaderPlugin,
  plainOutlinerPlugin,
  mobileBottomNavPlugin,
  mobileKeyboardToolbarPlugin,
  swipeQuickActionsPlugin,
  spatialNavigationPlugin,
  cursorFollowsScrollPlugin,
  vimNormalModePlugin({repo}),
  videoPlayerPlugin,
  attachmentsPlugin,
  richPastePlugin,
  referencesPlugin,
  geoPlugin,
  characterCounterPlugin,
  htmlDocumentPlugin,
  supertagsPlugin,
  aliasPlugin,
  mergeBlocksPlugin,
  moveBlocksPlugin,
  blockDragPlugin,
  touchSelectionPlugin,
  // Before backlinks-view, so a view's list comes above its own references.
  overdueViewPlugin,
  // The backlinks-view coordinator reads variants registered by
  // `backlinksPlugin` and `groupedBacklinksPlugin`. Order matters only
  // for the picker UI (variants render in registration order); the
  // selection itself is driven by each block's `backlinksViewProp`
  // override, falling back to a block-derived default.
  backlinksPlugin,
  groupedBacklinksPlugin,
  backlinksViewPlugin,
  todoPlugin,
  blockTaggingPlugin,
  extractTypePlugin,
  srsReschedulingPlugin,
  srsReviewPlugin({repo}),
  recurringEventsPlugin,
  systemStatusPlugin,
  storagePersistencePlugin,
  searchHealthExtension,
  dataIntegrityPlugin({repo}),
  dbMaintenancePlugin({repo}),
  dbMirrorPlugin,
  propertiesMigrationPlugin({repo}),
  propertyRowsPlugin,
  tablesPlugin,
  startupMetricsPlugin,
  syncMetricsPlugin,
  interactionMetricsPlugin,
  perfMonitorPlugin({repo}),
  // Deliberately OUTSIDE both metrics toggles: the rule that page-global
  // counters belong to one workspace can only hold if every workspace
  // activation is seen, and a plugin that was disabled for part of the session
  // saw none of them.
  observeWorkspaceEffectContribution,
  updateIndicatorPlugin,
  blockInfoPlugin,
  agentRuntimePlugin,
  agentDispatchCompanionPlugin,
  contributorsPlugin,
  annotationsPlugin,
  roamImportPlugin({repo}),
  birthdayPlugin,
  // appIntentsPlugin's bootstrap effect resolves the layout-session
  // block via getUIStateBlock + getLayoutSessionBlock and then
  // dispatches any PWA-shortcut / share-target / note-taker intent
  // captured in the URL. Registered last so it runs after every
  // other plugin's data-layer setup is in place — the dispatch may
  // call appendTodayDailyBlockInStack, which depends on the
  // daily-notes data extension being live.
  appIntentsPlugin,
]

/**
 * Onboarding plugin — seeds the starter Tutorial into a brand-new
 * workspace. Formerly kernel code (`src/initData.ts` + `src/tutorial/`)
 * called directly from `workspaceBootstrap`; now a normal, toggleable
 * plugin that contributes a `workspaceLandingFacet` resolver (see
 * `landing.ts`). Being a plugin lets it depend on other plugins
 * (daily-notes) and keeps first-run content out of the kernel.
 */
import { systemToggle } from '@/facets/togglable.js'
import { actionsFacet, workspaceLandingFacet } from '@/extensions/core.js'
import {
  blockBelowContentFacet,
  blockChildrenFooterFacet,
  blockGutterItemsFacet,
  blockHeaderFacet,
} from '@/extensions/blockInteraction.js'
import type { AppExtension } from '@/facets/facet.js'
import type { Repo } from '@/data/repo'
import { onboardingLanding } from './landing.ts'
import { insertTutorialAction } from './action.ts'
import { tutorialBannerHeader } from './TutorialBanner.tsx'
import { onboardingDataExtension } from './dataExtension.ts'
import { lessonCountContribution, lessonFooterContribution, stepExtrasContribution } from './LessonProgress.tsx'

// The seeded pages tag demo blocks with the todo / char-counter /
// word-counter / srs / place / map / html-document types, and start their demo
// comment threads through the annotations plugin. The seed runs at bootstrap
// (before the app runtime is applied), so it reads those types from
// `repo.snapshotTypeRegistries()` — which is populated from
// `staticDataExtensions`, where those plugins' data extensions are registered.
// That's the dependency; it isn't re-declared here.
//
// A `{repo}` factory (not a bare extension) because the "Open tutorial"
// action needs the live Repo to seed into the active workspace — the same
// shape roam-import uses.
export const onboardingPlugin = ({ repo }: { repo: Repo }): AppExtension =>
  systemToggle({
    id: 'system:onboarding',
    name: 'Onboarding',
    description:
      'Seeds the interactive tutorial, the handbook and a link to the tutorial into a brand-new workspace, and adds an "Open tutorial" command for any workspace.',
  }).of([
    onboardingDataExtension,
    // Higher precedence than daily-notes (default) so it seeds before the
    // daily-notes resolver lands; returns null to defer the landing target.
    workspaceLandingFacet.of(onboardingLanding, { source: 'onboarding', precedence: 10 }),
    actionsFacet.of(insertTutorialAction({ repo }), { source: 'onboarding' }),
    // Prominent entry point, scoped to the daily note the app lands on —
    // the seeded tutorial link scrolls away with the day's writing,
    // and the palette action is undiscoverable for the user who needs it
    // most. Self-gates so every other block pays no header cost; the banner
    // itself renders nothing once dismissed.
    blockHeaderFacet.of(tutorialBannerHeader, { source: 'onboarding' }),
    blockBelowContentFacet.of(stepExtrasContribution, { source: 'onboarding' }),
    blockGutterItemsFacet.of(lessonCountContribution, { source: 'onboarding' }),
    blockChildrenFooterFacet.of(lessonFooterContribution, { source: 'onboarding' }),
  ])

export { seedTutorial } from './seed.ts'
export { TUTORIAL_TITLE, HANDBOOK_TITLE, EXAMPLE_EXTENSIONS_TITLE } from './outline.ts'

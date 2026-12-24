/** The `cpu` cases that need the app's own runtime: run as a process of its
 *  own by `../cpu.ts`, compiled as the app ships. Prints its results as JSON on
 *  the last line. */

import type {Facet} from '@/facets/facet.js'
import type {ActionConfig} from '@/shortcuts/types.js'
import type {CaseResult} from '../../core/report.js'
import {measure} from '../../core/measure.js'
import {installDom} from '../fanout/dom.js'
import type {AppCase, AppRequest} from './appCases.js'
import {CallProbe} from './callProbe.js'

// App modules read `window` when they load, so they are imported after it. The
// row budget is per panel, and `open-page` shows several pages in one.
await installDom({rowsPerPanel: 1000})
const {default: Markdown} = await import('react-markdown')
const {unified} = await import('unified')
const {actionsFacet, actionTransformsFacet, blockRenderersFacet} = await import('@/extensions/core.js')
const {blockLayoutFacet} = await import('@/extensions/blockInteraction.js')
const {staticAppExtensions} = await import('@/extensions/staticAppExtensions.js')
const {FacetRuntime, resolveFacetRuntimeSync} = await import('@/facets/facet.js')
const {focusBlock} = await import('@/data/properties.js')
const {markdownExtensionsFacet} = await import('@/markdown/extensions.js')
const {getEffectiveActions} = await import('@/shortcuts/effectiveActions.js')
const {keybindingOverridesFacet} = await import('@/shortcuts/keybindingOverrides.js')
const {createSequenceMatcher} = await import('@/shortcuts/sequenceMatcher.js')
const {openGraph, openRepo, releaseRepo, settleRepo} = await import('../../fixture/graph.js')
const {mountApp} = await import('../fanout/mountApp.js')

const {blocks, reps, cases} = JSON.parse(process.argv.at(-1)!) as AppRequest
const results: CaseResult[] = []
const calls = new CallProbe()

/** The work each facet's readers do is in their callers, so a read counts one
 *  caller running. */
const FACET_CALLERS = new Map<string, string>([
  [blockRenderersFacet.id, 'rendererPicks'],
  [blockLayoutFacet.id, 'rowRenders'],
  [actionTransformsFacet.id, 'actionLists'],
])

const countCallers = (): void => {
  const {read} = FacetRuntime.prototype
  FacetRuntime.prototype.read = function <Input, Output>(
    this: InstanceType<typeof FacetRuntime>, facet: Facet<Input, Output>, workspaceId?: string | null,
  ): Output {
    const caller = FACET_CALLERS.get(facet.id)
    if (caller) calls.add(caller)
    return read.call(this, facet as Facet<unknown, unknown>, workspaceId) as Output
  }
  const processor = Object.getPrototypeOf(unified) as {parse: (...args: unknown[]) => unknown}
  const {parse} = processor
  processor.parse = function (...args) {
    calls.add('markdownParses')
    return parse.apply(this, args)
  }
}

const graph = await openGraph(blocks)
const repo = openRepo(graph.db, graph.manifest.workspaceId)
await repo.whenPropertyDefinitionsReady(graph.manifest.workspaceId)
countCallers()

/** Times `n` calls a repetition and reports one. */
const timed = async (name: AppCase, what: string, n: number, run: () => number, count: string): Promise<void> => {
  if (!cases.includes(name)) return
  const size = new CallProbe()
  const result = await measure({
    id: `cpu/${name}`, what, reps, probes: [size],
    run: () => { size.add(count, run()) },
  })
  results.push({...result, gauges: {usPerCall: result.ms.median * 1000 / n}})
}

const computation = async (): Promise<void> => {
  const runtime = resolveFacetRuntimeSync(staticAppExtensions({repo}))
  const rows = await repo.query.subtree({id: graph.manifest.longPage, propertyChildren: 'none'}).load()
  const shown = rows.slice(0, 200)
  const configOf = runtime.read(markdownExtensionsFacet)
  await timed('markdown', 'Turn the text of 200 rows into React elements', shown.length, () => shown.filter(row => {
    const config = configOf({block: repo.block(row.id), blockContext: {}, input: {}, data: row})
    return Markdown({...config, children: row.content}) !== null
  }).length, 'rows')

  const actions = runtime.read(actionsFacet)
  // `runtime` holds the shortcut remappings that are off until a user turns them on.
  const plain = new FacetRuntime({}, [
    ...actions.map(action => actionsFacet.of(action)),
    ...runtime.read(actionTransformsFacet).map(transform => actionTransformsFacet.of(transform)),
  ])
  const listed = (target: typeof plain) => () => {
    let length = 0
    for (let i = 0; i < 20; i++) length = getEffectiveActions(target).length
    return length
  }
  await timed('actions', 'List the actions in effect, 20 times', 20, listed(plain), 'actions')
  plain.setRuntimeContributions(keybindingOverridesFacet, 'bench', [{
    actionId: actions[0].id, binding: {keys: 'Control+Shift+Alt+F12'}, source: 'bench',
  }])
  await timed('actions-overridden', 'The same with one shortcut remapped', 20, listed(plain), 'actions')

  const matchers = getEffectiveActions(plain)
    .filter((action): action is ActionConfig & {defaultBinding: NonNullable<ActionConfig['defaultBinding']>} =>
      action.defaultBinding !== undefined && action.defaultBinding.phase !== 'hold')
    .map(action => createSequenceMatcher(action.defaultBinding.keys))
  const press = new KeyboardEvent('keydown', {key: 'F9', code: 'F9'})
  await timed('key-matchers', 'Offer one key press to every shortcut there is, active or not', 1, () => {
    for (const matcher of matchers) matcher.next(press)
    return matchers.length
  }, 'shortcuts')
}

const gestures = async (): Promise<void> => {
  const {workspaceId, page} = graph.manifest
  const pages = await graph.db.getAll<{id: string}>(
    `SELECT id FROM blocks WHERE parent_id IS NULL AND content LIKE 'Topic-%' AND id <> ? ORDER BY id LIMIT 100`, [page])
  const app = await mountApp(repo, workspaceId, [page])
  const settle = async () => {
    for (let quiet = 0, seen = -1; quiet < 3;) {
      await settleRepo(repo)
      quiet = app.commits() === seen ? quiet + 1 : 0
      seen = app.commits()
    }
  }
  const rowIds = () => [...document.querySelectorAll<HTMLElement>('[data-block-id]')].map(row => row.dataset.blockId!)
  const gesture = async (name: AppCase, what: string, run: (rep: number) => unknown, most = reps): Promise<void> => {
    if (!cases.includes(name)) return
    results.push(await measure({
      id: `cpu/${name}`, what, reps: Math.min(reps, most), warmup: 1, probes: [calls],
      prepare: rep => rep, run, settle,
    }))
  }
  await settle()
  const [, first, second] = rowIds()
  if (!second) throw new Error('The page shows no rows')

  await gesture('app/move-focus', 'Move focus between two rows of an open page', async rep => {
    const target = rep % 2 ? first : second
    await focusBlock(app.panels[0], target)
  }, 5)
  await gesture('app/edit-row', 'Change the text of a row on screen', async rep => {
    await repo.block(first).setContent(`Edited *${rep}*`)
    if (repo.block(first).peek()?.content !== `Edited *${rep}*`) throw new Error('The edit did not land')
  }, 5)
  await gesture('app/press-unbound-key', 'Press a key no shortcut uses', () => {
    window.dispatchEvent(new KeyboardEvent('keydown', {key: 'F9', code: 'F9', bubbles: true}))
  }, 5)
  await gesture('app/open-page', 'Go to another page in the same panel', async rep => {
    window.location.hash = `#${workspaceId}/${pages[rep].id}`
    window.dispatchEvent(new HashChangeEvent('hashchange'))
    await settle()
    if (!rowIds().includes(pages[rep].id)) throw new Error('The page did not open')
  }, 5)
  app.unmount()
}

await computation()
if (cases.some(name => name.startsWith('app/'))) await gestures()
await releaseRepo(repo)
await graph.cleanup()
process.stdout.write(`\n${JSON.stringify(results)}\n`, () => process.exit(0))

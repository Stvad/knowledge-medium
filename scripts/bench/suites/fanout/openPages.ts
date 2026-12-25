/** What every suite that measures the mounted app counts of it. */

import {unified} from 'unified'
import type {Repo} from '@/data/repo.js'
import {FacetRuntime, type Facet} from '@/facets/facet.js'
import {CallProbe, type Probe} from '../../core/measure.js'
import type {MountedApp} from './mountApp.js'

/** Throws when a page did not render: an app module was loaded before the DOM
 *  was installed, by an earlier suite for one. */
export const ensureDrawn = (pages: readonly string[], suite: string): void => {
  const drawn = new Set([...document.querySelectorAll('[data-block-id]')].map(row => row.getAttribute('data-block-id')))
  if (!pages.every(id => drawn.has(id))) throw new Error(`A page is not on screen: run ${suite} by itself`)
}

/** React commits, and the query handles the open pages hold. */
export const appProbe = (repo: Repo, app: MountedApp): Probe => {
  let commits = 0
  return {
    start: () => { commits = app.commits() },
    stop: () => {
      const {handleCount, totalDeps, maxDeps} = repo.metrics().handleStoreInventory
      return {commits: app.commits() - commits, 'open.handles': handleCount, 'open.deps': totalDeps, 'open.maxDeps': maxDeps}
    },
  }
}

/** Counts calls the app makes for each render, until `stop`. */
export const countRenderWork = async (): Promise<{calls: CallProbe; stop: () => void}> => {
  const {actionTransformsFacet, blockRenderersFacet} = await import('@/extensions/core.js')
  const calls = new CallProbe()
  // The work is in the facet's readers, one read each.
  const readers = new Map<string, string>([[blockRenderersFacet.id, 'rendererPicks'], [actionTransformsFacet.id, 'actionLists']])
  const {read} = FacetRuntime.prototype
  FacetRuntime.prototype.read = function <Input, Output>(this: FacetRuntime, facet: Facet<Input, Output>, workspaceId?: string | null): Output {
    const reader = readers.get(facet.id)
    if (reader) calls.add(reader)
    return read.call(this, facet as Facet<unknown, unknown>, workspaceId) as Output
  }
  const processor = Object.getPrototypeOf(unified) as {parse: (...args: unknown[]) => unknown}
  const {parse} = processor
  processor.parse = function (...args) {
    calls.add('markdownParses')
    return parse.apply(this, args)
  }
  return {calls, stop: () => { [FacetRuntime.prototype.read, processor.parse] = [read, parse] }}
}

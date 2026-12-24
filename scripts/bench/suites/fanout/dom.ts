import {builtinEnvironments} from 'vitest/runtime'
import {BENCH_USER} from '../../fixture/graph.js'

/** Lets `perPanel` lazy rows of each panel mount, first come first served, and
 *  leaves the rest placeholders. Nothing is laid out here, so nothing can say
 *  what is really in view. */
const viewportOf = (perPanel: number) => {
  const shown = new WeakMap<Element, Element[]>()
  return class {
    constructor(private readonly report: (entries: {isIntersecting: boolean; target: Element}[]) => void) {}
    observe(target: Element): void {
      const panel = target.closest('[data-panel-id]') ?? document.body
      const rows = (shown.get(panel) ?? []).filter(row => row.isConnected)
      if (rows.length < perPanel) rows.push(target)
      shown.set(panel, rows)
      if (!rows.includes(target)) return
      queueMicrotask(() => this.report([{isIntersecting: true, target}]))
    }
    unobserve(): void {}
    disconnect(): void {}
    takeRecords(): [] { return [] }
  }
}

/** Installs a happy-dom window on the global, signed in locally as the bench
 *  user and offline. Returns its removal. */
export const installDom = async ({rowsPerPanel}: {rowsPerPanel: number}): Promise<() => Promise<void>> => {
  const {fetch} = globalThis
  const environment = await builtinEnvironments['happy-dom'].setup(globalThis, {
    happyDOM: {url: 'http://localhost/', width: 1600, height: 1200},
  })
  Object.assign(globalThis, {
    IntersectionObserver: viewportOf(rowsPerPanel),
    fetch: () => Promise.reject(new Error('The bench app is offline')),
  })
  localStorage.setItem('ftm.localOnly', 'true')
  localStorage.setItem('ftm.user', JSON.stringify(BENCH_USER))
  return async () => {
    await environment.teardown(globalThis)
    globalThis.fetch = fetch
  }
}

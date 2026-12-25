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

/** The app's idle jobs, telemetry and checks among them, first run a minute
 *  after it mounts: in whichever case is open by then. */
const NEVER_MS = 10_000

/** Installs a happy-dom window on the global, signed in locally as the bench
 *  user and offline, on which a timer of {@link NEVER_MS} or more never fires.
 *  Returns its removal. */
export const installDom = async ({rowsPerPanel}: {rowsPerPanel: number}): Promise<() => Promise<void>> => {
  const {fetch, setTimeout} = globalThis
  const environment = await builtinEnvironments['happy-dom'].setup(globalThis, {
    happyDOM: {url: 'http://localhost/', width: 1600, height: 1200},
  })
  Object.assign(globalThis, {
    IntersectionObserver: viewportOf(rowsPerPanel),
    fetch: () => Promise.reject(new Error('The bench app is offline')),
    setTimeout: (run: () => void, ms = 0, ...args: []) => setTimeout(ms < NEVER_MS ? run : () => {}, ms, ...args),
  })
  localStorage.setItem('ftm.localOnly', 'true')
  localStorage.setItem('ftm.user', JSON.stringify(BENCH_USER))
  return async () => {
    await environment.teardown(globalThis)
    Object.assign(globalThis, {fetch, setTimeout})
  }
}

/** Which block rows React rendered again, and what in them, beside the page
 *  counters' totals. */

import type {Probe} from '../../core/measure.js'
import type {BenchSession} from '../../browser/session.js'

interface RowRender {
  blockId: string
  /** Renders by component, of components that were there before the gesture. */
  again: Record<string, number>
  /** Renders of components the gesture mounted. */
  mounted: number
}

interface RowCounters {
  reset(): void
  rows(): RowRender[]
  /** Milliseconds from each key press to the next frame having painted. */
  keys(): number[]
  /** Calls to `document.addEventListener`. */
  listens(): number
}

declare global {
  interface Window {
    __rows: RowCounters
  }
}

/** Sent to the page as source, so it can name nothing outside itself. */
const installRowCounters = (): void => {
  if (window.__rows) return
  interface Fiber {
    tag: number
    flags: number
    type: unknown
    memoizedProps: {block?: {id?: unknown}; blockId?: unknown} | null
    child: Fiber | null
    sibling: Fiber | null
    return: Fiber | null
    alternate: Fiber | null
  }
  const COMPONENT_TAGS = new Set([0, 1, 11, 14, 15])
  const PERFORMED_WORK = 1
  let rows = new Map<string, RowRender>()
  let keys: number[] = []

  const nameOf = (type: unknown): string => {
    const component = type as {displayName?: string; name?: string; type?: unknown; render?: {name?: string}} | null
    return component?.displayName || component?.name || (component?.type ? nameOf(component.type) : component?.render?.name) || '(anonymous)'
  }
  /** The nearest block a component was rendered for. */
  const blockOf = (from: Fiber): string => {
    for (let fiber: Fiber | null = from; fiber; fiber = fiber.return) {
      const props = fiber.memoizedProps
      if (typeof props?.blockId === 'string') return props.blockId
      if (typeof props?.block?.id === 'string') return props.block.id
    }
    return ''
  }
  const visit = (root: Fiber) => {
    const pending: {fiber: Fiber; mounted: boolean}[] = [{fiber: root, mounted: !root.alternate}]
    for (let next = pending.pop(); next; next = pending.pop()) {
      const {fiber, mounted} = next
      if (COMPONENT_TAGS.has(fiber.tag) && fiber.flags & PERFORMED_WORK) {
        const blockId = blockOf(fiber)
        const row = rows.get(blockId) ?? {blockId, again: {}, mounted: 0}
        rows.set(blockId, row)
        const name = nameOf(fiber.type)
        if (mounted) row.mounted++
        else row.again[name] = (row.again[name] ?? 0) + 1
      }
      // The same child list means React skipped everything below this fiber.
      if (!mounted && fiber.child === fiber.alternate?.child) continue
      for (let child = fiber.child; child; child = child.sibling) pending.push({fiber: child, mounted: !child.alternate})
    }
  }
  const hook = (window as unknown as {
    __REACT_DEVTOOLS_GLOBAL_HOOK__: {onCommitFiberRoot: (renderer: number, root: {current: Fiber}) => void}
  }).__REACT_DEVTOOLS_GLOBAL_HOOK__
  const count = hook.onCommitFiberRoot
  hook.onCommitFiberRoot = (renderer, root) => {
    count(renderer, root)
    visit(root.current)
  }

  addEventListener('keydown', ({timeStamp}) => {
    const into = keys
    requestAnimationFrame(() => {
      const {port1, port2} = new MessageChannel()
      port1.onmessage = () => { into.push(performance.now() - timeStamp) }
      port2.postMessage(null)
    })
  }, {capture: true, passive: true})

  // Adding a listener scans the target's list, so many calls against a document
  // with many listeners is quadratic.
  let listens = 0
  const listen = document.addEventListener.bind(document)
  document.addEventListener = (...args: Parameters<typeof listen>) => {
    listens++
    listen(...args)
  }

  window.__rows = {
    reset() { [rows, keys, listens] = [new Map(), [], 0] },
    listens: () => listens,
    rows: () => [...rows.values()],
    keys: () => keys,
  }
}

const sum = (values: Iterable<number>): number => [...values].reduce((total, value) => total + value, 0)

export class RowRenderProbe implements Probe {
  private last: RowRender[] = []
  private keys: number[] = []

  private constructor(private readonly session: BenchSession) {}

  /** For the page as it is now: a reload drops the counters. */
  static async install(session: BenchSession): Promise<RowRenderProbe> {
    await session.page.evaluate(installRowCounters)
    return new RowRenderProbe(session)
  }

  /** Blocks the gesture is about, whose own renders are not `otherRows`. */
  subjects: readonly string[] = []

  async start(): Promise<void> {
    await this.session.page.evaluate(() => window.__rows.reset())
  }

  async stop(): Promise<Record<string, number>> {
    const {rows, keys, documentListens, rowsMounted} = await this.session.page.evaluate(() => ({
      rows: window.__rows.rows(),
      keys: window.__rows.keys(),
      documentListens: window.__rows.listens(),
      rowsMounted: document.querySelectorAll('[data-panel-active="true"] [data-block-shell][data-block-id]').length,
    }))
    this.last = rows
    this.keys = keys.sort((a, b) => a - b)
    const others = rows.filter(row => row.blockId && !this.subjects.includes(row.blockId) && Object.keys(row.again).length)
    return {
      documentListens,
      rowsMounted,
      /** Rows already on screen, of blocks the gesture is not about, with a
       *  component that rendered again. */
      otherRows: others.length,
      otherRowRenders: sum(others.flatMap(row => Object.values(row.again))),
    }
  }

  gauges(): Record<string, number> {
    if (!this.keys.length) return {}
    return {keyMs: this.keys[Math.floor(this.keys.length / 2)], keyMsMax: this.keys[this.keys.length - 1]}
  }

  /** The last repetition's rows by what rendered in them, commonest first. */
  notes(): string[] {
    const shapes = new Map<string, string[]>()
    for (const {blockId, again, mounted} of this.last) {
      const shape = [
        ...Object.entries(again).map(([name, times]) => times > 1 ? `${name}×${times}` : name),
        ...(mounted ? [`${mounted} mounted`] : []),
      ].join(' ')
      const who = !blockId ? 'no row' : this.subjects.includes(blockId) ? 'subject' : 'other'
      shapes.set(`${who}: ${shape}`, [...shapes.get(`${who}: ${shape}`) ?? [], blockId])
    }
    return [...shapes].sort((a, b) => b[1].length - a[1].length).map(([shape, ids]) => `${ids.length} row(s), ${shape}`)
  }
}

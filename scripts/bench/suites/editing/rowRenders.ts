/** Which block rows React rendered again, and what in them, beside the page
 *  counters' totals. */

import type {Probe} from '../../core/measure.js'
import type {BenchSession} from '../../browser/session.js'
import type {Fiber} from '../../browser/pageCounters.js'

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
  let rows = new Map<string, RowRender>()
  let keys: number[] = []

  /** The nearest block a component was rendered for. */
  const blockOf = (from: Fiber): string => {
    for (let fiber: Fiber | null = from; fiber; fiber = fiber.return) {
      const props = fiber.memoizedProps
      if (typeof props?.blockId === 'string') return props.blockId
      if (typeof props?.block?.id === 'string') return props.block.id
    }
    return ''
  }
  window.__bench.onRender = (fiber, name, mounted) => {
    const blockId = blockOf(fiber)
    const row = rows.get(blockId) ?? {blockId, again: {}, mounted: 0}
    rows.set(blockId, row)
    if (mounted) row.mounted++
    else row.again[name] = (row.again[name] ?? 0) + 1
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

export class RowRenderProbe implements Probe {
  private last: RowRender[] = []
  private others: RowRender[] = []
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
    const {rows, keys, documentListens} = await this.session.page.evaluate(() => ({
      rows: window.__rows.rows(), keys: window.__rows.keys(), documentListens: window.__rows.listens(),
    }))
    this.last = rows
    this.keys = keys.sort((a, b) => a - b)
    this.others = rows.filter(row => row.blockId && !this.subjects.includes(row.blockId) && Object.keys(row.again).length)
    return {
      documentListens,
      /** Rows already on screen, of blocks the gesture is not about, with a
       *  component that rendered again. */
      otherRows: this.others.length,
    }
  }

  gauges(): Record<string, number> {
    const {keys, others} = this
    return {
      otherRowRenders: others.flatMap(row => Object.values(row.again)).reduce((total, n) => total + n, 0),
      ...(keys.length ? {keyMs: keys[Math.floor(keys.length / 2)], worstKeyMs: keys[keys.length - 1]} : {}),
    }
  }

  /** The rows by what rendered in them, commonest first. */
  explain(): string[] {
    const shapes = new Map<string, number>()
    for (const {blockId, again, mounted} of this.last) {
      const shape = [
        ...Object.entries(again).map(([name, times]) => times > 1 ? `${name}×${times}` : name),
        ...(mounted ? [`${mounted} mounted`] : []),
      ].join(' ')
      const who = !blockId ? 'no row' : this.subjects.includes(blockId) ? 'subject' : 'other'
      shapes.set(`${who}: ${shape}`, (shapes.get(`${who}: ${shape}`) ?? 0) + 1)
    }
    return [...shapes].sort((a, b) => b[1] - a[1]).map(([shape, count]) => `${count} row(s), ${shape}`)
  }
}

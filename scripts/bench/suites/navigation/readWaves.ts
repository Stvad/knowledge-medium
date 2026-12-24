/** Groups the reads of one gesture into serial waves: a wave is every read that
 *  overlaps another, and the next one starts only once all of them are done.
 *  Each boundary is a point where the app waited for an answer before it knew
 *  what else to ask. */

import {groupBy} from 'lodash-es'
import type {Probe} from '../../core/measure.js'
import {normalizeSql, type StatementTally} from '../../core/sqlProbe.js'
import type {BenchSession} from '../../browser/session.js'
import {BENCH_USER} from '../../fixture/graph.js'

interface TracedRead {
  /** Asked for the connection, and gave it back. */
  from: number
  to: number
  statements: {sql: string; rows: number; ms: number}[]
}

interface TracedCommit {
  at: number
  /** Components rendered in it, most first. */
  renders: [string, number][]
}

interface Trace {
  reads: TracedRead[]
  commits: TracedCommit[]
}

declare global {
  interface Window {
    __benchTrace?: {start(): void; stop(): Trace}
  }
}

/** Runs in the page, over the counters already there. */
const installTrace = async (userId: string): Promise<void> => {
  if (window.__benchTrace) return
  const bench = window.__bench
  const {getPowerSyncDb} = await bench.module<typeof import('@/data/repoProvider.js')>('data/repoProvider')
  type Lock = (fn: (context: object) => Promise<unknown>, options?: unknown) => Promise<unknown>
  const adapter = getPowerSyncDb(userId).database as object
  let trace: Trace | null = null
  let origin = 0
  const now = () => performance.now() - origin

  // The page counters put their own lock on the adapter itself.
  const take = (Object.getOwnPropertyDescriptor(adapter, 'readLock')!.value as Lock).bind(adapter)
  const readLock: Lock = async (fn, options) => {
    const open = trace
    if (!open) return take(fn, options)
    const read: TracedRead = {from: now(), to: Infinity, statements: []}
    open.reads.push(read)
    try {
      return await take(context => fn(new Proxy(context, {
        get: (inner, key) => {
          const value = Reflect.get(inner, key, inner) as unknown
          if (typeof value !== 'function') return value
          if (!['execute', 'getAll', 'getOptional', 'get'].includes(key as string)) return value.bind(inner) as unknown
          return async (sql: string, ...rest: unknown[]) => {
            const at = performance.now()
            const result = await (value as (...args: unknown[]) => Promise<unknown>).call(inner, sql, ...rest)
            read.statements.push({sql, rows: Array.isArray(result) ? result.length : result ? 1 : 0, ms: performance.now() - at})
            return result
          }
        },
      })), options)
    } finally {
      read.to = now()
    }
  }
  Reflect.set(adapter, 'readLock', readLock)

  const hook = (window as unknown as {__REACT_DEVTOOLS_GLOBAL_HOOK__: {onCommitFiberRoot: (...args: unknown[]) => void}}).__REACT_DEVTOOLS_GLOBAL_HOOK__
  const count = hook.onCommitFiberRoot
  let seen: Record<string, number> = {}
  hook.onCommitFiberRoot = (...args) => {
    count(...args)
    if (!trace) return
    const renders = bench.renders()
    trace.commits.push({
      at: now(),
      renders: Object.entries(renders).map(([name, n]): [string, number] => [name, n - (seen[name] ?? 0)])
        .filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).slice(0, 12),
    })
    seen = renders
  }

  window.__benchTrace = {
    start() {
      origin = performance.now()
      seen = bench.renders()
      trace = {reads: [], commits: []}
    },
    stop() {
      const done = trace ?? {reads: [], commits: []}
      trace = null
      return done
    },
  }
}

interface Wave {
  from: number
  to: number
  reads: TracedRead[]
}

const groupIntoWaves = (reads: readonly TracedRead[]): Wave[] => {
  const waves: Wave[] = []
  for (const read of [...reads].sort((a, b) => a.from - b.from)) {
    const last = waves.at(-1)
    if (last && read.from < last.to) {
      last.reads.push(read)
      last.to = Math.max(last.to, read.to)
    } else {
      waves.push({from: read.from, to: read.to, reads: [read]})
    }
  }
  return waves
}

/** Counts `waves`; {@link describe} lists them for `--explain`. Install it anew
 *  after each boot. List it after the `BrowserProbe`, whose start clears the
 *  render counts it reads. */
export class ReadWaves implements Probe {
  private trace: Trace = {reads: [], commits: []}

  constructor(private readonly session: BenchSession) {}

  async start(): Promise<void> {
    await this.session.page.evaluate(installTrace, BENCH_USER.id)
    await this.session.page.evaluate(() => window.__benchTrace!.start())
  }

  async stop(): Promise<Record<string, number>> {
    this.trace = await this.session.page.evaluate(() => window.__benchTrace!.stop())
    return {waves: groupIntoWaves(this.trace.reads).length}
  }

  /** The last repetition's waves in order, each with the statements it sent and
   *  the components rendered since the one before. */
  describe(): StatementTally[] {
    let previous = -Infinity
    return groupIntoWaves(this.trace.reads).map((wave, index) => {
      const statements = wave.reads.flatMap(read => read.statements)
      const bySql = groupBy(statements, s => normalizeSql(s.sql))
      const renders = new Map<string, number>()
      const commits = this.trace.commits.filter(commit => commit.at > previous && commit.at <= wave.from)
      for (const [name, n] of commits.flatMap(commit => commit.renders)) renders.set(name, (renders.get(name) ?? 0) + n)
      previous = wave.from
      const rendered = [...renders].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([name, n]) => `${name}×${n}`).join(' ')
      return {
        sql: `wave ${index + 1}, ${wave.from.toFixed(0)}–${wave.to.toFixed(0)} ms`,
        lane: 'read',
        calls: statements.length,
        rows: statements.reduce((sum, s) => sum + s.rows, 0),
        ms: wave.to - wave.from,
        detail: [
          `after ${commits.length} commits: ${rendered || '(none)'}`,
          ...Object.entries(bySql).map(([sql, each]) => `${each.length}× rows=${each.reduce((sum, s) => sum + s.rows, 0)} ${sql.slice(0, 220)}`),
        ],
      }
    })
  }
}

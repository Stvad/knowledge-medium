/** Counts what one gesture made the page do: SQL, loader runs, React, layout. */

import {dropUnheldHandles} from '../core/handles.js'
import type {Probe} from '../core/measure.js'
import {flattenMetrics, growth} from '../core/repoProbe.js'
import {showTally, tally} from '../core/sqlProbe.js'
import type {PageLock, PageWork} from './pageCounters.js'
import type {BenchSession} from './session.js'

/** Chromium's cumulative per-page metrics, in seconds where they are times. */
const DURATIONS = {scriptMs: 'ScriptDuration', layoutMs: 'LayoutDuration', styleMs: 'RecalcStyleDuration', mainThreadMs: 'TaskDuration'}
const FRAME_COUNTS = {layouts: 'LayoutCount', styleRecalcs: 'RecalcStyleCount'}

interface Wave<Call> {
  from: number
  to: number
  calls: Call[]
}

/** Groups calls into serial waves: a wave is every call that overlaps another,
 *  and the next one starts only once all of them are done. Each boundary is a
 *  point where the app waited for an answer before it knew what else to ask. */
export const serialWaves = <Call extends {from: number; to: number | null}>(calls: readonly Call[]): Wave<Call>[] => {
  const waves: Wave<Call>[] = []
  for (const call of [...calls].sort((a, b) => a.from - b.from)) {
    const last = waves.at(-1)
    const to = call.to ?? Infinity
    if (last && call.from < last.to) {
      last.calls.push(call)
      last.to = Math.max(last.to, to)
    } else {
      waves.push({from: call.from, to, calls: [call]})
    }
  }
  return waves
}

const readsIn = ({locks}: PageWork): PageLock[] => locks.filter(({lane}) => lane === 'read')

const statementsIn = (locks: readonly PageLock[]) =>
  locks.flatMap(({lane, statements}) => statements.map(statement => ({...statement, lane})))

/** `work` as figures. `counts` do not depend on frames; `noisy` ones do: how
 *  React splits its renders over them, and which reads overlap. */
export const countWork = (work: PageWork) => {
  const statements = statementsIn(work.locks)
  const sent = (lane: PageLock['lane']) => statements.filter(statement => statement.lane === lane).length
  return {
    counts: {
      txs: work.locks.filter(({lane}) => lane === 'tx').length,
      txStatements: sent('tx'),
      reads: sent('read'),
      rowsRead: statements.reduce((total, {rows}) => total + rows, 0),
    },
    noisy: {
      commits: work.commits.length,
      renders: work.commits.reduce((total, {renders}) => total + Object.values(renders).reduce((sum, n) => sum + n, 0), 0),
      waves: serialWaves(readsIn(work)).length,
    },
  }
}

/** The statements `work` sent, most calls first. */
export const explainStatements = (work: PageWork): string[] => tally(statementsIn(work.locks)).map(showTally)

/** The waves of `work` in order, each with the statements it sent and the
 *  components rendered since the one before. */
const explainWaves = (work: PageWork): string[] => {
  const waves = serialWaves(readsIn(work))
  const start = waves[0]?.from ?? 0
  return waves.flatMap(({from, to, calls}, index) => {
    const previous = waves[index - 1]?.from ?? -Infinity
    const commits = work.commits.filter(({at}) => at > previous && at <= from)
    const renders = new Map<string, number>()
    for (const [name, n] of commits.flatMap(commit => Object.entries(commit.renders))) renders.set(name, (renders.get(name) ?? 0) + n)
    const rendered = [...renders].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([name, n]) => `${name}×${n}`).join(' ')
    return [
      `wave ${index + 1}, ${(from - start).toFixed(0)}–${(to - start).toFixed(0)} ms, after ${commits.length} commits: ${rendered || '(none)'}`,
      ...tally(statementsIn(calls)).map(statement => `    ${showTally(statement)}`),
    ]
  })
}

/** Handle counters that say how changes and loads happened to coincide. */
const COINCIDENCES = ['midLoadInvalidations', 'reloadsAfterSettle', 'notifiesFired', 'notifiesSkippedByDiff', 'notifiesSupersededInBatch']
  .map(name => `handles.${name}`)

interface Snapshot {
  repo: Record<string, number>
  chromium: Record<string, number>
  elements: number
}

export class BrowserProbe implements Probe {
  private before!: Snapshot
  private lastGauges: Record<string, number> = {}
  private work!: PageWork

  constructor(private readonly session: BenchSession) {}

  private async snapshot(): Promise<Snapshot> {
    const [{metrics}, {repo, elements}] = await Promise.all([
      this.session.cdp.send('Performance.getMetrics'),
      this.session.page.evaluate(() => {
        const {handleStore, blockCache, queries, db} = window.__omniliner!.repo!.metrics()
        return {repo: {handleStore, blockCache, queries, db}, elements: document.getElementsByTagName('*').length}
      }),
    ])
    const methods = Object.entries(repo.db).map(([name, timing]) => [`db.${name}`, timing.calls])
    return {
      repo: {...flattenMetrics(repo), ...Object.fromEntries(methods) as Record<string, number>},
      chromium: Object.fromEntries(metrics.map(({name, value}) => [name, value])),
      elements,
    }
  }

  async reset(): Promise<void> {
    await this.session.onHandles(dropUnheldHandles)
  }

  async start(): Promise<void> {
    this.before = await this.snapshot()
    await this.session.page.evaluate(() => window.__bench.reset())
  }

  async stop(): Promise<Record<string, number>> {
    const {work, mountedRows} = await this.session.page.evaluate(() => ({
      work: window.__bench.read(),
      /** Real rows on the active panel. Only those on screen and a margin around
       *  it are needed. */
      mountedRows: document.querySelectorAll('[data-panel-active="true"] [data-block-shell][data-block-id]').length,
    }))
    const {before} = this
    const after = await this.snapshot()
    const chromium = (names: Record<string, string>, scale: number) => Object.fromEntries(Object.entries(names)
      .map(([as, name]) => [as, (after.chromium[name] - before.chromium[name]) * scale]))
    this.work = work
    const {counts, noisy} = countWork(work)
    const repo = Object.entries(growth(before.repo, after.repo))
    const coincidences = repo.filter(([name]) => COINCIDENCES.includes(name))
    const {paintMs, quietMs, longTasks, longTaskMs, blockingMs, longFrames} = work
    this.lastGauges = {
      ...(paintMs === null ? {} : {paintMs}),
      ...(quietMs === null ? {} : {quietMs}),
      ...noisy, ...Object.fromEntries(coincidences), longTasks, longTaskMs, blockingMs, longFrames,
      ...chromium(FRAME_COUNTS, 1), ...chromium(DURATIONS, 1000),
    }
    return {
      ...counts, mountedRows, elements: after.elements - before.elements,
      ...Object.fromEntries(repo.filter(([name]) => !COINCIDENCES.includes(name))),
    }
  }

  gauges(): Record<string, number> {
    return this.lastGauges
  }

  explain(): string[] {
    return [...explainStatements(this.work), ...explainWaves(this.work)]
  }
}

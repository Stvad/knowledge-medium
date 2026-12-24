/** Counts what one gesture made the page do: SQL, loader runs, React, layout. */

import {flattenMetrics} from '../core/repoProbe.js'
import type {Probe} from '../core/measure.js'
import {normalizeSql, type StatementTally} from '../core/sqlProbe.js'
import type {BenchSession} from './session.js'

/** Chromium's cumulative per-page metrics, in seconds where they are times. */
const DURATIONS = {scriptMs: 'ScriptDuration', layoutMs: 'LayoutDuration', styleMs: 'RecalcStyleDuration', mainThreadMs: 'TaskDuration'}
const COUNTS = {layouts: 'LayoutCount', styleRecalcs: 'RecalcStyleCount'}

type Snapshot = {repo: Record<string, number>; chromium: Record<string, number>; elements: number}

const pick = (names: Record<string, string>, before: Snapshot, after: Snapshot, scale: number): Record<string, number> =>
  Object.fromEntries(Object.entries(names).map(([as, name]) =>
    [as, (after.chromium[name] - before.chromium[name]) * scale]))

export class BrowserProbe implements Probe {
  private before!: Snapshot
  private lastGauges: Record<string, number> = {}
  private lastStatements: StatementTally[] = []
  private lastRenders: Record<string, number> = {}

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

  async start(): Promise<void> {
    this.before = await this.snapshot()
    await this.session.page.evaluate(() => window.__bench.reset())
  }

  async stop(): Promise<Record<string, number>> {
    const page = await this.session.page.evaluate(() => {
      const {__bench: bench} = window
      return {work: bench.read(), statements: bench.statements(), renders: bench.renders()}
    })
    const after = await this.snapshot()
    const {longTasks, longTaskMs, blockingMs, longFrames, paintMs, quietMs, ...counts} = page.work
    this.lastRenders = page.renders
    this.lastStatements = page.statements.map(s => ({...s, sql: normalizeSql(s.sql)}))
    this.lastGauges = {
      ...(paintMs === null ? {} : {paintMs}),
      ...(quietMs === null ? {} : {quietMs}),
      longTasks, longTaskMs, blockingMs, longFrames,
      ...pick(DURATIONS, this.before, after, 1000),
    }
    const repo = Object.entries(after.repo).map(([name, value]) => [name, value - (this.before.repo[name] ?? 0)])
    return {
      ...counts,
      ...pick(COUNTS, this.before, after, 1),
      elements: after.elements - this.before.elements,
      ...Object.fromEntries(repo) as Record<string, number>,
    }
  }

  gauges(): Record<string, number> {
    return this.lastGauges
  }

  /** The last repetition's statements, most calls first. */
  statements(): StatementTally[] {
    const merged = new Map<string, StatementTally>()
    for (const s of this.lastStatements) {
      const key = `${s.lane}\0${s.sql}`
      const seen = merged.get(key)
      merged.set(key, seen ? {...s, calls: seen.calls + s.calls, rows: seen.rows + s.rows, ms: seen.ms + s.ms} : s)
    }
    return [...merged.values()].sort((a, b) => b.calls - a.calls || b.ms - a.ms)
  }

  /** The last repetition's component renders, most first. */
  renders(): Record<string, number> {
    return this.lastRenders
  }
}

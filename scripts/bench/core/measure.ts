/** Repeats one operation and reports its wall clock beside the work it did. */

import {summarize, type CaseResult} from './report.js'

/** Counts work between `start` and `stop`. */
export interface Probe {
  /** Before `prepare`: drops what earlier repetitions left that would still be
   *  counted. */
  reset?(): void | Promise<void>
  start(): void | Promise<void>
  /** Figures two runs of the same code agree on. Whatever depends on frames,
   *  timers or the machine's speed is a gauge. */
  stop(): Record<string, number> | Promise<Record<string, number>>
  /** After `stop`: the repetition's other figures. Name milliseconds `…Ms`. */
  gauges?(): Record<string, number>
  /** Lines `--explain` prints about the last repetition. */
  explain?(): readonly string[]
}

export interface MeasureOptions<T> {
  id: string
  what: string
  reps?: number
  /** Repetitions run first and discarded. */
  warmup?: number
  probes?: readonly Probe[]
  /** Unmeasured setup for one repetition. `rep` is distinct across the warmup too. */
  prepare?: (rep: number) => T | Promise<T>
  run: (prepared: T) => unknown
  /** Work `run` caused that lands after it resolves (processors, handle
   *  reloads). Counted by the probes, left out of the wall clock. */
  settle?: () => unknown
  /** Whether the operation did what the case says, asked after every
   *  repetition. Leave it out only where `run` itself throws if it did not. */
  landed?: (prepared: T) => boolean | Promise<boolean>
  /** The count of calls one repetition makes, for the time of one. */
  per?: string
  /** Which counts do not depend on frames or timers here; all when left out. The
   *  others are reported as gauges. */
  steady?: (count: string) => boolean
}

/** Values by name, one for each repetition. */
class Series {
  private readonly values = new Map<string, number[]>()

  add(rep: number, figures: Record<string, number>): void {
    for (const [name, value] of Object.entries(figures)) {
      const seen = this.values.get(name) ?? []
      seen[rep] = value
      this.values.set(name, seen)
    }
  }

  /** A repetition that did not report a figure had none of it. */
  each<R>(reps: number, map: (values: number[]) => R): Record<string, R> {
    return Object.fromEntries([...this.values].sort(([a], [b]) => a.localeCompare(b))
      .map(([name, values]) => [name, map(Array.from({length: reps}, (_, rep) => values[rep] ?? 0))]))
  }
}

export const measure = async <T = void>(options: MeasureOptions<T>): Promise<CaseResult> => {
  const {id, what, reps = 15, warmup = 3, probes = [], prepare, run, settle, landed, per, steady = () => true} = options
  const [times, counts, gauges] = [[] as number[], new Series(), new Series()]
  for (let rep = -warmup; rep < reps; rep++) {
    for (const probe of probes) await probe.reset?.()
    const prepared = await prepare?.(rep + warmup) as T
    await settle?.()
    for (const probe of probes) await probe.start()
    const started = performance.now()
    await run(prepared)
    const elapsed = performance.now() - started
    await settle?.()
    const work: Record<string, number> = {}
    for (const probe of probes) Object.assign(work, await probe.stop())
    if (landed && !await landed(prepared)) throw new Error(`${id}: the operation did not land`)
    if (rep < 0) continue
    times.push(elapsed)
    const named = Object.entries(work)
    counts.add(rep, Object.fromEntries(named.filter(([name]) => steady(name))))
    gauges.add(rep, Object.fromEntries(named.filter(([name]) => !steady(name))))
    for (const probe of probes) gauges.add(rep, probe.gauges?.() ?? {})
    if (per) gauges.add(rep, {usPerCall: elapsed * 1000 / work[per]})
  }
  return {
    id, what, reps, ms: summarize(times),
    counts: counts.each(reps, values => [Math.min(...values), Math.max(...values)]),
    gauges: gauges.each(reps, summarize),
  }
}

/** Counts calls a case instruments itself. */
export class CallProbe implements Probe {
  private counts: Record<string, number> = {}

  start(): void { this.counts = {} }
  stop(): Record<string, number> { return this.counts }
  add(name: string, n = 1): void { this.counts[name] = (this.counts[name] ?? 0) + n }
}

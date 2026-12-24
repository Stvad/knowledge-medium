/** Repeats one operation and reports its wall clock beside the work it did. */

import {quantile, summarize, type CaseResult} from './report.js'

/** Counts work between `start` and `stop`. */
export interface Probe {
  start(): void | Promise<void>
  stop(): Record<string, number> | Promise<Record<string, number>>
  /** After `stop`: what the repetition took in figures that move with machine
   *  load, reported as the case's `gauges`. */
  gauges?(): Record<string, number>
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
}

export const measure = async <T = void>(options: MeasureOptions<T>): Promise<CaseResult> => {
  const {id, what, reps = 15, warmup = 3, probes = [], prepare, run, settle} = options
  const samples: number[] = []
  const counts = new Map<string, number[]>()
  const gauges = new Map<string, number[]>()
  for (let rep = 0; rep < warmup + reps; rep++) {
    const prepared = await prepare?.(rep) as T
    await settle?.()
    for (const probe of probes) await probe.start()
    const started = performance.now()
    await run(prepared)
    const elapsed = performance.now() - started
    await settle?.()
    const work: Record<string, number> = {}
    for (const probe of probes) Object.assign(work, await probe.stop())
    if (rep < warmup) continue
    samples.push(elapsed)
    for (const probe of probes) {
      for (const [name, value] of Object.entries(probe.gauges?.() ?? {})) gauges.set(name, [...gauges.get(name) ?? [], value])
    }
    for (const [name, value] of Object.entries(work)) {
      const seen = counts.get(name) ?? []
      // A counter first seen late was zero in every repetition before it.
      while (seen.length < samples.length - 1) seen.push(0)
      seen.push(value)
      counts.set(name, seen)
    }
  }
  const varied: Record<string, [number, number]> = {}
  const medians: Record<string, number> = {}
  for (const [name, values] of [...counts].sort(([a], [b]) => a.localeCompare(b))) {
    while (values.length < reps) values.push(0)
    const sorted = values.sort((a, b) => a - b)
    medians[name] = quantile(sorted, 0.5)
    if (sorted[0] !== sorted[sorted.length - 1]) varied[name] = [sorted[0], sorted[sorted.length - 1]]
  }
  const gaugeMedians = Object.fromEntries([...gauges].map(([name, values]) => [name, summarize(values).median]))
  return {
    id, what, reps, ms: summarize(samples), counts: medians,
    ...(Object.keys(varied).length ? {varied} : {}),
    ...(gauges.size ? {gauges: gaugeMedians} : {}),
  }
}

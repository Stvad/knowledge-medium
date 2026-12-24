/** What the command line hands a suite. */

import {measure, type MeasureOptions} from './measure.js'
import type {CaseResult} from './report.js'

export interface Bench {
  /** Approximate size of the graph to measure against. */
  blocks: number
  /** Whether `--case` picks any of these, for setup several cases share. */
  wanted: (...ids: string[]) => boolean
  /** Measures a case and keeps its result, unless `--case` leaves it out: says
   *  which. `id` is without the suite's name, and `reps` the most worth
   *  running, whatever `--reps` asks. */
  run: <T = void>(options: MeasureOptions<T>) => Promise<boolean>
}

export type Suite = (bench: Bench) => Promise<void>

export interface RunOptions {
  blocks: number
  reps: number
  /** Runs only the cases whose id contains this. */
  only: string
  /** Prints what each case's probes know about its last repetition. */
  explain: boolean
}

/** The cases of the suite `name`. */
export const runSuite = async (name: string, suite: Suite, {blocks, reps, only, explain}: RunOptions): Promise<CaseResult[]> => {
  const results: CaseResult[] = []
  const wanted = (id: string) => `${name}/${id}`.includes(only)
  await suite({
    blocks,
    wanted: (...ids) => ids.some(wanted),
    run: async options => {
      if (!wanted(options.id)) return false
      const id = `${name}/${options.id}`
      results.push(await measure({...options, id, reps: Math.min(reps, options.reps ?? reps)}))
      if (explain) {
        console.log(`\n${id}`)
        for (const probe of options.probes ?? []) for (const line of probe.explain?.() ?? []) console.log(`  ${line}`)
      }
      return true
    },
  })
  return results
}

/** The result format every suite writes and `compare.ts` reads. */

import {execFileSync} from 'node:child_process'
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs'
import {availableParallelism, loadavg} from 'node:os'
import {dirname} from 'node:path'

const VERSION = 2

/** A figure that moves with machine load, over a case's repetitions. */
export interface Spread {
  min: number
  median: number
  p95: number
}

export interface CaseResult {
  /** `<suite>/<case>`: the key two reports are matched on. */
  id: string
  /** What one repetition does, for a reader who has not seen the suite. */
  what: string
  reps: number
  /** Wall clock of one repetition. */
  ms: Spread
  /** Work one repetition did, as the least and the most over all of them. The
   *  same code gives the same counts on any machine, so these carry the
   *  comparison. */
  counts: Record<string, [least: number, most: number]>
  /** Everything else one repetition was measured by (paint, heap, commits). */
  gauges: Record<string, Spread>
}

export interface BenchReport {
  version: typeof VERSION
  commit: string
  /** The working tree differed from `commit`. */
  dirty: boolean
  node: string
  cpus: number
  /** One-minute load average before and after the run. */
  load: [number, number]
  params: Record<string, unknown>
  cases: CaseResult[]
}

export const summarize = (samples: readonly number[]): Spread => {
  const sorted = [...samples].sort((a, b) => a - b)
  const quantile = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]
  return {min: sorted[0], median: quantile(0.5), p95: quantile(0.95)}
}

const git = (...args: string[]): string => execFileSync('git', args, {encoding: 'utf8'}).trim()

export const startReport = (params: Record<string, unknown>) => {
  const before = loadavg()[0]
  return (cases: CaseResult[]): BenchReport => ({
    version: VERSION,
    commit: git('rev-parse', '--short', 'HEAD'),
    dirty: git('status', '--porcelain', '--untracked-files=no') !== '',
    node: process.version,
    cpus: availableParallelism(),
    load: [before, loadavg()[0]],
    params,
    cases,
  })
}

export const writeReport = (path: string, report: BenchReport): void => {
  mkdirSync(dirname(path), {recursive: true})
  writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`)
}

export const readReport = (path: string): BenchReport => {
  const report = JSON.parse(readFileSync(path, 'utf8')) as BenchReport
  if (report.version !== VERSION) throw new Error(`${path} is not a version ${VERSION} bench report: run that build again`)
  return report
}

/** Three significant digits, the whole part never cut. */
export const showNumber = (value: number): string =>
  Number.isInteger(value) || Math.abs(value) >= 100 ? value.toFixed(0) : value.toPrecision(3)

export const showCount = ([least, most]: readonly [number, number]): string =>
  least === most ? showNumber(least) : `${showNumber(least)}–${showNumber(most)}`

export const formatReport = (report: BenchReport): string => [
  `commit ${report.commit}${report.dirty ? '+dirty' : ''}, node ${report.node}, load ${report.load.map(l => l.toFixed(1)).join(' → ')} on ${report.cpus} cores, ${JSON.stringify(report.params)}`,
  '',
  '| case | reps | median ms | min | p95 | counts per repetition · gauges |',
  '| --- | ---: | ---: | ---: | ---: | --- |',
  ...report.cases.map(({id, reps, ms, counts, gauges}) => {
    const work = Object.entries(counts).filter(([, [, most]]) => most !== 0).map(([name, count]) => `${name}=${showCount(count)}`)
    const rest = Object.entries(gauges).map(([name, {median}]) => `${name}=${showNumber(median)}`)
    return `| ${id} | ${reps} | ${showNumber(ms.median)} | ${showNumber(ms.min)} | ${showNumber(ms.p95)} | ${[work, rest].filter(part => part.length).map(part => part.join(' ')).join(' · ')} |`
  }),
].join('\n')

/** The result format every suite writes and `compare.ts` reads. */

import {execFileSync} from 'node:child_process'
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs'
import {availableParallelism, loadavg} from 'node:os'
import {dirname} from 'node:path'

export interface TimingSummary {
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
  /** Wall clock of one repetition. Moves with machine load. */
  ms: TimingSummary
  /** Work one repetition did: the median repetition's count. Unlike `ms`, the
   *  same on a loaded machine, so these carry the comparison. */
  counts: Record<string, number>
  /** Counts that differed between repetitions, as [min, max]. */
  varied?: Record<string, [number, number]>
  /** Extra figures that are neither repeatable counts nor the case's own wall
   *  clock (heap, long-task time). Compared like `ms`. */
  gauges?: Record<string, number>
}

export interface BenchReport {
  version: 1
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

export const quantile = (sorted: readonly number[], q: number): number =>
  sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]

export const summarize = (samples: readonly number[]): TimingSummary => {
  const sorted = [...samples].sort((a, b) => a - b)
  return {min: sorted[0], median: quantile(sorted, 0.5), p95: quantile(sorted, 0.95)}
}

const git = (...args: string[]): string => execFileSync('git', args, {encoding: 'utf8'}).trim()

export const startReport = (params: Record<string, unknown>) => {
  const before = loadavg()[0]
  return (cases: CaseResult[]): BenchReport => ({
    version: 1,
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
  if (report.version !== 1) throw new Error(`${path} is not a version 1 bench report`)
  return report
}

const ms = (value: number): string => value >= 100 ? value.toFixed(0) : value.toFixed(value >= 10 ? 1 : 2)

const countText = (result: CaseResult): string =>
  Object.entries(result.counts).filter(([, value]) => value !== 0).map(([name, value]) => {
    const range = result.varied?.[name]
    return `${name}=${range ? `${value} (${range[0]}–${range[1]})` : value}`
  }).join(' ')

export const formatReport = (report: BenchReport): string => [
  `commit ${report.commit}${report.dirty ? '+dirty' : ''}, node ${report.node}, load ${report.load.map(l => l.toFixed(1)).join(' → ')} on ${report.cpus} cores, ${JSON.stringify(report.params)}`,
  '',
  '| case | reps | median ms | min | p95 | counts per repetition |',
  '| --- | ---: | ---: | ---: | ---: | --- |',
  ...report.cases.map(c => {
    const gauges = Object.entries(c.gauges ?? {}).map(([name, value]) => `${name}=${ms(value)}`).join(' ')
    return `| ${c.id} | ${c.reps} | ${ms(c.ms.median)} | ${ms(c.ms.min)} | ${ms(c.ms.p95)} | ${[countText(c), gauges].filter(Boolean).join(' · ')} |`
  }),
].join('\n')

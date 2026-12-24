/** Compares two reports: counts exactly, everything else against a noise band. */

import {showCount, showNumber, type BenchReport, type CaseResult, type Spread} from './report.js'

/** The least part by which a noisy figure must move, and the least time. */
const NOISE_BAND = 0.3
const NOISE_FLOOR_MS = 0.5

type Range = readonly [least: number, most: number]

export interface Change {
  id: string
  metric: string
  kind: 'count' | 'noisy'
  before: Range
  after: Range
}

const isTime = (metric: string): boolean => metric === 'ms' || metric.endsWith('Ms')

/** Both the fastest and the typical repetition must move, and the same way:
 *  load shifts the median alone. */
const moved = (metric: string, before: Spread, after: Spread): boolean => {
  const direction = (a: number, b: number): number => {
    const by = Math.abs(b - a)
    const matters = by > NOISE_BAND * Math.min(Math.abs(a), Math.abs(b)) && (!isTime(metric) || by > NOISE_FLOOR_MS)
    return matters ? Math.sign(b - a) : 0
  }
  const typical = direction(before.median, after.median)
  return typical !== 0 && typical === direction(before.min, after.min)
}

const namesIn = (...figures: object[]): Set<string> => new Set(figures.flatMap(Object.keys))

const changesIn = (before: CaseResult, after: CaseResult): Change[] => {
  const changes: Change[] = []
  for (const metric of namesIn(before.counts, after.counts)) {
    const [was, is] = [before.counts[metric] ?? [0, 0], after.counts[metric] ?? [0, 0]]
    if (was[0] !== is[0] || was[1] !== is[1]) changes.push({id: after.id, metric, kind: 'count', before: was, after: is})
  }
  const [noisyBefore, noisyAfter] = [{ms: before.ms, ...before.gauges}, {ms: after.ms, ...after.gauges}] as Record<string, Spread>[]
  const none: Spread = {min: 0, median: 0, p95: 0}
  for (const metric of namesIn(noisyBefore, noisyAfter)) {
    const [was, is] = [noisyBefore[metric] ?? none, noisyAfter[metric] ?? none]
    if (moved(metric, was, is)) {
      changes.push({id: after.id, metric, kind: 'noisy', before: [was.median, was.median], after: [is.median, is.median]})
    }
  }
  return changes
}

export interface Comparison {
  changes: Change[]
  /** In one report only. */
  missing: string[]
  added: string[]
}

export const compareReports = (before: BenchReport, after: BenchReport): Comparison => {
  if (JSON.stringify(before.params) !== JSON.stringify(after.params)) {
    throw new Error(`The reports ran with different parameters: ${JSON.stringify(before.params)} and ${JSON.stringify(after.params)}`)
  }
  const old = new Map(before.cases.map(c => [c.id, c]))
  const ids = new Set(after.cases.map(c => c.id))
  return {
    changes: after.cases.flatMap(c => old.has(c.id) ? changesIn(old.get(c.id)!, c) : []),
    missing: [...old.keys()].filter(id => !ids.has(id)),
    added: [...ids].filter(id => !old.has(id)),
  }
}

/** Of the end that moved further. */
const percent = ({before, after}: Change): string => {
  const [a, b] = [0, 1].map(end => [before[end], after[end]]).sort(([a, b], [c, d]) => Math.abs(d - c) - Math.abs(b - a))[0]
  return a === 0 ? 'new' : `${b >= a ? '+' : ''}${Math.round(100 * (b - a) / a)}%`
}

export const formatComparison = ({changes, missing, added}: Comparison): string => {
  const table = (title: string, kind: Change['kind'], show: (value: Range) => string): string[] => {
    const rows = changes.filter(change => change.kind === kind)
    return rows.length === 0 ? [`${title}: no change.`] : [
      `${title}:`, '', '| case | metric | before | after | change |', '| --- | --- | ---: | ---: | ---: |',
      ...rows.map(c => `| ${c.id} | ${c.metric} | ${show(c.before)} | ${show(c.after)} | ${percent(c)} |`),
    ]
  }
  return [
    ...table('Counts', 'count', showCount), '',
    ...table('Noisy figures, outside the band', 'noisy', ([median]) => showNumber(median)),
    ...(missing.length ? ['', `Only in the first report: ${missing.join(', ')}`] : []),
    ...(added.length ? ['', `Only in the second report: ${added.join(', ')}`] : []),
  ].join('\n')
}

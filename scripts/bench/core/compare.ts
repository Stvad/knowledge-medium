/** Compares two reports: counts exactly, times against a noise band. */

import type {BenchReport, CaseResult} from './report.js'

/** A median that moved less than this, or by under half a millisecond, is not
 *  reported: two runs of one build differ by about that much here. */
const TIME_BAND = 0.3
const TIME_FLOOR_MS = 0.5

export interface Change {
  id: string
  metric: string
  before: number
  after: number
  kind: 'count' | 'time'
}

const timeMoved = (before: number, after: number): boolean =>
  Math.abs(after - before) > TIME_FLOOR_MS && Math.abs(after - before) > TIME_BAND * Math.min(before, after)

const changesIn = (before: CaseResult, after: CaseResult): Change[] => {
  const changes: Change[] = []
  for (const metric of new Set([...Object.keys(before.counts), ...Object.keys(after.counts)])) {
    const [a, b] = [before.counts[metric] ?? 0, after.counts[metric] ?? 0]
    const [low, high] = before.varied?.[metric] ?? [a, a]
    if (b < low || b > high) changes.push({id: after.id, metric, before: a, after: b, kind: 'count'})
  }
  // Both the fastest and the typical repetition must move: load shifts the
  // median alone.
  if (timeMoved(before.ms.median, after.ms.median) && timeMoved(before.ms.min, after.ms.min)
    && Math.sign(after.ms.median - before.ms.median) === Math.sign(after.ms.min - before.ms.min)) {
    changes.push({id: after.id, metric: 'ms', before: before.ms.median, after: after.ms.median, kind: 'time'})
  }
  for (const [metric, b] of Object.entries(after.gauges ?? {})) {
    const a = before.gauges?.[metric]
    if (a !== undefined && timeMoved(a, b)) changes.push({id: after.id, metric, before: a, after: b, kind: 'time'})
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

export const formatComparison = ({changes, missing, added}: Comparison): string => {
  const show = (value: number) => Number.isInteger(value) ? String(value) : value.toFixed(2)
  const lines = changes.length === 0 ? ['No change outside the noise band.'] : [
    '| case | metric | before | after | change |', '| --- | --- | ---: | ---: | ---: |',
    ...changes.map(c => `| ${c.id} | ${c.metric}${c.kind === 'time' ? ' (noisy)' : ''} | ${show(c.before)} | ${show(c.after)} | ${c.before === 0 ? 'new' : `${c.after >= c.before ? '+' : ''}${Math.round(100 * (c.after - c.before) / c.before)}%`} |`),
  ]
  if (missing.length) lines.push('', `Only in the first report: ${missing.join(', ')}`)
  if (added.length) lines.push('', `Only in the second report: ${added.join(', ')}`)
  return lines.join('\n')
}

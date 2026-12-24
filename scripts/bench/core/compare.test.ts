import {describe, expect, it} from 'vitest'
import {compareReports} from './compare.js'
import {measure} from './measure.js'
import type {BenchReport, CaseResult} from './report.js'

const result = (overrides: Partial<CaseResult> = {}): CaseResult =>
  ({id: 'writes/edit', what: '', reps: 5, ms: {min: 10, median: 12, p95: 20}, counts: {reads: 4}, ...overrides})

const report = (cases: CaseResult[], params = {blocks: 20_000}): BenchReport =>
  ({version: 1, commit: 'abc', dirty: false, node: 'v26', cpus: 12, load: [1, 1], params, cases})

const changes = (before: Partial<CaseResult>, after: Partial<CaseResult>) =>
  compareReports(report([result(before)]), report([result(after)])).changes.map(c => c.metric)

describe('compareReports', () => {
  it('reports one extra statement, and a counter that appears or goes away', () => {
    expect(changes({}, {counts: {reads: 5}})).toEqual(['reads'])
    expect(changes({}, {counts: {reads: 4, txs: 1}})).toEqual(['txs'])
    expect(changes({counts: {reads: 4, txs: 1}}, {})).toEqual(['txs'])
    expect(changes({}, {})).toEqual([])
  })

  it('allows a count that varied between repetitions its own range', () => {
    const varied = {counts: {reads: 4}, varied: {reads: [3, 6] as [number, number]}}
    expect(changes(varied, {counts: {reads: 6}})).toEqual([])
    expect(changes(varied, {counts: {reads: 7}})).toEqual(['reads'])
  })

  it('reports a time only when the fastest repetition moved with the median', () => {
    expect(changes({}, {ms: {min: 10, median: 40, p95: 90}})).toEqual([])
    expect(changes({}, {ms: {min: 20, median: 25, p95: 40}})).toEqual(['ms'])
    expect(changes({}, {ms: {min: 11, median: 13, p95: 40}})).toEqual([])
  })

  it('refuses reports that measured different graphs, and names cases in only one', () => {
    expect(() => compareReports(report([]), report([], {blocks: 100_000}))).toThrow(/different parameters/)
    expect(compareReports(report([result()]), report([result({id: 'writes/new'})])))
      .toMatchObject({missing: ['writes/edit'], added: ['writes/new'], changes: []})
  })
})

describe('measure', () => {
  it('counts each repetition alone, without the warmup or the preparation', async () => {
    let total = 0
    let atStart = 0
    const measured = await measure({
      id: 'x/y', what: '', reps: 3, warmup: 2,
      probes: [{start: () => { atStart = total }, stop: () => ({work: total - atStart})}],
      prepare: rep => { total += 100; return rep },
      run: rep => { total += rep },
    })
    expect(measured.counts).toEqual({work: 3})
    expect(measured.varied).toEqual({work: [2, 4]})
  })

  it('takes a counter some repetitions never report as zero there', async () => {
    let rep = 0
    const measured = await measure({
      id: 'x/y', what: '', reps: 3, warmup: 0,
      probes: [{start: () => { rep++ }, stop: () => (rep === 2 ? {late: 5} : {}) as Record<string, number>}],
      run: () => {},
    })
    expect(measured.varied).toEqual({late: [0, 5]})
    expect(measured.counts).toEqual({late: 0})
  })
})

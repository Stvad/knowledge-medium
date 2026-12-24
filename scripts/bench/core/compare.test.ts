import {describe, expect, it} from 'vitest'
import {compareReports, formatComparison} from './compare.js'
import {measure} from './measure.js'
import type {BenchReport, CaseResult, Spread} from './report.js'

const spread = (min: number, median: number): Spread => ({min, median, p95: median * 2})

const result = (overrides: Partial<CaseResult> = {}): CaseResult =>
  ({id: 'writes/edit', what: '', reps: 5, ms: spread(10, 12), counts: {reads: [4, 4]}, gauges: {}, ...overrides})

const report = (cases: CaseResult[], params = {blocks: 20_000}): BenchReport =>
  ({version: 2, commit: 'abc', dirty: false, node: 'v26', cpus: 12, load: [1, 1], params, cases})

const compare = (before: Partial<CaseResult>, after: Partial<CaseResult>) =>
  compareReports(report([result(before)]), report([result(after)]))
const changes = (before: Partial<CaseResult>, after: Partial<CaseResult>) =>
  compare(before, after).changes.map(c => c.metric)

describe('compareReports', () => {
  it('reports one extra statement, and a counter that appears or goes away', () => {
    expect(changes({}, {counts: {reads: [5, 5]}})).toEqual(['reads'])
    expect(changes({}, {counts: {reads: [4, 4], txs: [1, 1]}})).toEqual(['txs'])
    expect(changes({counts: {reads: [4, 4], txs: [1, 1]}}, {})).toEqual(['txs'])
    expect(changes({}, {})).toEqual([])
  })

  it('reports either end of a count\'s range moving, inside the other range or not', () => {
    const range = (least: number, most: number) => ({counts: {reads: [least, most] as [number, number]}})
    expect(changes(range(6, 6), range(6, 60))).toEqual(['reads'])
    expect(changes(range(1, 43), range(1, 1))).toEqual(['reads'])
    expect(changes(range(30, 120), range(120, 120))).toEqual(['reads'])
    expect(changes(range(3, 6), range(3, 6))).toEqual([])
    expect(formatComparison(compare(range(6, 6), range(6, 60)))).toContain('| writes/edit | reads | 6 | 6–60 | +900% |')
  })

  it('reports a noisy figure only when the fastest repetition moved with the median', () => {
    expect(changes({}, {ms: spread(10, 40)})).toEqual([])
    expect(changes({}, {ms: spread(20, 25)})).toEqual(['ms'])
    expect(changes({}, {ms: spread(11, 13)})).toEqual([])
    expect(changes({gauges: {heapMb: spread(20, 21)}}, {gauges: {heapMb: spread(40, 42)}})).toEqual(['heapMb'])
  })

  it('ignores a small move of a time, but not of any other gauge', () => {
    expect(changes({ms: spread(0.1, 0.1)}, {ms: spread(0.4, 0.4)})).toEqual([])
    expect(changes({gauges: {paintMs: spread(0.1, 0.1)}}, {gauges: {paintMs: spread(0.4, 0.4)}})).toEqual([])
    expect(changes({gauges: {usPerCall: spread(0.1, 0.1)}}, {gauges: {usPerCall: spread(0.4, 0.4)}})).toEqual(['usPerCall'])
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
    expect(measured.counts).toEqual({work: [2, 4]})
  })

  it('takes a counter some repetitions never report as zero there', async () => {
    let rep = 0
    const measured = await measure({
      id: 'x/y', what: '', reps: 3, warmup: 0,
      probes: [{start: () => { rep++ }, stop: () => (rep === 2 ? {late: 5} : {}) as Record<string, number>}],
      run: () => {},
    })
    expect(measured.counts).toEqual({late: [0, 5]})
  })

  it('refuses a case whose operation did not happen', async () => {
    await expect(measure({id: 'x/y', what: '', reps: 1, run: () => {}, landed: () => false})).rejects.toThrow(/x\/y.*did not land/)
  })
})

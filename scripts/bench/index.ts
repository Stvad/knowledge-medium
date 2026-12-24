/**
 * The app's benchmarks. See `README.md` for what each suite covers.
 *
 *   pnpm bench                              every suite
 *   pnpm bench writes reads --reps 30       some suites
 *   pnpm bench writes --case edit --explain the statements behind a case
 *   pnpm bench writes --out before.json     keep a report
 *   pnpm bench compare before.json after.json
 */

import {parseArgs} from 'node:util'
import {compareReports, formatComparison} from './core/compare.js'
import {formatReport, readReport, startReport, writeReport, type CaseResult} from './core/report.js'
import type {Suite} from './core/suite.js'

/** `suites/<name>.ts` is the suite `<name>`, imported only when it runs. */
const SUITES = Object.fromEntries(
  Object.entries(import.meta.glob<Suite>('./suites/*.ts', {import: 'default'}))
    .map(([path, load]) => [path.slice('./suites/'.length, -'.ts'.length), load]),
)

const main = async (): Promise<void> => {
  const {values, positionals} = parseArgs({
    args: process.argv.slice(2).filter(arg => arg !== '--'),
    allowPositionals: true,
    options: {
      blocks: {type: 'string', default: '20000'},
      reps: {type: 'string', default: '15'},
      case: {type: 'string', default: ''},
      out: {type: 'string'},
      explain: {type: 'boolean', default: false},
    },
  })
  if (positionals[0] === 'compare') {
    const [, before, after] = positionals
    if (!before || !after) throw new Error('Usage: pnpm bench compare <before.json> <after.json>')
    console.log(formatComparison(compareReports(readReport(before), readReport(after))))
    return
  }
  const names = positionals.length ? positionals : Object.keys(SUITES)
  const unknown = names.filter(name => !(name in SUITES))
  if (unknown.length) throw new Error(`No suite named ${unknown.join(', ')}. Suites: ${Object.keys(SUITES).join(', ')}`)

  const [blocks, reps] = [Number(values.blocks), Number(values.reps)]
  const finish = startReport({blocks, reps})
  const cases: CaseResult[] = []
  const only = (id: string) => id.includes(values.case)
  for (const name of names) {
    const suite = await SUITES[name]()
    console.error(`${name} …`)
    cases.push(...await suite({
      blocks,
      reps,
      only,
      explain: (id, sql, notes = []) => {
        if (!values.explain) return
        console.log(`\n${id}`)
        for (const s of sql.statements()) {
          console.log(`  ${s.lane} ×${s.calls} rows=${s.rows} ${s.ms.toFixed(1)}ms  ${s.sql.slice(0, 300)}`)
          for (const line of s.detail ?? []) console.log(`      ${line}`)
        }
        for (const note of notes) console.log(`  ${note}`)
      },
    }))
  }
  const unasked = cases.filter(c => !only(c.id))
  if (unasked.length) throw new Error(`These cases ran without matching --case ${values.case}; their suite must check \`only\`: ${unasked.map(c => c.id).join(', ')}`)
  if (cases.length === 0) throw new Error(`No case of ${names.join(', ')} matches --case ${values.case}`)
  const report = finish(cases)
  console.log(`\n${formatReport(report)}`)
  if (values.out) writeReport(values.out, report)
}

await main()
// The SQLite workers keep the process alive after their databases close.
process.exit(0)

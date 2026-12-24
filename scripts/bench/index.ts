/** The app's benchmarks: `README.md` has the command line and the suites. */

import {rmSync} from 'node:fs'
import {parseArgs} from 'node:util'
import {cacheRoot, redirectTemp} from './core/cache.js'
import {compareReports, formatComparison} from './core/compare.js'
import {formatReport, readReport, startReport, writeReport, type CaseResult} from './core/report.js'
import {runSuite, type Suite} from './core/suite.js'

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
      rebuild: {type: 'boolean', default: false},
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

  redirectTemp()
  // A browser profile holds a copy of a graph.
  if (values.rebuild) for (const cache of ['graphs', 'profiles']) rmSync(cacheRoot(cache), {recursive: true, force: true})

  const [blocks, reps] = [Number(values.blocks), Number(values.reps)]
  const finish = startReport({blocks, reps})
  const cases: CaseResult[] = []
  for (const name of names) {
    console.error(`${name} …`)
    cases.push(...await runSuite(name, await SUITES[name](), {blocks, reps, only: values.case, explain: values.explain}))
  }
  if (cases.length === 0) throw new Error(`No case of ${names.join(', ')} matches --case ${values.case}`)
  const report = finish(cases)
  console.log(`\n${formatReport(report)}`)
  if (values.out) writeReport(values.out, report)
}

try {
  await main()
} catch (error) {
  console.error(error)
  process.exit(1)
}
// The SQLite workers keep the process alive after their databases close.
process.exit(0)

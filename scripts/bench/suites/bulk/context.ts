/** What the bulk cases share: one counted Repo on one graph, and pages to
 *  throw away. */

import {ChangeScope} from '@/data/api'
import type {Repo} from '@/data/repo.js'
import type {TestDb} from '@/data/test/createTestDb.js'
import {pasteMultilineText} from '@/paste/operations.js'
import {measure, type MeasureOptions} from '../../core/measure.js'
import {repoProbe, writeFootprintProbe} from '../../core/repoProbe.js'
import type {CaseResult} from '../../core/report.js'
import {SqlProbe} from '../../core/sqlProbe.js'
import type {SuiteOptions} from '../../core/suite.js'
import {openGraph, openRepo, releaseRepo, settleRepo, type GraphManifest} from '../../fixture/graph.js'

/** Everything a case needs. `db` is the handle no probe counts. */
export interface Bulk {
  db: TestDb['db']
  repo: Repo
  manifest: GraphManifest
  /** Whether `--case` picks this case; for setup several cases share. */
  wanted: (caseId: string) => boolean
  /** Measures one case and keeps its result, unless `--case` leaves it out. */
  run: <T>(options: BulkCase<T>) => Promise<void>
}

/** `reps` is capped by `--reps`: a repetition here writes hundreds of rows.
 *  Nothing warms up unless the case asks. `probes` are added to the usual ones. */
export type BulkCase<T> = MeasureOptions<T> & {reps: number}

export const withBulk = async (
  {blocks, reps, only, explain}: SuiteOptions,
  body: (bulk: Bulk) => Promise<void>,
): Promise<CaseResult[]> => {
  const graph = await openGraph(blocks)
  const sql = new SqlProbe()
  const repo = openRepo(sql.wrap(graph.db), graph.manifest.workspaceId, {observer: true})
  await repo.whenPropertyDefinitionsReady(graph.manifest.workspaceId)
  await settleRepo(repo)
  const results: CaseResult[] = []
  try {
    await body({
      db: graph.db, repo, manifest: graph.manifest, wanted: only,
      run: async options => {
        if (!only(options.id)) return
        results.push(await measure({
          warmup: 0,
          settle: () => settleRepo(repo),
          ...options,
          reps: Math.min(options.reps, reps),
          probes: [sql, repoProbe(repo), writeFootprintProbe(graph.db), ...options.probes ?? []],
        }))
        explain(options.id, sql)
      },
    })
  } finally {
    await releaseRepo(repo)
    await graph.cleanup()
  }
  return results
}

export const liveCount = async (db: TestDb['db'], ids: readonly string[]): Promise<number> =>
  (await db.get<{n: number}>(
    'SELECT count(*) AS n FROM blocks WHERE deleted = 0 AND id IN (SELECT value FROM json_each(?))',
    [JSON.stringify(ids)],
  )).n

export const expectCount = (what: string, actual: number, expected: number): void => {
  if (actual !== expected) throw new Error(`${what}: expected ${expected}, got ${actual}`)
}

/** An indented outline: sections of ten, three levels deep. Every fifth line
 *  links a page that exists. */
export const outlineText = (lines: number, linkTo: string, tag: string): string =>
  Array.from({length: lines}, (_, n) => {
    const depth = n % 10 === 0 ? 0 : n % 5 === 0 ? 1 : 2
    return `${'  '.repeat(depth)}- ${tag} line ${n}${n % 5 === 1 ? `, see [[${linkTo}]]` : ''}`
  }).join('\n')

/** An empty root block to write under. */
export const scratchRoot = ({repo, manifest: {workspaceId}}: Bulk): Promise<string> =>
  repo.tx(tx => tx.create({workspaceId, parentId: null, orderKey: 'z0', content: 'Scratch'}),
    {scope: ChangeScope.BlockDefault})

/** A scratch root with `count` sibling blocks under it, in order. */
export const scratchSiblings = async (bulk: Bulk, count: number, text: (n: number) => string) => {
  const root = await scratchRoot(bulk)
  const blocks = await pasteMultilineText(
    Array.from({length: count}, (_, n) => `- ${text(n)}`).join('\n'), bulk.repo.block(root), bulk.repo)
  expectCount('scratch siblings', blocks.length, count)
  return {root, blocks}
}

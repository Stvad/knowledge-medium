/** Opening a workspace whose catch-up passes are all done, on two graph sizes:
 *  what every ordinary start pays. */

import {openWorkspaceData} from '@/bootstrap/openWorkspaceData.js'
import {measure} from '../../core/measure.js'
import {writeFootprintProbe} from '../../core/repoProbe.js'
import type {CaseResult} from '../../core/report.js'
import {SqlProbe} from '../../core/sqlProbe.js'
import type {Suite} from '../../core/suite.js'
import {openGraph, openRepo, releaseRepo, settleRepo} from '../../fixture/graph.js'

export const reopenCases: Suite = async ({blocks, reps, only, explain}) => {
  const results: CaseResult[] = []
  for (const size of [blocks / 4, blocks]) {
    const id = `bulk/reopen-${size}`
    if (!only(id)) continue
    const graph = await openGraph(size)
    try {
      const {workspaceId} = graph.manifest
      const sql = new SqlProbe()
      results.push(await measure({
        id,
        what: `Open the workspace data of a ${size}-block graph that was opened before`,
        reps: Math.min(3, reps),
        warmup: 1,
        probes: [sql, writeFootprintProbe(graph.db)],
        run: async () => {
          const repo = openRepo(sql.wrap(graph.db), workspaceId, {observer: true})
          await Promise.all(await openWorkspaceData(repo, workspaceId))
          await settleRepo(repo)
          await releaseRepo(repo)
        },
      }))
      explain(id, sql)
    } finally {
      await graph.cleanup()
    }
  }
  return results
}

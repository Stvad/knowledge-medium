/** What one user edit costs, from the call to the last derived row. */

import {ChangeScope} from '@/data/api'
import {measure} from '../core/measure.js'
import {repoProbe, writeFootprintProbe} from '../core/repoProbe.js'
import {SqlProbe} from '../core/sqlProbe.js'
import {openGraph, openRepo, releaseRepo, settleRepo} from '../fixture/graph.js'
import type {Suite} from '../core/suite.js'

const writes: Suite = async ({blocks, reps, explain}) => {
  const graph = await openGraph(blocks)
  const sql = new SqlProbe()
  const repo = openRepo(sql.wrap(graph.db), graph.manifest.workspaceId)
  await repo.whenPropertyDefinitionsReady(graph.manifest.workspaceId)
  await repo.load(graph.manifest.pageChild)
  try {
    const cases = [await measure({
      id: 'writes/edit-content',
      what: 'Change the text of one plain block on an ordinary page',
      reps,
      probes: [sql, repoProbe(repo), writeFootprintProbe(graph.db)],
      run: async () => {
        await repo.tx(tx => tx.update(graph.manifest.pageChild, {content: `Edited ${performance.now()}`}),
          {scope: ChangeScope.BlockDefault})
      },
      settle: () => settleRepo(repo),
    })]
    explain(cases[0].id, sql)
    return cases
  } finally {
    await releaseRepo(repo)
    await graph.cleanup()
  }
}

export default writes

/** Opening a workspace whose catch-up passes are all done, on two graph sizes:
 *  what every ordinary start pays. */

import {openWorkspaceData} from '@/bootstrap/openWorkspaceData.js'
import type {Repo} from '@/data/repo.js'
import {writeFootprintProbe} from '../../core/repoProbe.js'
import {SqlProbe} from '../../core/sqlProbe.js'
import type {Bench} from '../../core/suite.js'
import {openRepo, releaseRepo, withGraph} from '../../fixture/graph.js'

export const reopenCases = async ({blocks, wanted, run}: Bench): Promise<void> => {
  for (const size of [blocks / 4, blocks]) {
    const id = `reopen-${size}`
    if (!wanted(id)) continue
    await withGraph(size, async ({db, manifest: {workspaceId, page}}) => {
      const sql = new SqlProbe()
      let repo: Repo | undefined
      const release = async () => {
        if (repo) await releaseRepo(repo)
        repo = undefined
      }
      try {
        await run({
          id,
          what: `Open the workspace data of a ${size}-block graph that was opened before`,
          reps: 3,
          warmup: 1,
          probes: [sql, writeFootprintProbe(db)],
          run: async () => {
            repo = openRepo(sql.wrap(db), workspaceId, {observer: true})
            await Promise.all(await openWorkspaceData(repo, workspaceId))
          },
          // Its deferred passes are part of the open's work.
          settle: release,
          landed: async () => await db.getOptional('SELECT 1 FROM blocks WHERE id = ? AND deleted = 0', [page]) !== null,
        })
      } finally {
        await release()
      }
    })
  }
}

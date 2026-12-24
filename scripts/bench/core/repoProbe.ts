/** Counts what a Repo did above SQL (handle walks, loader runs, cache writes)
 *  and what it left in the database (changed rows, history, uploads). */

import type {Repo} from '@/data/repo.js'
import type {TestDb} from '@/data/test/createTestDb.js'
import type {Probe} from './measure.js'

const flat = (repo: Repo): Record<string, number> => {
  const {handleStore, blockCache, queries} = repo.metrics()
  const out: Record<string, number> = {}
  for (const [name, value] of Object.entries(handleStore)) out[`handles.${name}`] = value
  for (const [name, value] of Object.entries(blockCache)) out[`cache.${name}`] = value
  for (const [name, timing] of Object.entries(queries)) out[`query.${name}`] = timing.calls
  return out
}

export const repoProbe = (repo: Repo): Probe => {
  let before: Record<string, number> = {}
  return {
    start() { before = flat(repo) },
    stop() {
      const out: Record<string, number> = {}
      for (const [name, value] of Object.entries(flat(repo))) out[name] = value - (before[name] ?? 0)
      return out
    },
  }
}

/** `db` must be the handle no `SqlProbe` wraps, so this probe's own reads are
 *  not counted as the Repo's. */
export const writeFootprintProbe = (db: TestDb['db']): Probe => {
  const read = async () => ({
    rowEvents: (await db.get<{n: number}>('SELECT COALESCE(MAX(id), 0) AS n FROM row_events')).n,
    uploads: (await db.get<{n: number}>('SELECT COALESCE(MAX(id), 0) AS n FROM ps_crud')).n,
  })
  let before: Awaited<ReturnType<typeof read>>
  return {
    async start() { before = await read() },
    async stop() {
      const after = await read()
      return {rowEvents: after.rowEvents - before.rowEvents, uploads: after.uploads - before.uploads}
    },
  }
}

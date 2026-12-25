/** Counts what a Repo did above SQL (handle walks, loader runs, cache writes)
 *  and what it left in the database (changed rows, history, uploads). */

import type {Repo} from '@/data/repo.js'
import type {TestDb} from '@/data/test/createTestDb.js'
import {dropUnheldHandles} from './handles.js'
import type {Probe} from './measure.js'

type RepoMetrics = Pick<ReturnType<Repo['metrics']>, 'handleStore' | 'blockCache' | 'queries'>

export const flattenMetrics = ({handleStore, blockCache, queries}: RepoMetrics): Record<string, number> => {
  const out: Record<string, number> = {}
  for (const [name, value] of Object.entries(handleStore)) out[`handles.${name}`] = value
  for (const [name, value] of Object.entries(blockCache)) out[`cache.${name}`] = value
  for (const [name, timing] of Object.entries(queries)) out[`query.${name}`] = timing.calls
  return out
}

/** What each counter grew by between two readings of all of them. */
export const growth = (before: Record<string, number>, after: Record<string, number>): Record<string, number> =>
  Object.fromEntries(Object.entries(after).map(([name, value]) => [name, value - (before[name] ?? 0)]))

export const repoProbe = (repo: Repo): Probe => {
  let before: Record<string, number> = {}
  return {
    reset() { dropUnheldHandles(repo.handleStore) },
    start() { before = flattenMetrics(repo.metrics()) },
    stop() { return growth(before, flattenMetrics(repo.metrics())) },
  }
}

/** `db` must be the handle no `SqlProbe` wraps, so this probe's own reads are
 *  not counted as the Repo's. */
export const writeFootprintProbe = (db: TestDb['db']): Probe => {
  const read = async (): Promise<Record<string, number>> => ({
    rowEvents: (await db.get<{n: number}>('SELECT COALESCE(MAX(id), 0) AS n FROM row_events')).n,
    uploads: (await db.get<{n: number}>('SELECT COALESCE(MAX(id), 0) AS n FROM ps_crud')).n,
    /** Rows SQLite changed, triggers' and index tables' included. The writer
     *  connection's counter: the reader's never moves. */
    rowsWritten: await db.writeLock(async tx => (await tx.get<{n: number}>('SELECT total_changes() AS n')).n),
  })
  let before: Record<string, number> = {}
  return {
    // The search index folds its segments together every so many writes, so a
    // gesture's `rowsWritten` would depend on the gestures before it.
    async reset() {
      await db.execute(`INSERT INTO blocks_fts(blocks_fts, rank) VALUES ('automerge', 0), ('optimize', NULL)`)
    },
    async start() { before = await read() },
    async stop() {
      // Entries of one row are merged before sending, so both are reported.
      const {n: uploadedRows} = await db.get<{n: number}>(
        `SELECT count(DISTINCT json_extract(data, '$.id')) AS n FROM ps_crud WHERE id > ?`, [before.uploads])
      return {...growth(before, await read()), uploadedRows}
    },
  }
}

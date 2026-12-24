/** Rows another device changed, from their arrival in `blocks_synced` to the
 *  last derived row. */

import {randomUUID} from 'node:crypto'
import {BLOCK_STORAGE_COLUMNS} from '@/data/blockSchema.js'
import type {Bench} from '../../core/suite.js'
import {stageRows, type StoredRow} from '../../fixture/cloneRows.js'
import type {OpenRepo} from '../../fixture/graph.js'
import {liveCount} from './gestures.js'

const COLUMNS = BLOCK_STORAGE_COLUMNS.map(column => column.name).join(', ')

export const syncCases = async ({wanted, run}: Bench, {db, repo, manifest, probes, settle}: OpenRepo): Promise<void> => {
  const page = (await repo.query.subtree({id: manifest.longPage}).load()).slice(1).map(row => row.id)
  const stored = (count: number) => db.getAll<StoredRow>(
    `SELECT ${COLUMNS} FROM blocks WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id`, [JSON.stringify(page.slice(0, count))])
  const arrive = async (rows: StoredRow[]): Promise<StoredRow[]> => {
    await stageRows(db, rows)
    return rows
  }
  const drain = () => repo.flushSyncObserver()
  const drained = async () => (await db.get<{n: number}>('SELECT count(*) AS n FROM blocks_synced_changes')).n === 0

  /** Replaces the upload queue with `count` edits of blocks no arrival touches. */
  const queueUploads = async (count: number): Promise<void> => {
    await db.execute('DELETE FROM ps_crud')
    await db.execute(`
      INSERT INTO ps_crud (tx_id, data)
      SELECT value, json_object('op', 'PATCH', 'type', 'blocks', 'id', printf('%08d-0000-4000-8000-000000000000', value),
        'data', json_object('content', 'An edit still waiting to be sent'))
      FROM (WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value + 1 FROM n WHERE value < ?) SELECT value FROM n)
      WHERE value <= ?`, [Math.max(1, count), count])
  }

  for (const {count, pending} of [
    {count: 1, pending: 0}, {count: 100, pending: 0}, {count: 1000, pending: 0}, {count: 1, pending: 20_000},
  ]) {
    const id = `sync-arrival-${count}${pending ? `-${pending}-unsent` : ''}`
    if (!wanted(id)) continue
    await queueUploads(pending)
    await run({
      id,
      what: `Drain ${count} rows another device edited${pending ? `, while ${pending} local edits wait to be sent` : ''}`,
      reps: 3, warmup: 1, probes, settle,
      prepare: async rep => arrive((await stored(count)).map(row => ({
        ...row, content: `${String(row.content).replace(/ ~\d+$/, '')} ~${rep}`, updated_at: Number(row.updated_at) + 1,
      }))),
      run: drain,
      landed: async rows => {
        const now = new Map((await stored(count)).map(row => [row.id, row.content]))
        return await drained() && rows.every(({id, content}) => now.get(id) === content)
      },
    })
  }
  await queueUploads(0)
  await run({
    id: 'sync-new-children-100',
    what: 'Drain 100 rows another device added to one page',
    reps: 3, warmup: 1, probes, settle,
    prepare: async () => {
      const [row] = await stored(1)
      return arrive(Array.from({length: 100}, (_, n) => ({
        ...row, id: randomUUID(), parent_id: manifest.longPage, order_key: `z${n}`,
        content: `Arrived ${n}`, properties_json: '{}', references_json: '[]',
      })))
    },
    run: drain,
    landed: async rows => await drained() && await liveCount(db, rows.map(({id}) => String(id))) === rows.length,
  })
  await run({
    id: 'sync-echo-1000',
    what: 'Drain 1,000 delivered rows that match what is stored',
    reps: 3, warmup: 0, probes, settle,
    prepare: async () => arrive(await stored(1000)),
    run: drain,
    landed: drained,
  })
}

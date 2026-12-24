/** Rows another device changed, from their delivery into `blocks_synced` to
 *  the reload of what is on screen. */

import {randomUUID} from 'node:crypto'
import {BLOCK_STORAGE_COLUMNS} from '@/data/blockSchema.js'
import {BACKLINKS_FOR_BLOCK_QUERY} from '@/plugins/backlinks/query.js'
import {stageRows, type StoredRow} from '../../fixture/cloneRows.js'
import {settleRepo} from '../../fixture/graph.js'
import {expectCount, liveCount, type Bulk} from './context.js'

const COLUMNS = BLOCK_STORAGE_COLUMNS.map(column => column.name).join(', ')
/** Blocks of the page drawn at once. */
const MOUNTED = 100

/** Subscribes what a mounted page does: each drawn row and its child list,
 *  and the page's backlinks. */
const mountPage = async ({repo, manifest: {workspaceId, longPage}}: Bulk): Promise<{unmount: () => void; idle: () => Promise<void>}> => {
  const rows = (await repo.query.subtree({id: longPage}).load()).slice(0, MOUNTED)
  const handles = [
    ...rows.map(row => repo.query.childIds({id: row.id, hydrate: true, propertyChildren: 'none'})),
    repo.query[BACKLINKS_FOR_BLOCK_QUERY]({workspaceId, id: longPage}),
  ]
  const stops = [
    ...rows.map(row => repo.block(row.id).subscribe(() => {})),
    ...handles.map(handle => handle.subscribe(() => {})),
  ]
  await Promise.all(handles.map(handle => handle.load()))
  return {
    unmount: () => { for (const stop of stops) stop() },
    idle: async () => {
      await settleRepo(repo)
      while (handles.some(handle => handle.status() === 'loading')) await new Promise(resolve => setTimeout(resolve, 5))
    },
  }
}

export const syncCases = async (bulk: Bulk): Promise<void> => {
  const {db, repo, manifest, run, wanted} = bulk
  const page = (await repo.query.subtree({id: manifest.longPage}).load()).slice(1).map(row => row.id)
  const stored = (count: number) => db.getAll<StoredRow>(
    `SELECT ${COLUMNS} FROM blocks WHERE id IN (SELECT value FROM json_each(?))`, [JSON.stringify(page.slice(0, count))])
  const queued = async () => (await db.get<{n: number}>('SELECT count(*) AS n FROM blocks_synced_changes')).n
  /** The observer drains on its own once rows land, so delivering them is part
   *  of the measured run. Only its wall clock: `db` is not counted. */
  const deliver = async (rows: readonly StoredRow[]): Promise<void> => {
    await stageRows(db, rows)
    await repo.flushSyncObserver()
    expectCount('undrained rows', await queued(), 0)
  }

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

  const {unmount, idle} = await mountPage(bulk)
  try {
    for (const {count, pending} of [
      {count: 1, pending: 0}, {count: 100, pending: 0}, {count: 1000, pending: 0}, {count: 1, pending: 20_000},
    ]) {
      const id = `bulk/sync-arrival-${count}${pending ? `-${pending}-unsent` : ''}`
      if (!wanted(id)) continue
      await queueUploads(pending)
      await run({
        id,
        what: `Drain ${count} rows another device edited, on a page with ${MOUNTED} rows mounted${pending ? `, while ${pending} local edits wait to be sent` : ''}`,
        reps: 3,
        warmup: 1,
        settle: idle,
        prepare: async rep => {
          const rows = await stored(count)
          const content = (row: StoredRow) => `${String(row.content).replace(/ ~\d+$/, '')} ~${rep}`
          return rows.map(row => ({...row, content: content(row), updated_at: Number(row.updated_at) + 1}))
        },
        run: async rows => {
          await deliver(rows)
          const [{id, content}] = rows as StoredRow[]
          const row = await db.get<{content: string}>('SELECT content FROM blocks WHERE id = ?', [id])
          if (row.content !== content) throw new Error('The arrival was not applied')
        },
      })
    }
    await queueUploads(0)
    await run({
      id: 'bulk/sync-new-children-100',
      what: `Drain 100 rows another device added to a page with ${MOUNTED} rows mounted`,
      reps: 3,
      warmup: 1,
      settle: idle,
      prepare: async () => {
        const [row] = await stored(1)
        return Array.from({length: 100}, (_, n) => ({
          ...row, id: randomUUID(), parent_id: manifest.longPage, order_key: `z${n}`,
          content: `Arrived ${n}`, properties_json: '{}', references_json: '[]',
        }))
      },
      run: async rows => {
        await deliver(rows)
        expectCount('rows added', await liveCount(db, rows.map(row => row.id)), rows.length)
      },
    })
    await run({
      id: 'bulk/sync-echo-1000',
      what: `Drain 1,000 delivered rows that match what is stored, on a page with ${MOUNTED} rows mounted`,
      reps: 3,
      settle: idle,
      prepare: () => stored(1000),
      run: deliver,
    })
  } finally {
    unmount()
  }
}

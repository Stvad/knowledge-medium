/**
 * Request coalescing (`readBatch.ts`) for the two reads every rendered row
 * makes: its child listing and its own row.
 *
 * A caller that writes the rows to the cache opens its read fence BEFORE the
 * request, so the shared statement always starts after every caller's fence.
 */

import type { QueryReadDb } from '@/data/api'
import { SELECT_BLOCK_COLUMNS_SQL, type BlockRow } from '@/data/blockSchema'
import { ReadBatcher, readBatcherPerDb } from './readBatch'

/** A child-listing statement (`treeQueries.ts`) and what it binds after the
 *  parent ids. Listings share a statement only under the same `params` ARRAY,
 *  so pass the view's cached value, not a copy. */
export interface ChildListing {
  readonly sql: string
  readonly params: readonly unknown[]
}

type ChildRow = Pick<BlockRow, 'id' | 'parent_id'>

const childrenBatcherFor = readBatcherPerDb(db => new ReadBatcher<ChildListing, readonly ChildRow[]>(db, {
  sameGroup: (a, b) => a.sql === b.sql && a.params === b.params,
  read: async ({sql, params}, parentIds) => {
    const byParent = new Map<string, ChildRow[]>(parentIds.map(id => [id, []]))
    for (const row of await db.getAll<ChildRow>(sql, [JSON.stringify(parentIds), ...params])) {
      byParent.get(row.parent_id!)!.push(row)
    }
    return parentId => byParent.get(parentId)!
  },
}))

/** The children `listing` gives for `parentId`, in outline order. `R` is the
 *  row the statement selects. */
export const childRows = <R extends ChildRow>(
  db: QueryReadDb, parentId: string, listing: ChildListing,
): Promise<readonly R[]> => childrenBatcherFor(db).request(parentId, listing) as Promise<readonly R[]>

/** The live blocks of a JSON array of ids. */
export const SELECT_LIVE_BLOCKS_BY_ID_SQL = `
  SELECT ${SELECT_BLOCK_COLUMNS_SQL}
  FROM blocks
  WHERE id IN (SELECT value FROM json_each(?))
    AND deleted = 0
`

const rowBatcherFor = readBatcherPerDb(db => new ReadBatcher<void, BlockRow | null>(db, {
  read: async (_key, ids) => {
    const rows = await db.getAll<BlockRow>(SELECT_LIVE_BLOCKS_BY_ID_SQL, [JSON.stringify(ids)])
    const byId = new Map(rows.map(row => [row.id, row]))
    return id => byId.get(id) ?? null
  },
}))

/** The block's row, or null when it is missing or deleted. */
export const liveBlockRow = (db: QueryReadDb, id: string): Promise<BlockRow | null> =>
  rowBatcherFor(db).request(id)

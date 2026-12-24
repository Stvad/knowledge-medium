/**
 * Which of the blocks that link a target sit under a comment thread, answered
 * for every target asked about in the same microtask by ONE statement: every
 * rendered row asks, almost none has a comment linking it, and most workspaces
 * have no thread at all.
 *
 * The transport is `@/data/internals/readBatch`.
 */

import type {QueryReadDb} from '@/data/api'
import {ReadBatcher, readBatcherPerDb} from '@/data/internals/readBatch'
import {THREAD_TYPE} from './schema.ts'

/** Walks up from each block whose CONTENT links a target (`source_field = ''`,
 *  as `linkedBlockIds`), and gives per target the sources with a thread root
 *  above them (`under_thread` = 1) and every id on the walks, a parent the
 *  walk could not go on to among them. The walk goes on through deleted blocks:
 *  it only narrows, and `core.ancestors` decides what a comment's thread is. It
 *  stops at a parent in another workspace, whose changes are announced under
 *  that workspace's keys, not the asker's. A workspace with no thread reads no
 *  edge at all.
 *
 *  Binds the target ids as JSON, the workspace, the thread type, the
 *  workspace, the thread type, then the workspace. */
export const COMMENT_SOURCES_SQL = `
  WITH RECURSIVE up(target_id, source_id, id, parent_id, is_thread, depth) AS (
    SELECT edge.target_id, source.id, source.id, source.parent_id, 0, 0
      FROM block_references edge
      JOIN blocks source ON source.id = edge.source_id
     WHERE edge.target_id IN (SELECT value FROM json_each(?)) AND edge.workspace_id = ?
       AND edge.source_field = '' AND edge.source_id != edge.target_id
       AND EXISTS (SELECT 1 FROM block_types WHERE type = ? AND workspace_id = ?)
    UNION
    SELECT up.target_id, up.source_id, parent.id, parent.parent_id,
           EXISTS (SELECT 1 FROM block_types t WHERE t.block_id = parent.id AND t.type = ?),
           up.depth + 1
      FROM up JOIN blocks parent ON parent.id = up.parent_id AND parent.workspace_id = ?
     WHERE up.depth < 100
  )
  SELECT target_id, source_id AS id, 1 AS under_thread FROM up WHERE is_thread = 1
  UNION
  SELECT target_id, id, 0 FROM up
  UNION
  SELECT target_id, parent_id, 0 FROM up WHERE parent_id IS NOT NULL
`

export interface CommentSources {
  /** The linking blocks with a thread root above them. */
  readonly underThread: readonly string[]
  /** Every block whose move, deletion or return can change `underThread`. */
  readonly walked: readonly string[]
}

const batcherFor = readBatcherPerDb(db => new ReadBatcher<string, CommentSources>(db, {
  read: async (workspaceId, targetIds) => {
    const rows = await db.getAll<{target_id: string; id: string; under_thread: number}>(
      COMMENT_SOURCES_SQL, [JSON.stringify(targetIds), workspaceId, THREAD_TYPE, workspaceId, THREAD_TYPE, workspaceId],
    )
    const answers = new Map(targetIds.map(id => [id, {underThread: [] as string[], walked: [] as string[]}]))
    for (const row of rows) answers.get(row.target_id)![row.under_thread ? 'underThread' : 'walked'].push(row.id)
    return id => answers.get(id)!
  },
}))

export const commentSources = (db: QueryReadDb, workspaceId: string, targetId: string): Promise<CommentSources> =>
  batcherFor(db).request(targetId, workspaceId)

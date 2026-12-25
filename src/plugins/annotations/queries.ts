import {z} from 'zod'
import {defineQuery, type Schema} from '@/data/api'
import {
  TYPED_BLOCKS_REFS_OF_CHANNEL,
  TYPED_BLOCKS_STRUCTURE_CHANNEL,
  TYPED_BLOCKS_TYPE_CHANNEL,
  typedBlocksRefsOfKey,
  typedBlocksStructureKey,
  typedBlocksTypeKey,
} from '@/data/invalidation'
import {SELECT_LIVE_BLOCKS_BY_ID_SQL} from '@/data/internals/blockReads'
import {backlinkSourceIds} from '@/plugins/backlinks/sourceBatch.js'
import {annotationTargetProp, THREAD_TYPE, threadIsOpen, threadTargetIdOf} from './schema.ts'

export const THREAD_IDS_FOR_BLOCK_QUERY = 'annotations.threadIdsForBlock'

const stringArraySchema: Schema<string[]> = {parse: input => input as string[]}

/** Thread roots anchored to `id`, newest first. The target-edge projection of
 *  the backlinks batch, so every block in a render wave is answered by one
 *  statement. */
export const threadIdsForBlockQuery = defineQuery<{workspaceId: string; id: string}, string[]>({
  name: THREAD_IDS_FOR_BLOCK_QUERY,
  argsSchema: z.object({workspaceId: z.string(), id: z.string()}),
  resultSchema: stringArraySchema,
  resolve: async ({workspaceId, id}, ctx) => {
    if (!workspaceId || !id) return []
    ctx.depend({
      kind: 'plugin',
      channel: TYPED_BLOCKS_STRUCTURE_CHANNEL,
      key: typedBlocksStructureKey(workspaceId, id),
    })
    return backlinkSourceIds(ctx, workspaceId, id, {field: annotationTargetProp.name})
  },
})

/** A comment, in an open thread, that links a block. */
export interface CommentLink {
  commentId: string
  threadId: string
}

/** Every block of a workspace's threads, with the thread it is in and a block
 *  its content links, or null; newest first. The thread is the nearest root
 *  above, and a property row and what is under it belong to none: as
 *  `commentThreadOf` has it, but for a root that is itself a property row, which
 *  it leaves out and this does not. Leaving it out here would leave nothing to
 *  wake the query when that root changes.
 *
 *  It walks down from the roots, so its cost follows the number of comments.
 *  Walking up from a block's backlinks costs the most on the pages that have
 *  most of them, to find a comment on almost none.
 *
 *  Both `INDEXED BY` are load-bearing: without statistics (a device's first sync
 *  until its first ANALYZE) the planner goes through the whole workspace once
 *  per block.
 *
 *  Binds the thread type, the workspace, the thread type, then the workspace
 *  twice. */
export const THREAD_BLOCK_LINKS_SQL = `
  WITH RECURSIVE thread_block(id, thread_id, created_at, depth) AS (
    SELECT block_id, block_id, 0, 0 FROM block_types WHERE type = ? AND workspace_id = ?
    UNION
    SELECT child.id,
           CASE WHEN EXISTS (SELECT 1 FROM block_types t WHERE t.block_id = child.id AND t.type = ?)
             THEN child.id ELSE thread_block.thread_id END,
           child.created_at, thread_block.depth + 1
      FROM thread_block
      CROSS JOIN blocks child INDEXED BY idx_blocks_parent_order ON child.parent_id = thread_block.id
       AND child.workspace_id = ? AND child.deleted = 0 AND child.is_field_form IS NOT 1
     WHERE thread_block.depth < 100
  )
  SELECT DISTINCT thread_block.id, thread_block.thread_id, thread_block.created_at, edge.target_id
    FROM thread_block
    LEFT JOIN block_references edge INDEXED BY sqlite_autoindex_block_references_1
      ON edge.source_id = thread_block.id
     AND edge.workspace_id = ? AND edge.source_field = '' AND edge.target_id != edge.source_id
   ORDER BY thread_block.created_at DESC, thread_block.id
`

export const COMMENT_LINKS_QUERY = 'annotations.commentLinks'

export type CommentLinksByBlock = Readonly<Record<string, readonly CommentLink[]>>

/** For each block that comments in open threads link (`linkedBlockIds`), those
 *  comments, newest first, without the ones in the block's own threads, which
 *  its comment pill already shows. One answer for the workspace: every row on
 *  screen asks, and almost none is in it.
 *
 *  Woken by a thread that comes or goes, by a block in one that gains or loses a
 *  child or changes what it references, and by an edit of a root that has links
 *  below it. */
export const commentLinksQuery = defineQuery<{workspaceId: string}, CommentLinksByBlock>({
  name: COMMENT_LINKS_QUERY,
  argsSchema: z.object({workspaceId: z.string()}),
  resultSchema: {parse: input => input as CommentLinksByBlock},
  resolve: async ({workspaceId}, ctx) => {
    if (!workspaceId) return {}
    ctx.depend({kind: 'plugin', channel: TYPED_BLOCKS_TYPE_CHANNEL, key: typedBlocksTypeKey(workspaceId, THREAD_TYPE)})
    const rows = await ctx.db.getAll<{id: string; thread_id: string; target_id: string | null}>(
      THREAD_BLOCK_LINKS_SQL, [THREAD_TYPE, workspaceId, THREAD_TYPE, workspaceId, workspaceId],
    )
    for (const id of new Set(rows.map(row => row.id))) {
      ctx.depend({kind: 'parent-edge', parentId: id})
      ctx.depend({kind: 'plugin', channel: TYPED_BLOCKS_REFS_OF_CHANNEL, key: typedBlocksRefsOfKey(workspaceId, id)})
    }
    // A root is not a comment in its own thread.
    const links = rows.filter(row => row.target_id !== null && row.id !== row.thread_id)
    if (links.length === 0) return {}
    const threads = new Map(ctx.hydrateBlocks(await ctx.db.getAll<Record<string, unknown>>(
      SELECT_LIVE_BLOCKS_BY_ID_SQL, [JSON.stringify([...new Set(links.map(link => link.thread_id))])],
    )).map(thread => [thread.id, thread]))

    const byBlock: Record<string, CommentLink[]> = {}
    for (const {id, thread_id: threadId, target_id: targetId} of links) {
      const thread = threads.get(threadId)
      if (!thread || !threadIsOpen(thread) || threadTargetIdOf(thread) === targetId) continue
      (byBlock[targetId!] ??= []).push({commentId: id, threadId})
    }
    return byBlock
  },
})

declare module '@/data/api' {
  interface QueryRegistry {
    [THREAD_IDS_FOR_BLOCK_QUERY]: typeof threadIdsForBlockQuery
    [COMMENT_LINKS_QUERY]: typeof commentLinksQuery
  }
}

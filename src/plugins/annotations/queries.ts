import {z} from 'zod'
import {defineQuery, type BlockData, type Query, type Schema} from '@/data/api'
import {
  TYPED_BLOCKS_REFERENCE_FIELD_CHANNEL,
  TYPED_BLOCKS_STRUCTURE_CHANNEL,
  TYPED_BLOCKS_TYPE_CHANNEL,
  typedBlocksReferenceFieldKey,
  typedBlocksStructureKey,
  typedBlocksTypeKey,
} from '@/data/invalidation'
import {SELECT_LIVE_BLOCKS_BY_ID_SQL} from '@/data/internals/blockReads'
import {backlinkSourceIds} from '@/plugins/backlinks/sourceBatch.js'
import {commentSources} from './commentSourceBatch.ts'
import {annotationTargetProp, THREAD_TYPE, threadIsOpen, threadTargetIdOf} from './schema.ts'
import {commentThreadOf} from './threads.ts'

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

export const COMMENT_LINKS_FOR_BLOCK_QUERY = 'annotations.commentLinksForBlock'

/** A comment, in an open thread, that links a block. */
export interface CommentLink {
  commentId: string
  threadId: string
}

const commentLinksSchema: Schema<CommentLink[]> = {parse: input => input as CommentLink[]}

const newestFirst = (a: BlockData, b: BlockData): number =>
  b.createdAt - a.createdAt || (a.id < b.id ? -1 : 1)

/** The comments in open threads that link `id` (`linkedBlockIds`), newest
 *  first, except those in `id`'s own threads, which its comment pill already
 *  shows.
 *
 *  `commentSources` finds the linking blocks under a thread; only those are
 *  loaded, and each one's thread comes from its `core.ancestors`, which keeps
 *  the walk's invalidation (a root resolved, a comment above it edited into a
 *  property row). Every other linking block is watched only for what could
 *  put it under a thread: it or a block above it moving, being deleted or
 *  coming back, or a block above it becoming a thread root. */
export const commentLinksForBlockQuery: Query<{workspaceId: string; id: string}, CommentLink[]> =
  defineQuery<{workspaceId: string; id: string}, CommentLink[]>({
  name: COMMENT_LINKS_FOR_BLOCK_QUERY,
  argsSchema: z.object({workspaceId: z.string(), id: z.string()}),
  resultSchema: commentLinksSchema,
  resolve: async ({workspaceId, id}, ctx) => {
    if (!workspaceId || !id) return []
    ctx.depend({
      kind: 'plugin', channel: TYPED_BLOCKS_REFERENCE_FIELD_CHANNEL, key: typedBlocksReferenceFieldKey(workspaceId, id, ''),
    })
    ctx.depend({kind: 'plugin', channel: TYPED_BLOCKS_TYPE_CHANNEL, key: typedBlocksTypeKey(workspaceId, THREAD_TYPE)})
    const {underThread, walked} = await commentSources(ctx.db, workspaceId, id)
    for (const walkedId of walked) {
      ctx.depend({
        kind: 'plugin', channel: TYPED_BLOCKS_STRUCTURE_CHANNEL, key: typedBlocksStructureKey(workspaceId, walkedId),
      })
    }
    if (underThread.length === 0) return []
    const sources = ctx.hydrateBlocks(await ctx.db.getAll<Record<string, unknown>>(
      SELECT_LIVE_BLOCKS_BY_ID_SQL, [JSON.stringify(underThread)],
    )).sort(newestFirst)
    const links = await Promise.all(sources.map(async source => {
      const {ancestors} = await ctx.run('core.ancestors', {id: source.id})
      const thread = commentThreadOf(source, ancestors)
      return thread && threadIsOpen(thread) && threadTargetIdOf(thread) !== id
        ? {commentId: source.id, threadId: thread.id}
        : null
    }))
    return links.filter((link): link is CommentLink => link !== null)
  },
})

declare module '@/data/api' {
  interface QueryRegistry {
    [THREAD_IDS_FOR_BLOCK_QUERY]: typeof threadIdsForBlockQuery
    [COMMENT_LINKS_FOR_BLOCK_QUERY]: typeof commentLinksForBlockQuery
  }
}

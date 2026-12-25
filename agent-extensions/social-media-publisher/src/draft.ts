import {blocksToHtml} from './markdownHtml'
import {BLOCK_REF_REGEX, processBlocks} from './textProcessing'
import type {Draft, PostBlock} from './types'

/** Replaces each block reference with the text of the block it names, and lists
 *  the ones it cannot.
 *
 *  Only a live block of `workspaceId`, the draft's own workspace, resolves. A
 *  co-editor can write any id into a draft, and the publisher's other
 *  workspaces are on the same device. */
export const quoteReferences = async (
  repo: any,
  workspaceId: string | undefined,
  content: string,
): Promise<{content: string; unresolved: Set<string>}> => {
  const quoted = new Map<string, string>()
  const unresolved = new Set<string>()
  for (const [reference, id] of content.matchAll(BLOCK_REF_REGEX)) {
    const target = await repo.block(id).load()
    if (target && target.workspaceId === workspaceId) quoted.set(reference, target.content)
    else unresolved.add(reference)
  }
  return {
    content: content.replace(BLOCK_REF_REGEX, reference => quoted.get(reference) ?? reference),
    unresolved,
  }
}

/** Reads the graph once and builds everything a publish can send, so what the
 *  dialog shows is what gets posted. Nothing after this step sees the repo. */
export const loadDraft = async (repo: any, blockId: string): Promise<Draft> => {
  const draft = await repo.block(blockId).load()
  if (!draft) throw new Error('This draft no longer exists')
  const children: Array<{id: string; content: string}> =
    await repo.query.children({id: blockId, propertyChildren: 'none'}).load()

  const errors: string[] = []
  const blocks: PostBlock[] = []
  for (const [index, child] of children.entries()) {
    const {content, unresolved} = await quoteReferences(repo, draft.workspaceId, child.content)
    blocks.push({id: child.id, content})
    errors.push(...Array.from(unresolved, reference =>
      `Post ${index + 1} quotes ${reference}, which is not a block in this workspace`))
  }
  return {posts: processBlocks(blocks), lessWrongHtml: await blocksToHtml(blocks), errors}
}

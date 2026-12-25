import {blocksToHtml} from './markdownHtml'
import {BLOCK_REF_REGEX, processBlockText, type QuoteReader} from './textProcessing'
import type {Draft, PostBlock, ProcessedBlock} from './types'

/** Every read of a block a draft quotes, however deep, goes through this.
 *
 *  Only a live block of `workspaceId`, the draft's own workspace, is read. A
 *  co-editor can write any id into a draft, and the publisher's other
 *  workspaces are on the same device. */
export const quotesFrom = (repo: any, workspaceId: string | undefined): QuoteReader =>
  async id => {
    const target = await repo.block(id).load()
    return target && target.workspaceId === workspaceId ? target.content : null
  }

/** The markdown with each block reference replaced by the text of its block. */
const quoteReferences = async (content: string, quote: QuoteReader): Promise<string> => {
  const quoted = new Map<string, string | null>()
  for (const [reference, id] of content.matchAll(BLOCK_REF_REGEX)) {
    quoted.set(reference, await quote(id))
  }
  return content.replace(BLOCK_REF_REGEX, reference => quoted.get(reference) ?? reference)
}

/** Reads the graph once and builds everything a publish can send, so what the
 *  dialog shows is what gets posted. Nothing after this step sees the repo. */
export const loadDraft = async (repo: any, blockId: string): Promise<Draft> => {
  const draft = await repo.block(blockId).load()
  if (!draft) throw new Error('This draft no longer exists')
  const children: Array<{id: string; content: string}> =
    await repo.query.children({id: blockId, propertyChildren: 'none'}).load()
  const read = quotesFrom(repo, draft.workspaceId)

  const errors: string[] = []
  const posts: ProcessedBlock[] = []
  const lessWrongBlocks: PostBlock[] = []
  for (const [index, {id, content}] of children.entries()) {
    const unresolved = new Set<string>()
    const quote: QuoteReader = async target => {
      const text = await read(target)
      if (text === null) unresolved.add(target)
      return text
    }
    posts.push({id, ...await processBlockText(content, quote)})
    lessWrongBlocks.push({id, content: await quoteReferences(content, quote)})
    errors.push(...Array.from(unresolved, target =>
      `Post ${index + 1} quotes ((${target})), which is not a block in this workspace`))
  }
  return {posts, lessWrongHtml: await blocksToHtml(lessWrongBlocks), errors}
}

import type {BlockResolveContext} from '@/extensions/blockInteraction.js'
import {THREAD_TYPE} from './schema.ts'

export const COMMENT_CARD_KEY = 'annotations.commentCard'

/** Nested surfaces inherit the card marker but have their own scope. */
export const inCard = (context: Record<string, unknown> | undefined): boolean =>
  typeof context?.[COMMENT_CARD_KEY] === 'string' && context[COMMENT_CARD_KEY] === context.renderScopeId &&
  context.isBreadcrumb !== true

/** Property fields and their values belong to the comment they describe. */
export const isCommentCardRow = ({block, blockContext, repo, types}: BlockResolveContext): boolean => {
  if (!inCard(blockContext) || types.includes(THREAD_TYPE)) return false
  const row = block.peek()
  return !!row && !row.isFieldForm && (!row.parentId || !repo.block(row.parentId).peek()?.isFieldForm)
}

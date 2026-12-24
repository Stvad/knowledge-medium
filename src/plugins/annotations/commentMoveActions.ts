import {GitBranch, MoveRight} from 'lucide-react'
import {Block} from '@/data/block'
import {flushPendingEditorContent} from '@/data/pendingEditorContent.js'
import type {ShortcutActivationContribution} from '@/extensions/blockInteraction.js'
import type {ActionConfig, ActionContextConfig, BlockShortcutDependencies} from '@/shortcuts/types.js'
import {reportFailure} from './actions.ts'
import {isCommentCardRow} from './commentCard.ts'
import {goToComment} from './commentLinks.ts'
import {pickCommentTarget} from './commentTargetPicker.tsx'
import {moveToOwnThread} from './threads.ts'

export const COMMENT_MOVE_CONTEXT = 'annotations.comment-card'
export const OWN_THREAD_ACTION_ID = 'annotations.moveToOwnThread'
export const RETARGET_COMMENT_ACTION_ID = 'annotations.retargetComment'

export interface CommentMoveDependencies extends BlockShortcutDependencies {
  panelId?: string
}

export const commentMoveContext: ActionContextConfig = {
  type: COMMENT_MOVE_CONTEXT,
  displayName: 'Comment card',
  validateDependencies: (deps): deps is CommentMoveDependencies => {
    const candidate = deps as Partial<CommentMoveDependencies> | null
    return candidate?.block instanceof Block && candidate.uiStateBlock instanceof Block &&
      (candidate.panelId === undefined || typeof candidate.panelId === 'string')
  },
}

export const commentMoveActivation: ShortcutActivationContribution = context => {
  if (context.surface !== 'block' || !context.inFocus || context.isSelected || !isCommentCardRow(context)) return null
  const {panelId} = context.blockContext ?? {}
  return [{context: COMMENT_MOVE_CONTEXT, dependencies: {block: context.block, panelId}}]
}

const writableComment = ({block}: CommentMoveDependencies): boolean => !block.repo.isReadOnly

const moveComment = async ({block, panelId}: CommentMoveDependencies, retarget: boolean): Promise<void> => {
  if (block.repo.isReadOnly) return
  flushPendingEditorContent()
  const targetId = retarget ? await pickCommentTarget(block) : undefined
  if (targetId === null) return
  await moveToOwnThread(block.repo, {commentId: block.id, targetId})
  if (panelId) await goToComment(block.repo, panelId, block.id)
}

export const commentMoveActions: readonly ActionConfig[] = [
  {
    id: OWN_THREAD_ACTION_ID,
    description: 'Move comment to its own thread',
    context: COMMENT_MOVE_CONTEXT,
    icon: GitBranch,
    defaultBinding: {keys: 'Control+Shift+Semicolon', eventOptions: {preventDefault: true}},
    isVisible: writableComment,
    canDispatch: writableComment,
    handler: (deps: CommentMoveDependencies) => moveComment(deps, false).catch(reportFailure),
  },
  {
    id: RETARGET_COMMENT_ACTION_ID,
    description: 'Retarget comment',
    context: COMMENT_MOVE_CONTEXT,
    icon: MoveRight,
    isVisible: writableComment,
    canDispatch: writableComment,
    handler: (deps: CommentMoveDependencies) => moveComment(deps, true).catch(reportFailure),
  },
]

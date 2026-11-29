import type {Block} from '@/data/block'
import type {Repo} from '@/data/repo'
import {BlockSearchPicker} from '@/components/BlockSearchPicker.tsx'
import {openDialog, type DialogContextProps} from '@/utils/dialogs.js'
import {firstLine} from '@/utils/string.js'
import {ownThreadTargets} from './threads.ts'

interface CommentTargetPickerProps {
  workspaceId: string
  suggested: {blockId: string; content: string}[]
  /** The comment and its replies: a thread on any of them is refused. */
  exclude: string[]
}

const CommentTargetPicker = ({workspaceId, suggested, exclude, resolve, cancel}: DialogContextProps<string> & CommentTargetPickerProps) =>
  <BlockSearchPicker
    title="Retarget comment"
    description="Move this comment and its replies to a new thread on the block you pick. An embed stays here."
    placeholder="Find the block it is about…"
    workspaceId={workspaceId}
    excludeBlockIds={exclude}
    suggestions={{heading: 'Linked in this comment', blocks: suggested}}
    onSelect={resolve}
    onCancel={cancel}
  />

const excerptOf = async (repo: Repo, id: string): Promise<string> => firstLine((await repo.load(id))?.content ?? '')

export const pickCommentTarget = async (comment: Block): Promise<string | null> => {
  const repo = comment.repo
  const [targets, subtree] = await Promise.all([
    ownThreadTargets(repo, comment.id),
    repo.query.subtree({id: comment.id, propertyChildren: 'all'}).load(),
  ])
  const suggested = await Promise.all(targets.map(async blockId => ({blockId, content: await excerptOf(repo, blockId)})))
  // The dialog hands focus back on close, which would make the card the
  // comment is leaving the active one again.
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
  return openDialog(CommentTargetPicker, {
    workspaceId: comment.peek()?.workspaceId ?? '',
    suggested,
    exclude: subtree.map(row => row.id),
  })
}

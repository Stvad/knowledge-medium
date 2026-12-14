import {useRef} from 'react'
import type {Block} from '@/data/block'
import type {Repo} from '@/data/repo'
import {BlockSearchPicker} from '@/components/BlockSearchPicker.tsx'
import {withEditModeKeepalive} from '@/components/editModeKeepalive.js'
import {openDialog, type DialogContextProps} from '@/utils/dialogs.js'
import {firstLine} from '@/utils/string.js'
import {ownThreadTargets} from './threads.ts'

interface CommentTargetPickerProps {
  workspaceId: string
  suggested: {blockId: string; content: string}[]
  /** The comment and its replies: a thread on any of them is refused. */
  exclude: string[]
  returnFocus?: HTMLElement
}

const CommentTargetPicker = ({workspaceId, suggested, exclude, returnFocus, resolve, cancel}: DialogContextProps<string> & CommentTargetPickerProps) => {
  const accepted = useRef(false)
  return <BlockSearchPicker
    title="Retarget comment"
    description="Move this comment and its replies to a new thread on the block you pick. An embed stays here."
    placeholder="Find the block it is about…"
    workspaceId={workspaceId}
    excludeBlockIds={exclude}
    suggestions={{heading: 'Linked in this comment', blocks: suggested}}
    onSelect={targetId => {
      accepted.current = true
      resolve(targetId)
    }}
    onCancel={cancel}
    onCloseAutoFocus={event => {
      if (accepted.current || !returnFocus?.isConnected) return
      event.preventDefault()
      returnFocus.focus({preventScroll: true})
    }}
  />
}

const excerptOf = async (repo: Repo, id: string): Promise<string> => firstLine((await repo.load(id))?.content ?? '')

export const pickCommentTarget = async (comment: Block): Promise<string | null> => {
  const repo = comment.repo
  const activeElement = document.activeElement
  const [targets, subtree] = await Promise.all([
    ownThreadTargets(repo, comment.id),
    repo.query.subtree({id: comment.id, propertyChildren: 'all'}).load(),
  ])
  const suggested = await Promise.all(targets.map(async blockId => ({blockId, content: await excerptOf(repo, blockId)})))
  return withEditModeKeepalive('yield-focus', () => openDialog(CommentTargetPicker, {
    workspaceId: comment.peek()?.workspaceId ?? '',
    suggested,
    exclude: subtree.map(row => row.id),
    returnFocus: activeElement instanceof HTMLElement ? activeElement : undefined,
  }))
}

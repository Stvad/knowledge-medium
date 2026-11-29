import {ChangeScope} from '@/data/api'
import {keybindingOverridesFacet} from '@/shortcuts/keybindingOverrides.js'
import {orderKeysForInsert} from '@/data/mutators'
import {isCollapsedProp, topLevelBlockIdProp} from '@/data/properties'
import {userPageBlockId} from '@/data/stateBlocks'
import {captureMediaFromFiles} from '@/plugins/attachments/assetUpload'
import {createContributor, ensureHumanContributor} from '@/plugins/contributors/profiles'
import {attributionCreatorsProp, contributorPictureProp} from '@/plugins/contributors/schema'
import {applyTheme} from '@/plugins/theme-toggle/theme'
import {DEFAULT_THEME_ID_DARK, DEFAULT_THEME_ID_LIGHT} from '@/themeBootDefaults'
import {captureAnchor} from '../anchor'
import {COMMENT_MOVE_CONTEXT, RETARGET_COMMENT_ACTION_ID} from '../commentMoveActions'
import {annotationMarginOpenProp} from '../marginSchema'
import {createThread, moveToOwnThread, setThreadStatus} from '../threads'

const ROW_COUNT = 72
const COMMENT_GROUP_ROW = 3
const DEEP_REPLY_TEXT = 'This nested reply finishes the closed discussion.'

declare global {
  interface Window {
    marginFixtureChildList: {requested: boolean; release: () => void; firstPlacedText?: string}
  }
}

export const holdChildList = (id: string) => {
  const repo = window.__omniliner?.repo
  if (!repo) throw new Error('The local workspace has no repository')
  const list = repo.query.childIds({id, hydrate: true, propertyChildren: 'none'})
  if (list.status() !== 'idle') throw new Error('The delayed child list must start cold')
  const load = list.load
  let release = () => {}
  const blocked = new Promise<void>(resolve => { release = resolve })
  const gate = {
    requested: false,
    release: () => {
      list.load = load
      release()
    },
  }
  window.marginFixtureChildList = gate
  list.load = async () => {
    gate.requested = true
    await blocked
    return load.call(list)
  }
}

export async function seedMarginFixture() {
  const repo = window.__omniliner?.repo
  const workspaceId = repo?.activeWorkspaceId
  const panelId = document.querySelector<HTMLElement>('[data-panel-active="true"]')?.dataset.panelId
  if (!repo || !workspaceId || !panelId) throw new Error('The local workspace has no active panel')
  const panel = repo.block(panelId)
  const rootId = panel.peekProperty(topLevelBlockIdProp)
  if (!rootId) throw new Error('The active panel has no top-level block')

  const rows = await repo.tx(async tx => {
    const keys = await orderKeysForInsert(tx, rootId, workspaceId, {kind: 'last'}, ROW_COUNT)
    const children = keys.map((orderKey, index) => ({
      workspaceId, parentId: rootId, orderKey,
      content: `Outline row ${index + 1} with alpha, beta, and gamma.`,
    }))
    const ids = await tx.createMany(children)
    return ids.map((id, index) => ({id, content: children[index].content}))
  }, {scope: ChangeScope.BlockDefault, description: 'seed comments margin outline'})

  const threadAt = async (index: number, comment: string, quote?: string) => {
    const {id, content} = rows[index]
    const start = quote ? content.indexOf(quote) : -1
    const anchor = quote ? captureAnchor(content, start, start + quote.length) : null
    const {threadId, commentId} = await createThread(repo, {targetId: id, anchor, comment}).catch(cause => {
      throw new Error(`Could not attach a fixture comment to outline row ${index + 1}. ${String(cause)}`, {cause})
    })
    if (!commentId) throw new Error(`The fixture thread on outline row ${index + 1} has no comment`)
    return {threadId, targetId: id, commentId}
  }

  const first = await threadAt(COMMENT_GROUP_ROW, 'First card in a dense group.')
  const displaced = await threadAt(COMMENT_GROUP_ROW, 'Second card in a dense group.', 'alpha')
  await threadAt(COMMENT_GROUP_ROW, 'Third card in a dense group.', 'beta')
  const closed = await threadAt(COMMENT_GROUP_ROW, 'A closed discussion on the same source.', 'gamma')
  const reply = await repo.mutate.createChild({parentId: closed.commentId, content: 'Reply to the closed discussion.'})
  await repo.mutate.createChild({parentId: reply, content: DEEP_REPLY_TEXT})
  await setThreadStatus(repo, closed.threadId, 'resolved')
  await threadAt(COMMENT_GROUP_ROW + 1, 'Comment on the next outline row.')
  const tall = await threadAt(11, Array.from({length: 48}, (_, line) =>
    `Review paragraph ${line + 1}. The sample outline explains the sequence and gives each decision context.`
  ).join('\n\n'))
  const reveal = await threadAt(16, 'Comment following the long discussion.')
  const sparse = await threadAt(60, 'Comment after a run of unannotated outline rows.')
  await threadAt(ROW_COUNT - 1, 'First discussion on the last row.')
  await threadAt(ROW_COUNT - 1, 'Second discussion on the last row.', 'alpha')
  const last = await threadAt(ROW_COUNT - 1, 'Last discussion on the last row.', 'beta')

  await panel.set(annotationMarginOpenProp, true)
  return {first, displaced, closed: {...closed, reply, deepReplyText: DEEP_REPLY_TEXT}, tall, reveal, sparse, last, rowCount: ROW_COUNT}
}

export async function seedAuthorStamps(parentId: string) {
  const repo = window.__omniliner?.repo
  const workspaceId = repo?.activeWorkspaceId
  if (!repo || !workspaceId) throw new Error('The local workspace has no repository')

  const peerId = await repo.tx(tx => ensureHumanContributor(
    tx, workspaceId, {id: 'fixture-peer', name: 'Peer Reviewer'}, repo.snapshotTypeRegistries(),
  ), {scope: ChangeScope.BlockDefault, description: 'seed peer contributor'})
  const agent = await createContributor(repo, workspaceId, {name: 'Review Bot', kind: 'automation'})
  const peerReply = await repo.mutate.createChild({parentId, content: 'Feedback from a peer.'})
  await repo.block(peerReply).set(attributionCreatorsProp, [peerId])
  await repo.withTxContext({contributorId: agent.id, contributorSource: 'agent'}).mutate.createChild({
    parentId: peerReply, content: 'A follow-up from automation.',
  })
  return {peerId, agentId: agent.id, selfId: userPageBlockId(workspaceId, repo.user.id)}
}

export async function moveFixtureCommentUnderCollapsedBlock(commentId: string, parentId: string) {
  const repo = window.__omniliner?.repo
  if (!repo) throw new Error('The local workspace has no repository')
  const targetId = await repo.mutate.createChild({parentId, content: 'Hidden comment target'})
  await repo.block(parentId).set(isCollapsedProp, true)
  const threadId = await moveToOwnThread(repo, {commentId, targetId})
  return {targetId, threadId}
}

export function setRetargetShortcut() {
  window.__omniliner?.repo?.facetRuntime?.setRuntimeContributions(keybindingOverridesFacet, 'margin-test', [{
    actionId: RETARGET_COMMENT_ACTION_ID,
    context: COMMENT_MOVE_CONTEXT,
    binding: {keys: 'Control+F9'},
    source: 'margin-test',
  }])
}

export async function setFixtureAuthorPicture(profileId: string, present: boolean) {
  const repo = window.__omniliner?.repo
  const workspaceId = repo?.activeWorkspaceId
  if (!repo || !workspaceId) throw new Error('The local workspace has no repository')

  let assetId: string | undefined
  if (present) {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 8
    const context = canvas.getContext('2d')
    if (!context) throw new Error('The fixture could not draw the profile picture')
    context.fillStyle = '#6495ed'
    context.fillRect(0, 0, 8, 8)
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve))
    if (!blob) throw new Error('The fixture could not encode the profile picture')
    const [captured] = await captureMediaFromFiles(repo, workspaceId, [new File([blob], 'profile.png', {type: blob.type})])
    if (!captured?.ok) throw new Error(`Could not capture the profile picture: ${captured?.reason}`)
    assetId = captured.assetBlockId
  }
  await repo.block(profileId).set(contributorPictureProp, assetId)
}

export function applyFixtureTheme(dark: boolean) {
  applyTheme(dark ? DEFAULT_THEME_ID_DARK : DEFAULT_THEME_ID_LIGHT)
}

// @vitest-environment node
import {afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi} from 'vitest'
import {ChangeScope, type User} from '@/data/api'
import {PAGE_TYPE} from '@/data/blockTypes'
import {isCollapsedProp, peekFocusedBlockLocation, typesProp} from '@/data/properties'
import type {Repo} from '@/data/repo'
import {getLayoutSessionBlock, getUIStateBlock} from '@/data/stateBlocks'
import {createTestDb, resetTestDb, type TestDb} from '@/data/test/createTestDb'
import {createTestRepo, childrenOf} from '@/data/test/createTestRepo'
import {invalidationRulesFacet} from '@/data/facets'
import {applySyncInvalidation} from '@/data/internals/syncObserver/invalidate'
import {referencesDataExtension} from '@/plugins/references/dataExtension.js'
import {__resetLayoutSessionIdForTesting} from '@/utils/layoutSessionId'
import {navigate, type NavigatePanelInput} from '@/utils/navigation'
import {panelBlockIds} from '@/utils/panelLayoutProjection'
import {panelRenderScopeId} from '@/utils/renderScope'
import {goToComment} from './commentLinks'
import {contributorsDataExtension} from '@/plugins/contributors/dataExtension'
import {attributionCreatorsProp} from '@/plugins/contributors/schema'
import {annotationsPlugin} from './index'
import {COMMENT_LINKS_QUERY, type CommentLink} from './queries'
import {THREAD_TYPE} from './schema'
import {createThread, moveToOwnThread, setThreadStatus} from './threads'
import {cardRenderScopeId} from './uiStore'

const WS = 'ws'
const USER: User = {id: 'alex', name: 'Alex'}
const opts = {scope: ChangeScope.BlockDefault}

let db: TestDb
let repo: Repo
beforeAll(async () => { db = await createTestDb() })
afterAll(async () => { await db.cleanup() })

/** page › section (collapsed) › point; elsewhere is another page. */
beforeEach(async () => {
  __resetLayoutSessionIdForTesting()
  await resetTestDb(db.db)
  repo = createTestRepo({db: db.db, user: USER, extensions: [referencesDataExtension, contributorsDataExtension, annotationsPlugin]}).repo
  repo.setActiveWorkspaceId(WS)
  await repo.tx(async tx => {
    await tx.create({id: 'page', workspaceId: WS, parentId: null, orderKey: 'a0', content: 'Draft',
      properties: {[typesProp.name]: [PAGE_TYPE]}})
    await tx.create({id: 'section', workspaceId: WS, parentId: 'page', orderKey: 'a0', content: 'Section',
      properties: {[isCollapsedProp.name]: true}})
    await tx.create({id: 'point', workspaceId: WS, parentId: 'section', orderKey: 'a0', content: 'A point'})
    await tx.create({id: 'elsewhere', workspaceId: WS, parentId: null, orderKey: 'a1', content: 'Elsewhere',
      properties: {[typesProp.name]: [PAGE_TYPE]}})
  }, opts)
})

const shownPanel = async () => {
  const uiState = await getUIStateBlock(repo, WS, USER, {})
  const [panel] = await childrenOf(repo, (await getLayoutSessionBlock(uiState, repo.activeLayoutSessionId)).id)
  return panel.id
}

const shownBlocks = async () => {
  const uiState = await getUIStateBlock(repo, WS, USER, {})
  return panelBlockIds(await childrenOf(repo, (await getLayoutSessionBlock(uiState, repo.activeLayoutSessionId)).id))
}

/** The page open in the main panel, with a thread on it, and a click aimed
 *  at `blockId` from inside that thread's card. */
const clickFromCard = async (blockId: string, overrides: Partial<NavigatePanelInput> = {}) => {
  await navigate(repo, {blockId: 'page', target: 'main'})
  const panelId = await shownPanel()
  const {threadId} = await createThread(repo, {targetId: 'page', anchor: null, comment: 'See the point'})
  const card = cardRenderScopeId('margin', panelRenderScopeId(panelId, 'page'), threadId)
  const result = await navigate(repo, {
    blockId, target: 'panel', panelId, origin: 'follow-link', sourceRenderScopeId: card, ...overrides,
  })
  const panel = repo.block(panelId)
  await panel.load()
  return {panelId, result, focused: peekFocusedBlockLocation(panel)}
}

describe('a link in a comment', () => {
  it('to a block of the page shown keeps the page, revealing and focusing the block in it', async () => {
    const {panelId, result, focused} = await clickFromCard('point')

    expect(await shownBlocks()).toEqual(['page'])
    expect(result).toMatchObject({panelId, blockId: 'point'})
    expect(focused).toEqual({blockId: 'point', renderScopeId: panelRenderScopeId(panelId, 'page')})
    expect((await repo.load('section'))!.properties[isCollapsedProp.name]).toBe(false)
  })

  it('to a block on another page navigates to it', async () => {
    await clickFromCard('elsewhere')
    expect(await shownBlocks()).toEqual(['elsewhere'])
  })

  it('to the page itself navigates as before', async () => {
    const {focused} = await clickFromCard('page')
    expect(await shownBlocks()).toEqual(['page'])
    expect(focused?.blockId).not.toBe('point')
  })

  it('a zoom from a bullet is not a link click', async () => {
    await clickFromCard('point', {origin: 'zoom'})
    expect(await shownBlocks()).toEqual(['point'])
  })
})

describe('a link outside a comment', () => {
  it('navigates to the block', async () => {
    await navigate(repo, {blockId: 'page', target: 'main'})
    const panelId = await shownPanel()
    await navigate(repo, {
      blockId: 'point', target: 'panel', panelId, origin: 'follow-link',
      sourceRenderScopeId: panelRenderScopeId(panelId, 'page'),
    })
    expect(await shownBlocks()).toEqual(['point'])
  })
})

describe('the comments that link a block', () => {
  /** Block links parse only a uuid. */
  const LINKED = '6d1f3e0a-2b7c-4c1e-9a55-0f1d2c3b4a59'
  const link = `[the point](((${LINKED})))`

  beforeEach(async () => {
    await repo.tx(tx => tx.create({id: LINKED, workspaceId: WS, parentId: 'page', orderKey: 'a1', content: 'Linked'}), opts)
  })

  const linksOf = async () => (await repo.query[COMMENT_LINKS_QUERY]({workspaceId: WS}).load())[LINKED] ?? []

  it('are the comments, replies included, of open threads elsewhere', async () => {
    const onPage = await createThread(repo, {targetId: 'page', anchor: null, comment: 'Overall'})
    const reply = await repo.mutate.createChild({parentId: onPage.commentId!, content: `See ${link}`})
    const first = await createThread(repo, {targetId: 'point', anchor: null, comment: `Like ${link}`})
    const resolved = await createThread(repo, {targetId: 'point', anchor: null, comment: `Also ${link}`})
    await setThreadStatus(repo, resolved.threadId, 'resolved')
    await createThread(repo, {targetId: LINKED, anchor: null, comment: `This, ${link}`})
    await repo.mutate.createChild({parentId: 'page', content: `Not a comment: ${link}`})

    // Credit is a property edge, not a link.
    const credited = await repo.mutate.createChild({parentId: first.commentId!, content: 'plain words'})
    await repo.tx(tx => tx.setProperty(credited, attributionCreatorsProp, [LINKED]), opts)
    // The precondition: the credit is an edge to the block before the query runs.
    await vi.waitFor(async () => expect(await db.db.getAll(
      'SELECT 1 FROM block_references WHERE source_id = ? AND target_id = ?', [credited, LINKED],
    )).toHaveLength(1))

    await vi.waitFor(async () => expect(await linksOf()).toHaveLength(2))
    expect(new Set(await linksOf())).toEqual(new Set([
      {commentId: reply, threadId: onPage.threadId},
      {commentId: first.commentId, threadId: first.threadId},
    ]))
  })
})

describe('goToComment', () => {
  const focusIn = async (panelId: string) => {
    const panel = repo.block(panelId)
    await panel.load()
    return peekFocusedBlockLocation(panel)
  }

  it('shows a comment of a thread on the page in its card, keeping the page', async () => {
    await navigate(repo, {blockId: 'page', target: 'main'})
    const panelId = await shownPanel()
    const {threadId, commentId} = await createThread(repo, {targetId: 'point', anchor: null, comment: 'Hm'})

    await goToComment(repo, panelId, commentId!)

    expect(await shownBlocks()).toEqual(['page'])
    expect((await repo.load('section'))!.properties[isCollapsedProp.name]).toBe(false)
    expect(await focusIn(panelId)).toEqual({
      blockId: commentId,
      renderScopeId: cardRenderScopeId('comments', panelRenderScopeId(panelId, 'page'), threadId),
    })
  })

  it('navigates to a comment of a thread on another page', async () => {
    await navigate(repo, {blockId: 'page', target: 'main'})
    const panelId = await shownPanel()
    const {commentId} = await createThread(repo, {targetId: 'elsewhere', anchor: null, comment: 'Hm'})

    await goToComment(repo, panelId, commentId!)

    expect(await shownBlocks()).toEqual(['elsewhere'])
  })
})

describe('the comments that link a block, as threads change', () => {
  const LINKED = '6d1f3e0a-2b7c-4c1e-9a55-0f1d2c3b4a59'

  beforeEach(async () => {
    await repo.tx(tx => tx.create({id: LINKED, workspaceId: WS, parentId: 'page', orderKey: 'a1', content: 'Linked'}), opts)
  })

  const link = `[it](((${LINKED})))`
  const create = (id: string, parentId: string | null, content = id, properties = {}) =>
    repo.tx(tx => tx.create({id, workspaceId: WS, parentId, orderKey: 'a0', content, properties}), opts)
  const threadOn = async (targetId = 'point', comment = 'A comment') => {
    const {threadId, commentId} = await createThread(repo, {targetId, anchor: null, comment})
    return {threadId, commentId: commentId!}
  }

  /** The pill's answer, kept current by its subscription alone. */
  const watch = async () => {
    const handle = repo.query[COMMENT_LINKS_QUERY]({workspaceId: WS})
    let shown: readonly CommentLink[] = []
    onTestFinished(handle.subscribe(value => { shown = value[LINKED] ?? [] }))
    shown = (await handle.loadFresh())[LINKED] ?? []
    return {
      shows: async (links: CommentLink[]) => {
        await vi.waitFor(() => expect(shown).toEqual(links))
        // A load still in flight re-runs on ANY write, which would hide a
        // missing dependency from the next step.
        await handle.loadFresh()
        expect(shown).toEqual(links)
      },
      shown: () => shown,
    }
  }

  it('follows a reply whose parent comment moves to an open thread', async () => {
    const resolved = await threadOn()
    const reply = await repo.mutate.createChild({parentId: resolved.commentId, content: `See ${link}`})
    await repo.mutate.createChild({parentId: resolved.threadId, content: 'Another'})
    await setThreadStatus(repo, resolved.threadId, 'resolved')
    const pill = await watch()
    expect(pill.shown()).toEqual([])

    const moved = await moveToOwnThread(repo, {commentId: resolved.commentId, targetId: 'elsewhere'})

    await pill.shows([{commentId: reply, threadId: moved}])
  })

  it('follows a block, or one above it, into a thread and out again', async () => {
    const {threadId, commentId} = await threadOn()
    await create('above', 'page')
    await create('source', 'above', `See ${link}`)
    const pill = await watch()
    expect(pill.shown()).toEqual([])

    await repo.mutate.move({id: 'source', parentId: commentId, position: {kind: 'last'}})
    await pill.shows([{commentId: 'source', threadId}])
    await repo.mutate.move({id: 'source', parentId: 'above', position: {kind: 'last'}})
    await pill.shows([])
    await repo.mutate.move({id: 'above', parentId: threadId, position: {kind: 'last'}})
    await pill.shows([{commentId: 'source', threadId}])
    await repo.mutate.move({id: 'above', parentId: 'page', position: {kind: 'last'}})
    await pill.shows([])
  })

  it('follows a thread being resolved, reopened, deleted and restored', async () => {
    const {threadId, commentId} = await threadOn('point', `See ${link}`)
    const pill = await watch()
    const links = [{commentId, threadId}]
    await pill.shows(links)

    await setThreadStatus(repo, threadId, 'resolved')
    await pill.shows([])
    await setThreadStatus(repo, threadId, 'open')
    await pill.shows(links)
    await repo.mutate.delete({id: threadId})
    await pill.shows([])
    await repo.undo()
    await pill.shows(links)
  })

  it('lists newest first, leaving out a comment that links itself', async () => {
    const {threadId, commentId} = await threadOn()
    await create('a-older', commentId, `See ${link}`)
    await create('z-newer', commentId, `Also ${link}`)
    await repo.mutate.move({id: LINKED, parentId: commentId, position: {kind: 'last'}})
    await repo.mutate.setContent({id: LINKED, content: `Myself, ${link}`})
    await vi.waitFor(async () => expect(await db.db.getAll(
      'SELECT 1 FROM block_references WHERE source_id = ? AND target_id = ?', [LINKED, LINKED],
    )).toHaveLength(1))
    expect((await watch()).shown()).toEqual([{commentId: 'z-newer', threadId}, {commentId: 'a-older', threadId}])
  })

  it('follows a comment that gains and loses the link, and one that is deleted', async () => {
    const {threadId, commentId} = await threadOn()
    const pill = await watch()
    expect(pill.shown()).toEqual([])

    await repo.mutate.setContent({id: commentId, content: `Now ${link}`})
    await pill.shows([{commentId, threadId}])
    await repo.mutate.setContent({id: commentId, content: 'No link'})
    await pill.shows([])
    const reply = await repo.mutate.createChild({parentId: commentId, content: `See ${link}`})
    await pill.shows([{commentId: reply, threadId}])
    await repo.mutate.delete({id: reply})
    await pill.shows([])
  })

  it('follows a block above it becoming a thread root, the first in the workspace', async () => {
    await create('root', 'elsewhere')
    await create('source', 'root', `See ${link}`)
    const pill = await watch()
    expect(pill.shown()).toEqual([])

    await repo.tx(tx => tx.setProperty('root', typesProp, [THREAD_TYPE]), opts)
    await pill.shows([{commentId: 'source', threadId: 'root'}])
    await repo.tx(tx => tx.setProperty('root', typesProp, []), opts)
    await pill.shows([])
  })

  it('leaves out a comment while its thread is in another workspace', async () => {
    await threadOn()
    const {threadId, commentId} = await threadOn('point', `See ${link}`)
    const moveThread = async (workspaceId: string) => {
      const before = (await repo.load(threadId))!
      const after = {...before, workspaceId}
      await db.db.execute('UPDATE blocks SET workspace_id = ? WHERE id = ?', [workspaceId, threadId])
      applySyncInvalidation(repo.cache, repo.handleStore, new Map([[threadId, {before, after}]]),
        repo.facetRuntime!.read(invalidationRulesFacet))
    }
    const pill = await watch()
    await pill.shows([{commentId, threadId}])
    await moveThread('another-workspace')
    await pill.shows([])
    await moveThread(WS)
    await pill.shows([{commentId, threadId}])
  })

  it('follows a parent that comes back between a comment and its thread', async () => {
    const {threadId, commentId} = await threadOn()
    const reply = await repo.mutate.createChild({parentId: commentId, content: `See ${link}`})
    // Deletes the one block: a tombstone over a live child, as sync can leave.
    await repo.tx(tx => tx.delete(commentId), opts)
    expect((await repo.load(reply))?.deleted).toBe(false)
    const pill = await watch()
    expect(pill.shown()).toEqual([])

    await repo.tx(tx => tx.restore(commentId), opts)
    await pill.shows([{commentId: reply, threadId}])
  })
})

describe('what the comments that link a block cost', () => {
  const LINKED = '6d1f3e0a-2b7c-4c1e-9a55-0f1d2c3b4a59'
  const link = `[it](((${LINKED})))`
  const SOURCES = 5

  beforeEach(async () => {
    await repo.tx(async tx => {
      await tx.create({id: LINKED, workspaceId: WS, parentId: 'page', orderKey: 'a1', content: 'Linked'})
      for (let i = 0; i < SOURCES; i++) {
        await tx.create({id: `source-${i}`, workspaceId: WS, parentId: 'section', orderKey: `b${i}`, content: `${i} ${link}`})
      }
    }, opts)
    await vi.waitFor(async () => expect(await db.db.getAll(
      'SELECT 1 FROM block_references WHERE target_id = ?', [LINKED],
    )).toHaveLength(SOURCES))
  })

  const commentLinks = () => repo.query[COMMENT_LINKS_QUERY]({workspaceId: WS})

  /** Every row the repo's db hands back while `run` resolves. */
  const rowsRead = async (run: () => Promise<unknown>): Promise<Record<string, unknown>[]> => {
    const read = db.db.getAll.bind(db.db) as (...args: unknown[]) => Promise<Record<string, unknown>[]>
    const rows: Record<string, unknown>[] = []
    const spy = vi.spyOn(db.db, 'getAll').mockImplementation((async (...args: unknown[]) => {
      const answer = await read(...args)
      rows.push(...answer)
      return answer
    }) as never)
    try { await run() } finally { spy.mockRestore() }
    return rows
  }

  it('puts a comment in the nearest thread above it, and a thread root in none', async () => {
    const outer = await createThread(repo, {targetId: 'point', anchor: null, comment: 'Outer'})
    const inner = await createThread(repo, {targetId: 'point', anchor: null, comment: `See ${link}`})
    await repo.tx(async tx => {
      await tx.move(inner.threadId, {parentId: outer.commentId, orderKey: 'a0'})
      await tx.update(outer.threadId, {content: `Quoting ${link}`})
    }, opts)
    await vi.waitFor(async () => expect((await commentLinks().loadFresh())[LINKED])
      .toEqual([{commentId: inner.commentId, threadId: inner.threadId}]))
    // The precondition: the outer root's link is there to be left out.
    await vi.waitFor(async () => expect(await db.db.getAll(
      'SELECT 1 FROM block_references WHERE source_id = ? AND target_id = ?', [outer.threadId, LINKED],
    )).toHaveLength(1))
    expect((await commentLinks().loadFresh())[LINKED]).toHaveLength(1)
  })

  it('reads nothing back while the workspace has no thread', async () => {
    expect(await rowsRead(() => commentLinks().load())).toEqual([])
  })

  it('reads the blocks of the threads, not the other blocks that link one', async () => {
    const {threadId, commentId} = await createThread(repo, {targetId: 'point', anchor: null, comment: `See ${link}`})
    await vi.waitFor(async () => {
      const rows = await rowsRead(() => { repo.handleStore.clear(); return commentLinks().load() })
      expect(new Set(rows.map(row => row.id))).toEqual(new Set([threadId, commentId]))
    })
  })

  it('is not woken by an edit to a source that is not a comment, or to a block above one', async () => {
    const {threadId, commentId} = await createThread(repo, {targetId: 'point', anchor: null, comment: `See ${link}`})
    const handle = commentLinks()
    let shown: readonly CommentLink[] = []
    onTestFinished(handle.subscribe(value => { shown = value[LINKED] ?? [] }))
    await handle.load()
    await vi.waitFor(() => expect(shown).toEqual([{commentId, threadId}]))

    const before = repo.handleStore.metrics.loaderInvalidations
    await repo.tx(async tx => {
      await tx.update('source-0', {content: `Edited ${link}`})
      await tx.setProperty('source-1', isCollapsedProp, true)
      await tx.update('section', {content: 'Renamed section'})
    }, opts)
    expect(repo.handleStore.metrics.loaderInvalidations).toBe(before)

    // The same handle still hears a change that matters.
    await setThreadStatus(repo, threadId, 'resolved')
    await vi.waitFor(() => expect(shown).toEqual([]))
  })
})

describe('goToComment in a read-only workspace', () => {
  it('opens a comment hidden under a collapsed comment instead of expanding it', async () => {
    await navigate(repo, {blockId: 'page', target: 'main'})
    const panelId = await shownPanel()
    // On the page itself, which shows: only the comment above the reply hides it.
    const {commentId} = await createThread(repo, {targetId: 'page', anchor: null, comment: 'Parent'})
    const reply = await repo.mutate.createChild({parentId: commentId!, content: 'Reply'})
    await repo.tx(tx => tx.setProperty(commentId!, isCollapsedProp, true), opts)
    repo.setReadOnly(true)
    try {
      await goToComment(repo, panelId, reply)
    } finally {
      repo.setReadOnly(false)
    }
    expect((await repo.load(commentId!))!.properties[isCollapsedProp.name]).toBe(true)
    expect(await shownBlocks()).toEqual([reply])
  })
})

// @vitest-environment node
import {afterAll, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest'
import {ChangeScope} from '@/data/api'
import {PAGE_TYPE} from '@/data/blockTypes'
import {materializePropertySeeds} from '@/data/definitionSeeds'
import {aliasesProp, typesProp} from '@/data/properties'
import type {Repo} from '@/data/repo'
import {createTestDb, resetTestDb, type TestDb} from '@/data/test/createTestDb'
import {createTestRepo} from '@/data/test/createTestRepo'
import {insertWorkspaceRow} from '@/data/test/syncCheckpoint'
import {backlinksDataExtension} from '@/plugins/backlinks/dataExtension.js'
import {BACKLINKS_COUNT_FOR_BLOCK_QUERY} from '@/plugins/backlinks/inline-counts/countQuery.js'
import {BACKLINKS_FOR_BLOCK_QUERY} from '@/plugins/backlinks/query.js'
import {groupedBacklinksDataExtension} from '@/plugins/grouped-backlinks/dataExtension.js'
import {GROUPED_BACKLINKS_FOR_BLOCK_QUERY} from '@/plugins/grouped-backlinks/query.js'
import {referencesDataExtension} from '@/plugins/references/dataExtension.js'
import {contentCopyTypes} from '@/plugins/backlinks/edgeExclusions.js'
import {buildTaggedCandidatesQuery, selectNewCards} from '@/plugins/srs-review/dueQuery.js'
import {captureAnchor} from './anchor'
import {annotationsDataExtension} from './dataExtension'
import {COMMENT_LINKS_QUERY, THREAD_IDS_FOR_BLOCK_QUERY} from './queries'
import {annotationPropertySeeds} from './schema'
import {createThread} from './threads'

const WS = 'ws'
const B = '3f2a9c1d-0000-4000-8000-0000000000b0'
const CLAUDE = '3f2a9c1d-0000-4000-8000-0000000000c1'
const B_TEXT = 'Ask [[claude]] whether Thursday holds'
const opts = {scope: ChangeScope.BlockDefault}

let db: TestDb
let repo: Repo
beforeAll(async () => { db = await createTestDb() })
afterAll(async () => { await db.cleanup() })

interface Graph {
  /** Mentions B in its own text. */
  mention: string
  /** A highlight on B whose quote contains `[[claude]]`. */
  highlight: string
  /** A comment on B whose own text mentions `[[claude]]`. */
  comment: string
}

let graph: Graph
/** How the workspace stores properties: in each block's cell, or as child blocks. */
type PropertyStorage = 'cell' | 'children'
const setUp = async (storage: PropertyStorage) => {
  await resetTestDb(db.db)
  if (storage === 'children') await insertWorkspaceRow(db.db, WS, 'alex')
  repo = createTestRepo({
    db: db.db,
    user: {id: 'alex', name: 'Alex'},
    extensions: [referencesDataExtension, backlinksDataExtension, groupedBacklinksDataExtension, annotationsDataExtension],
  }).repo
  repo.setActiveWorkspaceId(WS)
  // Opening a workspace does this; a value row is recognised through its
  // property's definition block.
  if (storage === 'children') await materializePropertySeeds(repo, WS, annotationPropertySeeds)
  await repo.tx(async tx => {
    await tx.create({id: CLAUDE, workspaceId: WS, parentId: null, orderKey: 'a0', content: 'claude',
      properties: {[typesProp.name]: [PAGE_TYPE], [aliasesProp.name]: ['claude']}})
    await tx.create({id: 'page', workspaceId: WS, parentId: null, orderKey: 'a1', content: 'Project notes',
      properties: {[typesProp.name]: [PAGE_TYPE]}})
    await tx.create({id: B, workspaceId: WS, parentId: 'page', orderKey: 'a0', content: B_TEXT})
    await tx.create({id: 'mention', workspaceId: WS, parentId: 'page', orderKey: 'a1', content: `see ((${B}))`})
  }, opts)
  await repo.awaitProcessors()

  const from = B_TEXT.indexOf('[[claude]]')
  const {threadId: highlight} = await createThread(repo, {
    targetId: B, anchor: captureAnchor(B_TEXT, from, from + '[[claude]] whether'.length),
  })
  const {commentId} = await createThread(repo, {
    targetId: B, anchor: null, comment: '[[claude]] can you check the vendor?',
  })
  await repo.awaitProcessors()
  graph = {mention: 'mention', highlight, comment: commentId!}
}

const exclude = {exclude: [{scope: 'self' as const, id: 'no-such-block'}]}

/** Each route, answering the set of backlink sources of `id`. */
const ROUTES: Record<string, (id: string) => Promise<readonly string[] | number>> = {
  'batch count': id => repo.query[BACKLINKS_COUNT_FOR_BLOCK_QUERY]({workspaceId: WS, id}).load(),
  // The bridge `backlinks` command runs this route, and through it the dispatch
  // daemon's mention sources (packages/agent-cli/src/graph.ts): a highlight
  // quoting [[claude]] gives the daemon no task, a comment saying it does.
  'batch list': id => repo.query[BACKLINKS_FOR_BLOCK_QUERY]({workspaceId: WS, id}).load(),
  'filtered forBlock': id => repo.query[BACKLINKS_FOR_BLOCK_QUERY]({workspaceId: WS, id, filter: exclude}).load(),
  'grouped': async id =>
    (await repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({workspaceId: WS, id}).load()).unfilteredSourceIds,
}

const expectSources = async (route: string, id: string, expected: string[]) => {
  const answer = await ROUTES[route](id)
  if (typeof answer === 'number') expect(answer).toBe(expected.length)
  else expect([...answer].sort()).toEqual([...expected].sort())
}

describe.each<PropertyStorage>(['cell', 'children'])('properties stored in %s', storage => {
  beforeEach(() => setUp(storage))

  describe.each(Object.keys(ROUTES))('backlinks route: %s', route => {
    it('does not count a thread as a backlink of its target', async () => {
      // Both threads hold an annotation:target edge to B; only the mention counts.
      await expectSources(route, B, [graph.mention])
    })

    it('does not count a quoted page as mentioned by the thread, but counts a comment that mentions it', async () => {
      await expectSources(route, CLAUDE, [B, graph.comment])
    })
  })

  describe('raw sources', () => {
    it('still returns every edge, the excluded ones included', async () => {
      const raw = await repo.query[BACKLINKS_FOR_BLOCK_QUERY]({workspaceId: WS, id: CLAUDE, rawSources: true}).load()
      expect(raw).toContain(graph.highlight)
    })
  })

  it('annotations.commentLinks has what a comment links, and nothing a property does', async () => {
    const links = await repo.query[COMMENT_LINKS_QUERY]({workspaceId: WS}).load()
    // Not B, the threads' target, whose value row links it in its text.
    expect(Object.keys(links)).toEqual([CLAUDE])
    expect(links[CLAUDE].map(link => link.commentId)).toEqual([graph.comment])
  })

  describe('annotations.threadIdsForBlock', () => {
    it('answers the threads anchored to a block from the target edge alone', async () => {
      const threads = await repo.query[THREAD_IDS_FOR_BLOCK_QUERY]({workspaceId: WS, id: B}).load()
      const commentThread = (await repo.load(graph.comment))!.parentId!
      expect([...threads].sort()).toEqual([graph.highlight, commentThread].sort())
      expect(await repo.query[THREAD_IDS_FOR_BLOCK_QUERY]({workspaceId: WS, id: CLAUDE}).load()).toEqual([])
      expect(await repo.query[THREAD_IDS_FOR_BLOCK_QUERY]({workspaceId: WS, id: 'mention'}).load()).toEqual([])
    })

    it('re-resolves a mounted handle when a thread is added', async () => {
      const handle = repo.query[THREAD_IDS_FOR_BLOCK_QUERY]({workspaceId: WS, id: B})
      const unsubscribe = handle.subscribe(() => {})
      expect(await handle.load()).toHaveLength(2)
      await createThread(repo, {targetId: B, anchor: null, comment: 'third'})
      await vi.waitFor(() => expect(handle.peek()).toHaveLength(3))
      unsubscribe()
    })

    it('drops a deleted thread', async () => {
      await repo.tx(tx => tx.delete(graph.highlight), opts)
      const commentThread = (await repo.load(graph.comment))!.parentId!
      expect(await repo.query[THREAD_IDS_FOR_BLOCK_QUERY]({workspaceId: WS, id: B}).load()).toEqual([commentThread])
    })
  })

  describe('other readers of content references', () => {
    it('do not enrol a highlight quoting a deck tag as a new review card', async () => {
      // B's text tags it for the `claude` deck, and so does the comment's; the
      // highlight only quotes B's tag.
      const candidates = await repo.query['core.typedBlocks'](buildTaggedCandidatesQuery({workspaceId: WS, tagBlockId: CLAUDE})).load()
      expect(candidates.map(c => c.id)).toContain(graph.highlight)
      expect(selectNewCards(candidates, contentCopyTypes(repo)).map(c => c.id).sort()).toEqual([B, graph.comment].sort())
    })
  })
})

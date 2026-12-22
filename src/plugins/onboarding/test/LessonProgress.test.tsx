// @vitest-environment happy-dom
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { useEffect } from 'react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { RepoContext } from '@/context/repo'
import { ChangeScope } from '@/data/api'
import { isCollapsedProp } from '@/data/properties'
import type { Repo } from '@/data/repo'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { AppRuntimeContextProvider } from '@/extensions/runtimeContext.js'
import { resolveFacetRuntimeSync } from '@/facets/facet'
import { useHandle } from '@/hooks/block.js'
import { statusProp, TODO_TYPE } from '@/plugins/todo/schema'
import { LessonCount, openNextLesson, TutorialStepExtras } from '../LessonProgress'
import { LESSON_TYPE, PRACTICE_TYPE, practiceProp, STEP_TYPE, stepIdProp } from '../schema'
import { TUTORIAL_TYPE_EXTENSIONS } from './tutorialTypeExtensions'

const WS = 'ws-lessons'
const ids = {
  page: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
  lesson: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
  step: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
  list: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4',
  book: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5',
  next: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa6',
}

let sharedDb: TestDb
let repo: Repo
beforeAll(async () => { sharedDb = await createTestDb() })
afterAll(async () => { await sharedDb.cleanup() })
beforeEach(async () => {
  await resetTestDb(sharedDb.db)
  repo = createTestRepo({db: sharedDb.db, user: {id: 'user-1'}, extensions: TUTORIAL_TYPE_EXTENSIONS}).repo
  repo.setActiveWorkspaceId(WS)
  await repo.tx(async tx => {
    await tx.create({id: ids.page, workspaceId: WS, parentId: null, orderKey: 'a0', content: 'Tutorial'})
    await tx.create({id: ids.lesson, workspaceId: WS, parentId: ids.page, orderKey: 'a0', content: 'Lesson 1'})
    await repo.addTypeInTx(tx, ids.lesson, LESSON_TYPE)
    await tx.create({id: ids.next, workspaceId: WS, parentId: ids.page, orderKey: 'a1', content: 'Lesson 2',
      properties: {[isCollapsedProp.name]: true}})
    await tx.create({id: ids.step, workspaceId: WS, parentId: ids.lesson, orderKey: 'a0', content: 'Add an author'})
    await tx.create({id: ids.list, workspaceId: WS, parentId: ids.lesson, orderKey: 'a1', content: 'My reading list'})
    await tx.create({id: ids.book, workspaceId: WS, parentId: ids.list, orderKey: 'a0', content: 'Emma'})
    await repo.addTypeInTx(tx, ids.step, TODO_TYPE)
    await repo.addTypeInTx(tx, ids.step, STEP_TYPE, {[stepIdProp.name]: 'link'})
    await repo.addTypeInTx(tx, ids.list, PRACTICE_TYPE, {[practiceProp.name]: 'readingList'})
  }, {scope: ChangeScope.BlockDefault})
})
afterEach(() => { cleanup(); repo.setActiveWorkspaceId(null) })

/** Loads what a step reads, so its watcher is mounted by the time render returns
 *  and a wrong tick would commit before the next awaited write. Either order: a
 *  step that asked for the other one would otherwise still be loading. */
const primeSteps = async (...listIds: string[]) => {
  for (const order of ['created-desc', 'created-asc', undefined] as const) {
    await repo.query.typedBlocks({
      workspaceId: WS, types: [PRACTICE_TYPE], where: {[practiceProp.name]: 'readingList'}, ...(order ? {order} : {}),
    }).load()
  }
  for (const id of listIds) await repo.query.subtree({id, propertyChildren: 'none'}).load()
}
const runtime = resolveFacetRuntimeSync([])
/** What the list held when React last committed. Drawn after the step, so once
 *  this has some text the step's own effect has run on it. */
let seen: string[] = []
const ListProbe = () => {
  const contents = useHandle(repo.query.subtree({id: ids.list, propertyChildren: 'none'}), {
    selector: rows => rows?.map(row => row.content) ?? [],
  })
  useEffect(() => { seen = contents }, [contents])
  return null
}
const renderLesson = () => render(
  <RepoContext.Provider value={repo}>
    <AppRuntimeContextProvider value={runtime}>
      <TutorialStepExtras block={repo.block(ids.step)}/>
      <LessonCount block={repo.block(ids.lesson)}/>
      <ListProbe/>
    </AppRuntimeContextProvider>
  </RepoContext.Provider>,
)
const count = (text: string) => waitFor(() => expect(screen.getByLabelText(/steps done/).textContent).toBe(text))
const status = async () => { await repo.load(ids.step); return repo.block(ids.step).peekProperty(statusProp) ?? 'open' }

describe('a tutorial step', () => {
  it('ticks itself when the learner does it, and counts in its lesson', async () => {
    renderLesson()
    await count('0 / 1')
    expect(await status()).toBe('open')
    await repo.mutate.setContent({id: ids.book, content: 'Emma by [[Austen]]'})
    await count('✓ done')
    expect(await status()).toBe('done')
  })

  it('does not tick before the check holds', async () => {
    await primeSteps(ids.list)
    renderLesson()
    await repo.mutate.setContent({id: ids.book, content: 'Emma, again'})
    expect(await status()).toBe('open')
  })

  it('ticks when it comes back on screen already done', async () => {
    await repo.mutate.setContent({id: ids.book, content: 'Emma by [[Austen]]'})
    renderLesson()
    await count('✓ done')
  })

  it('watches this run\'s list, not one kept from an earlier run', async () => {
    const kept = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaab1'
    await repo.tx(async tx => {
      await tx.create({id: kept, workspaceId: WS, parentId: null, orderKey: 'a2', content: 'Kept list'})
      await tx.create({id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaab2', workspaceId: WS, parentId: kept, orderKey: 'a0', content: 'Dune by [[Herbert]]'})
      await repo.addTypeInTx(tx, kept, PRACTICE_TYPE, {[practiceProp.name]: 'readingList'})
    }, {scope: ChangeScope.BlockDefault})
    await sharedDb.db.execute('UPDATE blocks SET created_at = 1 WHERE id = ?', [kept])
    await primeSteps(kept, ids.list)
    renderLesson()
    await repo.mutate.setContent({id: ids.book, content: 'Emma, again'})
    expect(await status()).toBe('open')
    await repo.mutate.setContent({id: ids.book, content: 'Emma by [[Austen]]'})
    await count('✓ done')
  })

  it('leaves the learner\'s redo history alone', async () => {
    renderLesson()
    await count('0 / 1')
    await repo.mutate.setContent({id: ids.book, content: 'Emma by [[Austen]]'})
    await count('✓ done')
    await repo.mutate.createChild({parentId: ids.list, content: 'Dune'})
    // The new book, the tick, the author.
    for (let i = 0; i < 3; i++) expect(await repo.undo()).toBe(true)
    await count('0 / 1')
    seen = []
    for (let i = 0; i < 3; i++) {
      expect(await repo.redo()).toBe(true)
      await waitFor(() => expect(seen.join()).toContain('[[Austen]]'))
    }
    const rows = await repo.query.subtree({id: ids.list, propertyChildren: 'none'}).load()
    expect(rows.map(row => row.content)).toContain('Dune')
    await count('✓ done')
  })

  it('stays clear once the learner clears it, though the check still holds', async () => {
    renderLesson()
    await repo.mutate.setContent({id: ids.book, content: 'Emma by [[Austen]]'})
    await count('✓ done')
    await repo.block(ids.step).set(statusProp, 'open')
    await count('0 / 1')
    // Another edit re-runs the check, which holds throughout.
    await repo.mutate.setContent({id: ids.book, content: 'Emma by [[Austen]], again'})
    await waitFor(async () => expect((await repo.query.subtree({id: ids.list}).load()).some(row => row.content === 'Emma by [[Austen]], again')).toBe(true))
    await count('0 / 1')
    expect(await status()).toBe('open')
  })
})

describe('openNextLesson', () => {
  it('folds the finished lesson and unfolds the next as one undo step', async () => {
    await repo.load(ids.lesson)
    await repo.load(ids.next)
    const folded = () => [ids.lesson, ids.next].map(id => repo.block(id).peekProperty(isCollapsedProp) ?? false)
    await openNextLesson(repo.block(ids.lesson), ids.next)
    expect(folded()).toEqual([true, false])
    await repo.undo(ChangeScope.BlockDefault)
    expect(folded()).toEqual([false, true])
  })
})

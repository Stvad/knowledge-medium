// @vitest-environment happy-dom
import {afterAll, afterEach, beforeAll, beforeEach, expect, it, vi} from 'vitest'
import {act, cleanup, render, screen, within} from '@testing-library/react'
import {BlockContextProvider} from '@/context/block'
import {ChangeScope} from '@/data/api'
import type {Repo} from '@/data/repo'
import {createTestDb, resetTestDb, type TestDb} from '@/data/test/createTestDb'
import {createTestRepo} from '@/data/test/createTestRepo'
import {referencesPlugin} from '@/plugins/references'
import {addComment} from './addComment'
import {annotationsPlugin} from './index'
import {LinkedCommentsPill} from './linkedCommentsPill'

const WS = 'ws'
const LINKED = '6d1f3e0a-2b7c-4c1e-9a55-0f1d2c3b4a59'
const repoRef = vi.hoisted(() => ({current: undefined as Repo | undefined}))
vi.mock('@/context/repo.tsx', () => ({useRepo: () => repoRef.current!}))

let db: TestDb
let repo: Repo
beforeAll(async () => { db = await createTestDb() })
afterAll(async () => { await db.cleanup() })
beforeEach(async () => {
  await resetTestDb(db.db)
  repo = createTestRepo({db: db.db, extensions: [referencesPlugin, annotationsPlugin]}).repo
  repoRef.current = repo
  repo.setActiveWorkspaceId(WS)
  await repo.tx(async tx => {
    await tx.create({id: 'page', workspaceId: WS, parentId: null, orderKey: 'a0', content: 'Notes'})
    for (const [index, id] of [LINKED, 'plain', 'discussed'].entries()) {
      await tx.create({id, workspaceId: WS, parentId: 'page', orderKey: `a${index}`, content: id})
    }
  }, {scope: ChangeScope.BlockDefault})
})
afterEach(() => {
  cleanup()
  repoRef.current = undefined
})

it('counts the comments that link a block, on no other row', async () => {
  render(
    <BlockContextProvider initialValue={{panelId: 'panel'}}>
      {[LINKED, 'plain'].map(id => <div key={id} data-testid={id}><LinkedCommentsPill block={repo.block(id)}/></div>)}
    </BlockContextProvider>,
  )
  await act(async () => { await addComment(repo, {targetId: 'discussed', comment: `See ((${LINKED}))`}) })

  await within(screen.getByTestId(LINKED)).findByRole('button', {name: 'Linked from 1 comment'})
  expect(screen.getByTestId('plain')).toBeEmptyDOMElement()
})

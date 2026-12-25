// @vitest-environment node
/** Panel navigation pressed again before the previous press has committed. */
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { ChangeScope } from '@/data/api'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { topLevelBlockIdProp } from '@/data/properties'
import { goBackInPanel, goForwardInPanel, navigateInPanel, panelHistory } from '@/utils/panelHistory'

const PANEL = 'overlap-panel'
const PAGES = ['p0', 'p1', 'p2', 'p3']

let db: TestDb
beforeAll(async () => { db = await createTestDb() })
afterAll(async () => { await db.cleanup() })
beforeEach(async () => { await resetTestDb(db.db) })

/** A panel showing p0. */
const openPanel = async () => {
  const {repo} = createTestRepo({db: db.db})
  repo.setActiveWorkspaceId('ws')
  await repo.tx(async tx => {
    for (const [index, id] of [...PAGES, PANEL].entries()) {
      await tx.create({id, workspaceId: 'ws', parentId: null, orderKey: `a${index}`, content: id})
    }
  }, {scope: ChangeScope.BlockDefault})
  await repo.tx(tx => tx.setProperty(PANEL, topLevelBlockIdProp, 'p0'), {scope: ChangeScope.UiState})
  onTestFinished(() => panelHistory.clear(PANEL))
  return repo.block(PANEL)
}

const history = () => {
  const {back, forward} = panelHistory.getSnapshot(PANEL)
  return {back: back.map(entry => entry.blockId), forward: forward.map(entry => entry.blockId)}
}

it('two Backs in a row park both pages on forward', async () => {
  const panel = await openPanel()
  await navigateInPanel(panel, 'p1')
  await navigateInPanel(panel, 'p2')
  expect(await Promise.all([goBackInPanel(panel), goBackInPanel(panel)])).toEqual([true, true])
  expect(panel.peekProperty(topLevelBlockIdProp)).toBe('p0')
  expect(history()).toEqual({back: [], forward: ['p2', 'p1']})
})

it('two navigations in a row keep the page between them reachable', async () => {
  const panel = await openPanel()
  await Promise.all([navigateInPanel(panel, 'p1'), navigateInPanel(panel, 'p2')])
  expect(panel.peekProperty(topLevelBlockIdProp)).toBe('p2')
  expect(history()).toEqual({back: ['p0', 'p1'], forward: []})
})

it('a press with none before it starts at once', async () => {
  const panel = await openPanel()
  await navigateInPanel(panel, 'p1')
  const pressed = navigateInPanel(panel, 'p2')
  expect(history().back).toEqual(['p0', 'p1'])
  await pressed
})

it('a press still runs after the one before it failed', async () => {
  const panel = await openPanel()
  await navigateInPanel(panel, 'p1')
  vi.spyOn(panel.repo, 'tx').mockRejectedValueOnce(new Error('write failed'))
  const failing = navigateInPanel(panel, 'p3')
  const next = navigateInPanel(panel, 'p2')
  await expect(failing).rejects.toThrow('write failed')
  await next
  expect(panel.peekProperty(topLevelBlockIdProp)).toBe('p2')
})

it('a navigation right after a Back stays on the page it opened', async () => {
  const panel = await openPanel()
  await navigateInPanel(panel, 'p1')
  await Promise.all([goBackInPanel(panel), navigateInPanel(panel, 'p2')])
  expect(panel.peekProperty(topLevelBlockIdProp)).toBe('p2')
  expect(history()).toEqual({back: ['p0'], forward: []})
})

it('Forward pressed while a Back is committing returns to where it started', async () => {
  const panel = await openPanel()
  await navigateInPanel(panel, 'p1')
  await Promise.all([goBackInPanel(panel), goForwardInPanel(panel)])
  expect(panel.peekProperty(topLevelBlockIdProp)).toBe('p1')
  expect(history()).toEqual({back: ['p0'], forward: []})
})

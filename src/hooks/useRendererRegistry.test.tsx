// @vitest-environment happy-dom
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'
import { useRenderer } from '@/hooks/useRendererRegistry'
import { blockRenderersFacet } from '@/extensions/core.js'
import { resolveFacetRuntimeSync } from '@/facets/facet'
import { AppRuntimeContextProvider } from '@/extensions/runtimeContext'
import { createTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { releaseTestRepos } from '@/data/test/testRepoScope'
import type { Repo } from '@/data/repo'
import { ChangeScope, type User } from '@/data/api'
import type { BlockRendererProps } from '@/types'

const USER: User = {id: 'user-1', name: 'Alice'}
const WS = 'ws-1'

let db: TestDb
let repo: Repo

beforeAll(async () => {
  db = await createTestDb()
  repo = createTestRepo({db: db.db, user: USER}).repo
  repo.setActiveWorkspaceId(WS)
  await repo.tx(async tx => {
    await tx.create({
      id: 'block-1',
      workspaceId: WS,
      parentId: null,
      orderKey: 'a0',
      content: 'Block',
    })
    await tx.create({id: 'block-2', workspaceId: WS, parentId: null, orderKey: 'a1', content: 'Block'})
  }, {scope: ChangeScope.BlockDefault, description: 'seed renderer probe block'})
  await repo.load('block-1')
})

afterAll(async () => {
  await releaseTestRepos([repo])
  await db.cleanup()
})

// A probe renderer that opts in purely on the panelViewMode context field —
// the same shape VideoNotesRenderer uses.
const Probe = () => null
Probe.canRender = ({context}: BlockRendererProps) => context?.panelViewMode === 'video-notes'
Probe.priority = () => 100

const Chosen = () => null
const TopLevel = () => null
const Default = () => null

const run = (context: BlockRendererProps['context'], blockId = 'block-1') => {
  const runtime = resolveFacetRuntimeSync([
    blockRenderersFacet.of({id: 'probe', renderer: Probe}, {source: 'test'}),
    blockRenderersFacet.of({id: 'chosen', renderer: Chosen}, {source: 'test'}),
    blockRenderersFacet.of({id: 'topLevel', renderer: TopLevel}, {source: 'test'}),
    blockRenderersFacet.of({id: 'default', renderer: Default}, {source: 'test'}),
  ])
  const wrapper = ({children}: {children: ReactNode}) => (
    <AppRuntimeContextProvider value={runtime}>{children}</AppRuntimeContextProvider>
  )
  return renderHook(() => useRenderer({block: repo.block(blockId), context}), {wrapper})
}

describe('useRenderer × a block\'s own `renderer` property', () => {
  const drawn = async (renderer: unknown, context: BlockRendererProps['context']) => {
    await db.db.writeTransaction(tx =>
      tx.execute('UPDATE blocks SET properties_json = ? WHERE id = ?', [JSON.stringify({renderer}), 'block-2']))
    repo.cache.deleteSnapshot('block-2')
    await repo.load('block-2')
    return run(context, 'block-2').result.current
  }
  const inPane = {panelId: 'panel-1'}

  it('lets a block in a pane choose a registered renderer', async () => {
    expect(await drawn('chosen', inPane)).toBe(Chosen)
  })

  it.each([
    ['a number', 5],
    ['no registered id', 'unknown'],
    ['a key every object inherits', 'constructor'],
    ['a renderer that is picked by position', 'topLevel'],
  ])('ignores %s', async (_, renderer) => {
    expect(await drawn(renderer, inPane)).toBe(Default)
  })

  it.each([
    ['the root', {layoutBoundary: true}],
    ['the layout inside it', {layoutBoundary: false}],
    ['a pane', {layoutBoundary: true, panelId: 'panel-1'}],
  ])('never asks the row that draws %s', async (_, context) => {
    expect(await drawn('chosen', context)).toBe(Default)
  })
})

describe('useRenderer × panelViewMode context', () => {

  it('selects a canRender(panelViewMode) contribution when the context carries the mode', () => {
    expect(run({panelViewMode: 'video-notes'}).result.current).toBe(Probe)
  })

  it('does not select it when the context lacks the mode', () => {
    expect(run({}).result.current).not.toBe(Probe)
  })

  it('does not select it for a different mode value', () => {
    expect(run({panelViewMode: 'other'}).result.current).not.toBe(Probe)
  })
})

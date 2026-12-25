// @vitest-environment happy-dom
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest'
import {act, cleanup, fireEvent, render, screen} from '@testing-library/react'
import {BlockContextProvider} from '@/context/block'
import {RepoContext} from '@/context/repo'
import {ChangeScope} from '@/data/api'
import type {Repo} from '@/data/repo'
import {createTestDb, resetTestDb, type TestDb} from '@/data/test/createTestDb'
import {createTestRepo} from '@/data/test/createTestRepo'
import {AppRuntimeContextProvider} from '@/extensions/runtimeContext'
import {gfmMarkdownExtension} from '@/markdown/defaultMarkdownExtension'
import {markdownExtensionsFacet} from '@/markdown/extensions'
import {MAX_FORMATTED_LENGTH} from '@/markdown/formatLimit'
import {MarkdownContentRenderer} from '../MarkdownContentRenderer'

// Both read the panel's UI state, which the text does not depend on.
vi.mock('../blockTitleText.ts', () => ({useBlockTitleTextClass: () => ''}))
vi.mock('../BlockGutter.tsx', () => ({useGutterText: () => null}))

const WS = 'ws'
const opts = {scope: ChangeScope.BlockDefault}
/** `**bold**` followed by filler, `length` characters in all. */
const textOf = (length: number) => '**bold** '.padEnd(length, 'x')

describe('MarkdownContentRenderer on long content', () => {
  let db: TestDb
  let repo: Repo
  const parse = vi.fn()

  beforeAll(async () => { db = await createTestDb() })
  afterAll(async () => { await db.cleanup() })
  beforeEach(async () => {
    parse.mockClear()
    await resetTestDb(db.db)
    repo = createTestRepo({db: db.db, user: {id: 'alex'}, extensions: [
      markdownExtensionsFacet.of(gfmMarkdownExtension, {source: 'test'}),
      markdownExtensionsFacet.of(() => ({remarkPlugins: [() => () => { parse() }]}), {source: 'test'}),
    ]}).repo
    repo.setActiveWorkspaceId(WS)
  })
  afterEach(cleanup)

  const renderContent = async (content: string, isReference = false) => {
    await repo.tx(tx => tx.create({id: 'B', workspaceId: WS, parentId: null, orderKey: 'a0', content}), opts)
    return renderBlock(isReference)
  }
  const renderBlock = (isReference = false) => {
    return render(
      <RepoContext.Provider value={repo}>
        <AppRuntimeContextProvider value={repo.facetRuntime!}>
          <BlockContextProvider initialValue={{panelId: 'panel', isReference}}>
            <MarkdownContentRenderer block={repo.block('B')}/>
          </BlockContextProvider>
        </AppRuntimeContextProvider>
      </RepoContext.Provider>,
    )
  }

  it('formats content at the limit', async () => {
    const {container} = await renderContent(textOf(MAX_FORMATTED_LENGTH))
    expect(container.querySelector('strong')?.textContent).toBe('bold')
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('shows longer content whole and unparsed, until its button formats it', async () => {
    const content = textOf(MAX_FORMATTED_LENGTH + 1)
    const {container} = await renderContent(content)
    expect(container.textContent).toContain(content)
    expect(container.querySelector('strong')).toBeNull()
    expect(parse).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', {name: 'Format'}))
    expect(container.querySelector('strong')?.textContent).toBe('bold')
    expect(screen.queryByRole('button')).toBeNull()
    expect((await repo.load('B'))!.content).toBe(content)

    // The editor takes this component's place while the block is edited.
    cleanup()
    expect(renderBlock().container.querySelector('strong')?.textContent).toBe('bold')
  })

  it('asks again once the text it was asked to format changes', async () => {
    const {container} = await renderContent(textOf(MAX_FORMATTED_LENGTH + 1))
    fireEvent.click(screen.getByRole('button', {name: 'Format'}))
    parse.mockClear()

    await act(() => repo.tx(tx => tx.update('B', {content: `new ${textOf(MAX_FORMATTED_LENGTH)}`}), opts))
    await vi.waitFor(() => expect(container.textContent).toContain('new **bold**'))
    expect(parse).not.toHaveBeenCalled()
    expect(screen.getByRole('button', {name: 'Format'})).toBeEnabled()
  })

  it('has no button inside a reference, whose link it would sit in', async () => {
    const content = textOf(MAX_FORMATTED_LENGTH + 1)
    const {container} = await renderContent(content, true)
    expect(container.textContent).toContain(content)
    expect(screen.queryByRole('button')).toBeNull()
    expect(container.querySelector('div.block-read-text, .block-read-text div, .block-read-text p')).toBeNull()
  })
})

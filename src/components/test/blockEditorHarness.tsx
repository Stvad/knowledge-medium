/** One real `BlockEditor` mounted on a stored block, for tests that drive the
 *  editor and the store against each other. A file using it mocks
 *  `@/components/Login.tsx` to return `USER`. */
import { Suspense } from 'react'
import { render } from '@testing-library/react'
import { EditorView } from '@codemirror/view'
import { expect, vi } from 'vitest'
import { ChangeScope, type User } from '@/data/api'
import type { TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import type { Repo } from '@/data/repo'
import { focusBlock } from '@/data/properties'
import { outlineRenderScopeId } from '@/utils/renderScope'
import { resolveFacetRuntimeSync } from '@/facets/facet'
import { AppRuntimeContextProvider } from '@/extensions/runtimeContext'
import { ActiveContextsProvider } from '@/shortcuts/ActiveContexts'
import { BlockContextProvider } from '@/context/block'
import { RepoContext } from '@/context/repo'
import { BlockEditor } from '@/components/BlockEditor'

export const USER: User = {id: 'user-1', name: 'Alice'}
export const BLOCK = 'block-a'
export const TYPED_WRITE = `set content on ${BLOCK}`
const WS = 'ws-1'
const PANEL = 'panel'
const renderScopeId = outlineRenderScopeId(BLOCK)

/** happy-dom fires selectionchange synchronously from the DOM selection
 *  CodeMirror writes mid-update, which re-enters that update. */
const swallowSelectionChange = (event: Event) => event.stopImmediatePropagation()
export const ignoreSelectionChange = (): (() => void) => {
  window.addEventListener('selectionchange', swallowSelectionChange, true)
  return () => window.removeEventListener('selectionchange', swallowSelectionChange, true)
}

export interface MountedEditor {
  repo: Repo
  view: EditorView
  unmount: () => void
  stored: () => string | undefined
  /** Commit a content write that did not come from this editor. */
  writeElsewhere: (content: string) => Promise<unknown>
  /** Take the write lock; later writes queue until `release`. */
  hold: () => Promise<{release: () => Promise<unknown>}>
  /** Resolves once every write queued so far has committed. */
  fence: () => Promise<unknown>
}

export const mountEditor = async (db: TestDb['db'], content: string): Promise<MountedEditor> => {
  const {repo} = createTestRepo({db, user: USER})
  repo.setActiveWorkspaceId(WS)
  await repo.tx(async tx => {
    await tx.create({id: PANEL, workspaceId: WS, parentId: null, orderKey: 'a0', content: ''})
    await tx.create({id: BLOCK, workspaceId: WS, parentId: null, orderKey: 'b0', content})
  }, {scope: ChangeScope.BlockDefault, description: 'editor fixture'})
  repo.undoManager.clear()
  await focusBlock(repo.block(PANEL), BLOCK, {edit: true, renderScopeId})
  const {container, unmount} = render(
    <RepoContext value={repo}>
      <AppRuntimeContextProvider value={resolveFacetRuntimeSync([])}>
        <ActiveContextsProvider>
          <Suspense fallback={null}>
            <BlockContextProvider initialValue={{panelId: PANEL, renderScopeId}}>
              <BlockEditor block={repo.block(BLOCK)}/>
            </BlockContextProvider>
          </Suspense>
        </ActiveContextsProvider>
      </AppRuntimeContextProvider>
    </RepoContext>,
  )
  const dom = await vi.waitFor(() => {
    const found = container.querySelector<HTMLElement>('.cm-editor')
    expect(found).not.toBeNull()
    return found!
  })
  return {
    repo,
    view: EditorView.findFromDOM(dom)!,
    unmount,
    stored: () => repo.block(BLOCK).peek()?.content,
    writeElsewhere: next => repo.tx(
      tx => tx.update(BLOCK, {content: next}),
      {scope: ChangeScope.BlockDefault, description: 'write from elsewhere'},
    ),
    hold: async () => {
      let open!: () => void
      const gate = new Promise<void>(resolve => { open = resolve })
      let locked!: () => void
      const taken = new Promise<void>(resolve => { locked = resolve })
      const done = repo.tx(async tx => {
        await tx.get(BLOCK)
        locked()
        await gate
      }, {scope: ChangeScope.UiState, description: 'hold the write lock'})
      await taken
      return {release: () => { open(); return done }}
    },
    fence: () => repo.tx(async () => {}, {scope: ChangeScope.UiState, description: 'fence'}),
  }
}

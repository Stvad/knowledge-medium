/** A mounted table over a real repo, driven by key events: the real shortcut
 *  system, grid and block editors. React runs as in the app, outside `act`, so
 *  a key can be pressed at any point of an earlier one's writes.
 *
 *  A file that uses it mocks `useUser` of `@/components/Login.tsx`. */
import { Suspense } from 'react'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { EditorView } from '@codemirror/view'
import { expect, vi } from 'vitest'
import { ChangeScope, seedProperty, type User } from '@/data/api'
import { definitionSeedsFacet } from '@/data/facets'
import { kernelDataExtension } from '@/data/kernelDataExtension'
import { materializePropertySeeds, propertyDefinitionBlockId } from '@/data/definitionSeeds'
import { resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { resolveFacetRuntimeSync } from '@/facets/facet'
import { AppRuntimeContextProvider } from '@/extensions/runtimeContext'
import { actionContextsFacet, actionsFacet } from '@/extensions/core'
import { defaultRenderersExtension } from '@/extensions/defaultRenderers'
import { defaultEditorInteractionExtension } from '@/editor/defaultInteractions'
import { ActiveContextsProvider } from '@/shortcuts/ActiveContexts'
import { defaultActionContextConfigs } from '@/shortcuts/defaultContexts'
import { getDefaultActionGroups } from '@/shortcuts/defaultShortcuts'
import { HotkeyReconciler } from '@/shortcuts/HotkeyReconciler'
import { BlockContextProvider } from '@/context/block'
import { PropertyDisplayScopeContext } from '@/context/propertyDisplay'
import { RepoContext } from '@/context/repo'
import { BlockComponent } from '@/components/BlockComponent'
import { kernelPropertyUiExtension } from '@/components/propertyEditors/typesPropertyUi'
import { kernelValuePresetsExtension } from '@/components/propertyEditors/kernelValuePresets'
import { plainOutlinerPlugin } from '@/plugins/plain-outliner'
import { turnIntoTable } from '../convert'
import { addColumn } from '../columns'
import { viewQuery } from '../model'
import { tablesPlugin } from '../index'
import { gridOfHost } from '../registry'

export const GRID_USER: User = {id: 'test-user', name: 'Test user'}

const WS = 'ws-mounted-grid'
export const HOST = 'host'
const PARENT_SCOPE = 'mounted-grid'
export const PANEL = 'panel'
export const ROWS = ['row-0', 'row-1', 'row-2'] as const

const note = seedProperty({seedKey: 'test/property/mounted-grid-note', revision: 1,
  name: 'grid:note', preset: 'string', changeScope: ChangeScope.BlockDefault})
const tags = seedProperty({seedKey: 'test/property/mounted-grid-tags', revision: 1,
  name: 'grid:tags', preset: 'string-list', changeScope: ChangeScope.BlockDefault})
export const NOTE_FIELD = propertyDefinitionBlockId(WS, note.seedKey)
export const TAGS_FIELD = propertyDefinitionBlockId(WS, tags.seedKey)

/** The table's columns: the row's text, a string property, a string list. */
export const TEXT = 0
export const NOTE = 1
export const TAGS = 2

/** One macrotask: what separates two input events at the least. */
export const turn = () => new Promise<void>(resolve => { setTimeout(resolve) })

/** happy-dom fires selectionchange inside CodeMirror's own update. */
const swallowSelectionChange = (event: Event) => event.stopImmediatePropagation()

export type MountedGrid = Awaited<ReturnType<typeof mountGrid>>

export const mountGrid = async (db: TestDb) => {
  window.addEventListener('selectionchange', swallowSelectionChange, true)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false)
  vi.stubGlobal('IntersectionObserver', undefined)
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {}, onchange: null, dispatchEvent: () => false,
  }))
  await resetTestDb(db.db)
  await db.db.execute(
    `INSERT INTO workspaces (id, name, owner_user_id, create_time, update_time,
       encryption_mode, wk_canary, properties_migration)
     VALUES (?, 'test', ?, 1, 1, 'none', NULL, 'children')`, [WS, GRID_USER.id])
  const {repo} = createTestRepo({db: db.db, user: GRID_USER, newId: () => crypto.randomUUID()})
  const defaults = getDefaultActionGroups({repo})
  const runtime = resolveFacetRuntimeSync([
    kernelDataExtension, kernelPropertyUiExtension, kernelValuePresetsExtension,
    defaultRenderersExtension, plainOutlinerPlugin, defaultEditorInteractionExtension, tablesPlugin,
    defaultActionContextConfigs.map(config => actionContextsFacet.of(config, {source: 'test'})),
    [...defaults.globalActions, ...defaults.normalModeActions, ...defaults.editModeCMActions]
      .map(action => actionsFacet.of(action)),
    [note, tags].map(seed => definitionSeedsFacet.of(seed, {source: 'test'})),
  ])
  repo.setFacetRuntime(runtime)
  repo.setActiveWorkspaceId(WS)
  await repo.whenPropertyDefinitionsReady(WS)
  await materializePropertySeeds(repo, WS, [note, tags])
  await repo.tx(async tx => {
    await tx.create({id: PANEL, workspaceId: WS, parentId: null, orderKey: 'a0', content: ''})
    await tx.create({id: HOST, workspaceId: WS, parentId: null, orderKey: 'a1', content: 'Table'})
    for (const [index, id] of ROWS.entries()) {
      await tx.create({id, workspaceId: WS, parentId: HOST, orderKey: `a${index}`, content: ''})
    }
  }, {scope: ChangeScope.BlockDefault})
  await turnIntoTable(repo, HOST)
  const [viewId] = await repo.query.typedBlockIds(viewQuery(HOST, WS)).load()
  await addColumn(repo, viewId!, NOTE_FIELD)
  await addColumn(repo, viewId!, TAGS_FIELD)

  render(
    <RepoContext value={repo}>
      <AppRuntimeContextProvider value={runtime}>
        <ActiveContextsProvider>
          <HotkeyReconciler/>
          <Suspense fallback={null}>
            <BlockContextProvider initialValue={{panelId: PANEL, renderScopeId: PARENT_SCOPE, scopeRootId: HOST}}>
              <PropertyDisplayScopeContext value={{childBacked: true, workspace: 'non-hidden', panel: 'inherit'}}>
                <BlockComponent blockId={HOST}/>
              </PropertyDisplayScopeContext>
            </BlockContextProvider>
          </Suspense>
        </ActiveContextsProvider>
      </AppRuntimeContextProvider>
    </RepoContext>,
  )
  await vi.waitFor(() => {
    expect(document.querySelectorAll('[data-table-row]')).toHaveLength(ROWS.length)
    expect(gridOfHost(PARENT_SCOPE, HOST)).toBeDefined()
  }, {timeout: 10_000})
  const controller = gridOfHost(PARENT_SCOPE, HOST)!

  let release: (() => void) | undefined
  let held: Promise<unknown> = Promise.resolve()
  let disarm = () => {}
  let settling: Promise<void> = Promise.resolve()
  /** A test that timed out keeps running. Its next wait or lock throws, so it
   *  neither locks the database for the next test nor keeps this one from settling. */
  let ended = false
  const assertLive = () => { if (ended) throw new Error('This grid is unmounted: its test has ended.') }

  const untilQuiet = async () => {
    disarm()
    grid.release()
    await held
    for (let quiet = 0; quiet < 3;) {
      const requested = repo.writesRequested
      await repo.tx(async () => {}, {scope: ChangeScope.UiEphemeral})
      for (let i = 0; i < 4; i++) await turn()
      quiet = repo.writesRequested === requested + 1 ? quiet + 1 : 0
    }
  }
  /** One at a time: each writes, so two would keep each other waiting. */
  const settleInTurn = () => {
    settling = settling.then(untilQuiet, untilQuiet)
    return settling
  }

  const grid = {
    repo,
    uiStateBlock: repo.block(PANEL),
    /** The row focus is moving to, whose keys the grid already takes. */
    pendingRow: () => controller.getPendingRow(),
    /** Move the cursor to a cell, as a click on one does. */
    clickCell(row: number, column: number) { controller.focusCell(ROWS[row]!, column, false) },

    /** The editor that has DOM focus: where the browser sends typed characters. */
    focusedEditor(): EditorView | null {
      const node = document.activeElement?.closest<HTMLElement>('.cm-editor')
      return node ? EditorView.findFromDOM(node) : null
    },
    pressKey(key: string, code = key) {
      const target = document.activeElement ?? document.body
      fireEvent.keyDown(target, {key, code})
      fireEvent.keyUp(target, {key, code})
    },
    /** Type one letter wherever DOM focus is. */
    type(letter: string) {
      const view = grid.focusedEditor()
      if (!view) return grid.pressKey(letter, `Key${letter.toUpperCase()}`)
      const {head} = view.state.selection.main
      view.dispatch({changes: {from: head, insert: letter}, selection: {anchor: head + 1}, userEvent: 'input.type'})
    },

    /** Take the write lock behind the writes already requested. Later ones wait for `release`. */
    hold(onceHeld = () => {}) {
      assertLive()
      if (release) return
      const until = new Promise<void>(resolve => { release = resolve })
      held = repo.tx(() => {
        onceHeld()
        return until
      }, {scope: ChangeScope.UiEphemeral})
    },
    /** Take the write lock at the next focus write, the last write of opening a
     *  cell: ahead of it, or inside it, once it can no longer be joined. Resolves
     *  once the lock is held; `settle` calls the hold off if no focus write came. */
    holdNextFocusWrite(where: 'ahead' | 'inside' = 'ahead'): Promise<void> {
      assertLive()
      const tx = repo.tx.bind(repo)
      return new Promise(reached => {
        const spy = vi.spyOn(repo, 'tx').mockImplementation((body, options) => {
          if (options.description !== 'focus block') return tx(body, options)
          disarm()
          if (where === 'ahead') {
            grid.hold(reached)
            return tx(body, options)
          }
          const until = new Promise<void>(resolve => { release = resolve })
          return tx(async writer => {
            const result = await body(writer)
            reached()
            await until
            return result
          }, options)
        })
        disarm = () => { spy.mockRestore(); disarm = () => {} }
      })
    },
    release() {
      release?.()
      release = undefined
    },
    /** Release the lock and wait until nothing writes any more. */
    async settle() {
      assertLive()
      await settleInTurn()
    },

    /** Each row's cells as stored: the row's text, then each property's live values. */
    async stored(): Promise<string[][][]> {
      const values = async (rowId: string, fieldId: string) => (await db.db.getAll<{content: string}>(
        `SELECT value.content FROM blocks value JOIN blocks field ON field.id = value.parent_id
          WHERE field.parent_id = ? AND field.is_field_form = 1 AND field.reference_target_id = ?
            AND value.deleted = 0 AND field.deleted = 0 ORDER BY value.order_key, value.id`,
        [rowId, fieldId])).map(value => value.content)
      return Promise.all(ROWS.map(async id => [
        [(await db.db.get<{content: string}>('SELECT content FROM blocks WHERE id = ?', [id])).content],
        await values(id, NOTE_FIELD),
        await values(id, TAGS_FIELD),
      ]))
    },

    async unmount() {
      ended = true
      await settleInTurn()
      cleanup()
      // An unmounted cell editor finishes its edit on a timer.
      await turn()
      await settleInTurn()
      window.removeEventListener('selectionchange', swallowSelectionChange, true)
      vi.unstubAllGlobals()
    },
  }
  return grid
}

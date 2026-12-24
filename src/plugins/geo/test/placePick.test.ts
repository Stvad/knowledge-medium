// @vitest-environment happy-dom
import { acceptCompletion, completionStatus } from '@codemirror/autocomplete'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { ChangeScope } from '@/data/api'
import { PAGE_TYPE } from '@/data/blockTypes'
import { aliasesProp } from '@/data/properties'
import type { Repo } from '@/data/repo'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { editorAutocompleteExtension } from '@/editor/autocomplete'
import { codeMirrorExtensionsFacet } from '@/editor/codeMirrorExtensions'
import { resolveFacetRuntimeSync } from '@/facets/facet'
import { PLACE_TYPE } from '../blockTypes'
import { geoCodeMirrorExtensions } from '../codeMirrorExtensions'
import { geoDataExtension } from '../dataExtension'

const WS = 'ws-places'
const PLACE = '0b0c3a52-7c1e-4a53-9a51-0d6f3f1b2c3d'
let shared: TestDb
let repo: Repo
beforeAll(async () => { shared = await createTestDb() })
afterAll(async () => { await shared.cleanup() })
beforeEach(async () => {
  await resetTestDb(shared.db)
  repo = createTestRepo({db: shared.db, extensions: [geoDataExtension]}).repo
  repo.setActiveWorkspaceId(WS)
})

const pickFor = async (typed: string): Promise<string> => {
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: typed.slice(0, -1),
      selection: {anchor: typed.length - 1},
      extensions: resolveFacetRuntimeSync([
        editorAutocompleteExtension,
        codeMirrorExtensionsFacet.of(geoCodeMirrorExtensions, {source: 'test'}),
      ]).read(codeMirrorExtensionsFacet)({repo}),
    }),
  })
  try {
    view.dispatch({changes: {from: typed.length - 1, insert: typed.slice(-1)}, selection: {anchor: typed.length}, userEvent: 'input.type'})
    await vi.waitFor(() => expect(completionStatus(view.state)).toBe('active'))
    await vi.waitFor(() => expect(acceptCompletion(view)).toBe(true))
    await vi.waitFor(() => expect(view.state.doc.toString()).not.toBe(typed))
    return view.state.doc.toString()
  } finally {
    view.destroy()
  }
}

const createPlace = (name: string, aliases?: string[]) => repo.tx(async tx => {
  await tx.create({id: PLACE, workspaceId: WS, parentId: null, orderKey: 'a0', content: name})
  await repo.addTypeInTx(tx, PLACE, PLACE_TYPE)
  if (aliases) await repo.addTypeInTx(tx, PLACE, PAGE_TYPE, {[aliasesProp.name]: aliases})
}, {scope: ChangeScope.BlockDefault})

it('links a place that has a page by its name', async () => {
  await createPlace('Rialto Bridge', ['Rialto Bridge'])
  expect(await pickFor('See @@rialto')).toBe('See [[Rialto Bridge]]')
})

it('links a block tagged as a place by its id, since its name reaches no page', async () => {
  await createPlace('Rialto Bridge')
  expect(await pickFor('See @@rialto')).toBe(`See ((${PLACE}))`)
})

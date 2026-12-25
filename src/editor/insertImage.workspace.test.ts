// @vitest-environment happy-dom
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, describe, vi } from 'vitest'
import type { EditorView } from '@codemirror/view'
import { toast } from 'sonner'
import { ChangeScope } from '@/data/api'
import type { Block } from '@/data/block'
import type { Repo } from '@/data/repo'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { resolveFacetRuntimeSync } from '@/facets/facet'
import { captureMediaVerb } from '@/paste/captureMediaVerb'
import { holdFilePicker } from '@/test/filePicker'
import { pickAndInsertImages, pickImagesIntoBlock } from './insertImage.js'

const IMAGE = new File(['x'], 'x.png', {type: 'image/png'})
/** The workspace each capture stored its bytes under. */
const captured: string[] = []

let shared: TestDb
let repo: Repo
let block: Block
let toasts: string[]
beforeAll(async () => { shared = await createTestDb() })
afterAll(async () => { await shared.cleanup() })
beforeEach(async () => {
  await resetTestDb(shared.db)
  captured.length = 0
  toasts = []
  vi.spyOn(toast, 'error').mockImplementation(message => { toasts.push(String(message)); return 1 })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  ;({repo} = createTestRepo({db: shared.db, user: {id: 'user-1'}}))
  repo.setFacetRuntime(resolveFacetRuntimeSync([
    captureMediaVerb.impl(async ({workspaceId}) => {
      captured.push(workspaceId)
      return {references: ['((asset))']}
    }, {source: 'test'}),
  ]))
  repo.setActiveWorkspaceId('ws-a')
  await repo.tx(tx => tx.create({id: 'target', workspaceId: 'ws-a', parentId: null, orderKey: 'a0', content: 'text'}),
    {scope: ChangeScope.BlockDefault})
  block = repo.block('target')
  await block.load()
})
afterEach(() => {
  repo.stopSyncObserver()
  vi.restoreAllMocks()
})

const closedEditor = {dom: {isConnected: false}} as unknown as EditorView
const content = async () =>
  (await shared.db.get<{content: string}>(`SELECT content FROM blocks WHERE id = 'target'`)).content

describe.each<[string, (target: Block) => Promise<void>]>([
  ['at the caret', target => pickAndInsertImages({editorView: closedEditor, block: target})],
  ['by appending', pickImagesIntoBlock],
])('an image inserted %s', (_name, pick) => {
  it('is captured into its block\'s workspace', async () => {
    const {choose, gesture} = holdFilePicker(() => pick(block))
    choose(IMAGE)
    await gesture
    expect(captured).toEqual(['ws-a'])
    expect(await content()).toBe('text\n((asset))')
    expect(toasts).toEqual([])
  })

  it('is captured nowhere, with a message, once its block was deleted', async () => {
    const {choose, gesture} = holdFilePicker(() => pick(block))
    await repo.tx(tx => tx.delete('target'), {scope: ChangeScope.BlockDefault})
    repo.setActiveWorkspaceId('ws-b')
    choose(IMAGE)
    await gesture
    expect(captured).toEqual([])
    expect(toasts).toEqual([expect.stringContaining('deleted')])
  })

  it('says so when a workspace switch refuses the reference', async () => {
    const {choose, gesture} = holdFilePicker(() => pick(block))
    repo.setActiveWorkspaceId('ws-b')
    choose(IMAGE)
    await gesture
    expect(captured).toEqual(['ws-a'])
    expect(await content()).toBe('text')
    expect(toasts).toEqual([expect.stringContaining('switched workspaces')])
  })

  it('opens no picker for a block that is already gone', async () => {
    await repo.tx(tx => tx.delete('target'), {scope: ChangeScope.BlockDefault})
    expect(() => holdFilePicker(() => pick(block))).toThrow('no file picker was opened')
    expect(toasts).toEqual([expect.stringContaining('deleted')])
  })
})

// @vitest-environment node
/**
 * Two writes to one row that overlap inside a transaction: both read the row
 * before either wrote it. The database keeps the columns of both statements,
 * so everything a transaction publishes about the row must hold both too: what
 * it reads back, the cache, what processors derive, and the undo entry.
 */
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import { ChangeScope, type BlockData, type Tx } from '@/data/api'
import { parseBlockRow, SELECT_BLOCK_COLUMNS_SQL, type BlockRow } from '@/data/blockSchema'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { staticDataExtensions } from '@/extensions/staticDataExtensions'
import { resolveFacetRuntimeSync } from '@/facets/facet'
import type { Repo } from '@/data/repo'

const WS = 'ws-overlap'
const SCOPE = {scope: ChangeScope.BlockDefault}

let h: TestDb
let repo: Repo
beforeAll(async () => { h = await createTestDb() })
afterAll(async () => { await h.cleanup() })
beforeEach(async () => {
  await resetTestDb(h.db)
  repo = createTestRepo({db: h.db, user: {id: 'user-1'}, installKernelRuntime: false}).repo
  repo.setFacetRuntime(resolveFacetRuntimeSync(staticDataExtensions))
  repo.setActiveWorkspaceId(WS)
  await repo.tx(async tx => {
    await tx.create({id: 'parent', workspaceId: WS, parentId: null, orderKey: 'a0', content: 'parent'})
    await tx.create({id: 'row', workspaceId: WS, parentId: null, orderKey: 'a1', content: 'old'})
  }, SCOPE)
  await repo.awaitProcessors()
})

const stored = async (): Promise<BlockData> => parseBlockRow(await h.db.get<BlockRow>(
  `SELECT ${SELECT_BLOCK_COLUMNS_SQL} FROM blocks WHERE id = 'row'`))

const content = (tx: Tx) => tx.update('row', {content: 'new [[Linked]]'})
const properties = (tx: Tx) => tx.update('row', {properties: {free: 'x'}})
const move = (tx: Tx) => tx.move('row', {parentId: 'parent', orderKey: 'b0'})

const CONTENT = {content: 'new [[Linked]]'}
const PROPERTIES = {properties: {free: 'x'}}
const MOVED = {parentId: 'parent', orderKey: 'b0'}

it.each([
  ['content, properties', [content, properties], {...CONTENT, ...PROPERTIES}],
  ['properties, content', [properties, content], {...CONTENT, ...PROPERTIES}],
  ['content, move', [content, move], {...CONTENT, ...MOVED}],
  ['move, content', [move, content], {...CONTENT, ...MOVED}],
] as const)('%s: both changes are read back, cached, linked and undone', async (_, writes, expected) => {
  await repo.tx(async tx => {
    await Promise.all(writes.map(write => write(tx)))
    expect(await tx.get('row')).toMatchObject(expected)
  }, SCOPE)
  await repo.awaitProcessors()

  const after = await stored()
  expect(after).toMatchObject(expected)
  expect(after.references).toEqual([expect.objectContaining({alias: 'Linked'})])
  expect(repo.block('row').peek()).toEqual(after)

  while (await repo.undo(ChangeScope.BlockDefault) && (await stored()).content !== 'old') { /* the link's page is its own entry */ }
  expect(await stored()).toMatchObject({content: 'old', properties: {}, references: [], parentId: null, orderKey: 'a1'})
  expect(repo.block('row').peek()).toEqual(await stored())
})

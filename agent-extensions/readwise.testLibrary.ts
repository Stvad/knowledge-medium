// A Readwise library on a real test db, driven through the extension's own
// writer: what the re-sync suites share. Not a test file itself.
import { expect, vi } from 'vitest'
import { ChangeScope } from '@/data/api/index.js'
import { PAGE_TYPE } from '@/data/blockTypes.js'
import { aliasesProp } from '@/data/properties.js'
import type { Repo } from '@/data/repo.js'
import type { AppExtension } from '@/facets/facet.js'
import { resetTestDb, type TestDb } from '@/data/test/createTestDb.js'
import { createTestRepo } from '@/data/test/createTestRepo.js'
import { pluginBlockId } from '@/extensions/pluginIds.js'
import { aliasDataExtension } from '@/plugins/alias/dataExtension.js'
import { dailyNotesDataExtension } from '@/plugins/daily-notes/dataExtension.js'
import { referencesDataExtension } from '@/plugins/references/dataExtension.js'
import readwiseContributions, { syncBookToBlocks } from './readwise.tsx'

/** Spelled out rather than imported: it is what sits in the user's DB. */
const READWISE_NS = '45fb169f-ffac-458b-b2a7-6cec87d2d7ee'
export const WS = 'ws-1'
const REVIEW_DATE = '2026-08-24'

const readwiseDataExtensions = readwiseContributions
  .filter(c => 'facet' in (c as object)
    && !['core.app-mounts', 'core.app-effects'].includes((c as any).facet.id)) as unknown as AppExtension[]

const readwiseBlockId = (key: string) => pluginBlockId(WS, READWISE_NS, key)
export const documentId = (userBookId: number) => readwiseBlockId(`book:${userBookId}`)
export const sectionId = (userBookId: number) => readwiseBlockId(`book:${userBookId}:highlights`)
export const highlightId = (id: number) => readwiseBlockId(`hl:${id}`)
export const noteId = (id: number) => readwiseBlockId(`hl:${id}:note`)

export interface ExportedHighlight {
  id: number
  text: string
  note?: string | null
  is_deleted?: boolean
  tags?: Array<{name: string}>
}
export interface ExportedBook {
  user_book_id: number
  title?: string | null
  author?: string | null
  document_note?: string | null
  highlights: ExportedHighlight[]
}

export interface BlockRow {
  id: string
  parent_id: string | null
  order_key: string
  content: string
  properties_json: string
  deleted: number
}

export interface Library {
  repo: Repo
  rootId: string
  /** One book through the real writer, and every processor it sets off. */
  sync: (book: ExportedBook) => Promise<void>
  /** A block the user writes last under `parentId`; returns its id. */
  write: (parentId: string, content: string) => Promise<string>
  /** A page of the user's own, by that name. */
  addPage: (name: string) => Promise<string>
  setAliases: (id: string, aliases: readonly string[]) => Promise<void>
  edit: (id: string, content: string) => Promise<void>
  remove: (id: string) => Promise<void>
  row: (id: string) => Promise<BlockRow | null>
  rows: () => Promise<BlockRow[]>
  childrenOf: (id: string) => Promise<BlockRow[]>
  /** Live blocks whose parent is deleted: nothing in the outline reaches them. */
  liveBelowDeleted: () => Promise<string[]>
}

const COLUMNS = 'id, parent_id, order_key, content, properties_json, deleted'

export const openLibrary = async (
  {db}: TestDb,
  {childBacked}: {childBacked: boolean},
): Promise<Library> => {
  await resetTestDb(db)
  await db.execute(
    `INSERT INTO workspaces
       (id, name, owner_user_id, create_time, update_time, encryption_mode, properties_migration)
     VALUES (?, 'ws', 'user-1', 1, 1, 'none', ?)`,
    [WS, childBacked ? 'children' : null],
  )
  let minted = 0
  const newId = () => `00000000-0000-4000-8000-${String(++minted).padStart(12, '0')}`
  const {repo} = createTestRepo({
    db,
    newId,
    extensions: [aliasDataExtension, referencesDataExtension, dailyNotesDataExtension, ...readwiseDataExtensions],
  })
  repo.setActiveWorkspaceId(WS)
  if (childBacked) {
    await vi.waitFor(() => expect(repo.propertySchemas.has('readwise:highlight_id')).toBe(true))
    await repo.whenPropertyDefinitionsReady(WS)
  }

  const rootId = readwiseBlockId('library-root')
  await repo.tx(
    tx => tx.create({id: rootId, workspaceId: WS, parentId: null, orderKey: 'a0', content: 'Readwise Library'}),
    {scope: ChangeScope.BlockDefault},
  )

  return {
    repo,
    rootId,
    sync: async book => {
      await syncBookToBlocks(repo, WS, rootId, book as any, '{title}', '', '{text}', [], [], [], REVIEW_DATE)
      await repo.awaitProcessors()
    },
    write: async (parentId, content) => {
      const id = newId()
      await repo.mutate.createChild({parentId, id, content})
      await repo.awaitProcessors()
      return id
    },
    addPage: async name => {
      const id = newId()
      await repo.tx(async tx => {
        await tx.create({id, workspaceId: WS, parentId: null, orderKey: `a1${minted}V`, content: name})
        await repo.addTypeInTx(tx, id, PAGE_TYPE, {[aliasesProp.name]: [name]}, repo.snapshotTypeRegistries())
      }, {scope: ChangeScope.BlockDefault})
      await repo.awaitProcessors()
      return id
    },
    setAliases: async (id, aliases) => {
      await repo.tx(tx => tx.setProperty(id, aliasesProp, aliases), {scope: ChangeScope.BlockDefault})
      await repo.awaitProcessors()
    },
    edit: async (id, content) => {
      await repo.tx(tx => tx.update(id, {content}), {scope: ChangeScope.BlockDefault})
      await repo.awaitProcessors()
    },
    remove: async id => {
      await repo.mutate.delete({id})
      await repo.awaitProcessors()
    },
    row: id => db.getOptional<BlockRow>(`SELECT ${COLUMNS} FROM blocks WHERE id = ?`, [id]),
    rows: () => db.getAll<BlockRow>(`SELECT ${COLUMNS} FROM blocks ORDER BY id`),
    childrenOf: id => db.getAll<BlockRow>(
      `SELECT ${COLUMNS} FROM blocks WHERE parent_id = ? AND deleted = 0 ORDER BY order_key, id`, [id]),
    liveBelowDeleted: async () => (await db.getAll<{content: string}>(
      `SELECT b.content FROM blocks b JOIN blocks p ON p.id = b.parent_id
        WHERE b.deleted = 0 AND p.deleted = 1`)).map(row => row.content),
  }
}

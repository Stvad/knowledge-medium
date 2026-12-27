// @vitest-environment happy-dom
//
// The auto-sync tick runs every few minutes and, most of the time, Readwise has
// nothing new. Every write transaction competes with the user's typing for the
// one write lock, so what is pinned here is that such a tick ASKS FOR NO
// TRANSACTION AT ALL — counted at the repo (`writesRequested`), which sees every
// `repo.tx` whatever path opened it — and that the paths which do have
// something to write (a missing or incomplete root, a name that freed up, new
// highlights) still write it.
//
// Wire-level constants are spelled out rather than imported: they are what sits
// in the user's DB, and pinning them is the point.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { ChangeScope } from '@/data/api/index.js'
import type { BlockData } from '@/data/api'
import type { Repo } from '@/data/repo.js'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb.js'
import { createTestRepo } from '@/data/test/createTestRepo.js'
import { aliasesProp, getBlockTypes, typesProp } from '@/data/properties.js'
import { PAGE_TYPE } from '@/data/blockTypes.js'
import { pluginBlockId } from '@/extensions/pluginIds.js'
import { aliasDataExtension } from '@/plugins/alias/dataExtension.js'
import { dailyNotesDataExtension } from '@/plugins/daily-notes/dataExtension.js'
import { referencesDataExtension } from '@/plugins/references/dataExtension.js'
import type { AppExtension } from '@/facets/facet.js'

import { showProgress } from '@/utils/toast.js'

import readwiseContributions, { ensureRoot, runSync, unresolvedAliasConflicts } from './readwise.tsx'

vi.mock('@/utils/toast.js', async importOriginal => ({
  ...await importOriginal<typeof import('@/utils/toast.js')>(),
  showError: vi.fn(),
  showInfo: vi.fn(),
  showSuccess: vi.fn(),
  showProgress: vi.fn(() => ({update: vi.fn(), done: vi.fn(), fail: vi.fn()})),
}))

const READWISE_NS = '45fb169f-ffac-458b-b2a7-6cec87d2d7ee'
const LIBRARY_TYPE = 'readwise-library'
const LAST_SYNCED_PROP = 'readwise:lastSyncedAt'
const WS = 'ws-1'
const TOKEN_KEY = `knowledge-medium:readwise:token:v2:${WS}`
const ROOT_ALIAS = 'Readwise Library'

const readwiseDataAndUi = readwiseContributions
  .filter(c => 'facet' in (c as object)
    && !['core.app-mounts', 'core.app-effects'].includes((c as any).facet.id)) as unknown as AppExtension[]

let sharedDb: TestDb
let repo: Repo

/** What the stubbed `/export` endpoint returns next, one entry per page. */
let exportPages: unknown[][] = []
/** The `updatedAfter` each `/export` request carried, in order. */
let requestedSince: (string | null)[] = []

const rootId = () => pluginBlockId(WS, READWISE_NS, 'library-root')

const book = (userBookId: number, title: string, highlightId: number) => ({
  user_book_id: userBookId,
  title,
  author: 'Cal Newport',
  highlights: [{id: highlightId, text: 'Deep work is valuable.'}],
})

beforeAll(async () => { sharedDb = await createTestDb() })
afterAll(async () => { await sharedDb.cleanup() })
beforeEach(async () => {
  await resetTestDb(sharedDb.db)
  repo = createTestRepo({
    db: sharedDb.db,
    extensions: [aliasDataExtension, referencesDataExtension, dailyNotesDataExtension, ...readwiseDataAndUi],
  }).repo
  repo.setActiveWorkspaceId(WS)
  window.localStorage.setItem(TOKEN_KEY, 'test-token')
  exportPages = []
  requestedSince = []
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    requestedSince.push(new URL(url).searchParams.get('updatedAfter'))
    const results = exportPages.shift() ?? []
    return new Response(JSON.stringify({results, nextPageCursor: null}), {status: 200})
  }))
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.mocked(showProgress).mockClear()
  window.localStorage.removeItem(TOKEN_KEY)
})

/** One sync whose export carries `books`. */
const syncWith = async (...books: unknown[]) => {
  exportPages.push(books)
  await runSync(repo, {silent: true})
}

const writesDuring = async (fn: () => Promise<unknown>): Promise<number> => {
  const before = repo.writesRequested
  await fn()
  return repo.writesRequested - before
}

const aliasesOf = (data: BlockData | null): readonly string[] =>
  data === null ? [] : aliasesProp.codec.decode(data.properties[aliasesProp.name])

const storedLastSynced = async (): Promise<string | undefined> => {
  const rows = await sharedDb.db.getAll<{properties_json: string}>(
    `SELECT properties_json FROM blocks WHERE workspace_id = ? AND deleted = 0
       AND json_extract(properties_json, '$."${LAST_SYNCED_PROP}"') IS NOT NULL`,
    [WS],
  )
  expect(rows.length).toBeLessThanOrEqual(1)
  return rows.length ? JSON.parse(rows[0].properties_json)[LAST_SYNCED_PROP] : undefined
}

/** A page the user already has, holding `name` as its alias. */
const createRivalPage = async (id: string, name: string, orderKey = 'a1'): Promise<void> => {
  await repo.tx(async tx => {
    await tx.create({id, workspaceId: WS, parentId: null, orderKey, content: name})
    await tx.setProperty(id, aliasesProp, [name])
    await repo.addTypeInTx(tx, id, PAGE_TYPE, {}, repo.snapshotTypeRegistries())
  }, {scope: ChangeScope.BlockDefault})
}

describe('readwise sync — a tick with nothing new', () => {
  it('asks for no write transaction once the library is in place', async () => {
    await syncWith(book(1, 'Deep Work', 11))
    expect(aliasesOf(await repo.load(rootId()))).toEqual([ROOT_ALIAS])

    expect(await writesDuring(() => syncWith())).toBe(0)
    // The tick did run: it asked Readwise for what changed since the last sync.
    expect(requestedSince).toHaveLength(2)
  })

  it('asks for none while the root name and a document title stay contested', async () => {
    await createRivalPage('library-rival', ROOT_ALIAS, 'a1')
    await createRivalPage('title-rival', 'Deep Work', 'a2')
    await syncWith(book(1, 'Deep Work', 11))
    // Both states the tick re-examines every time: the root yielded its name,
    // and the document is parked on a fallback with a conflict to offer.
    expect(aliasesOf(await repo.load(rootId()))).toEqual([])
    expect(await unresolvedAliasConflicts(repo, WS)).toHaveLength(1)

    expect(await writesDuring(() => syncWith())).toBe(0)
    // The silent tick swallows a throw, so "no writes" alone would also pass
    // for a tick that died before the fetch.
    expect(requestedSince).toHaveLength(2)
    // Still offered — the scan is a read now, not gone.
    expect(await writesDuring(async () => {
      expect(await unresolvedAliasConflicts(repo, WS)).toHaveLength(1)
    })).toBe(0)
  })

  it('keeps the cursor where the last import left it', async () => {
    await syncWith(book(1, 'Deep Work', 11))
    const cursor = await storedLastSynced()
    expect(cursor).toBeDefined()

    await syncWith()
    await syncWith()

    expect(await storedLastSynced()).toBe(cursor)
    expect(requestedSince).toEqual([null, cursor, cursor])
  })
})

describe('readwise sync — a tick that brings something', () => {
  it('imports the new highlights and advances the cursor', async () => {
    await syncWith(book(1, 'Deep Work', 11))
    const first = await storedLastSynced()

    vi.useFakeTimers({toFake: ['Date'], now: Date.parse(first!) + 60_000})
    try {
      await syncWith(book(2, 'Digital Minimalism', 21))
    } finally {
      vi.useRealTimers()
    }

    const doc = await repo.load(pluginBlockId(WS, READWISE_NS, 'book:2'))
    expect(doc?.content).toBe('Digital Minimalism')
    expect(await storedLastSynced()).toBe(new Date(Date.parse(first!) + 60_000).toISOString())
    expect(requestedSince).toEqual([null, first])
  })

  it('imports a book whose every text holds half an emoji', async () => {
    await syncWith({
      user_book_id: 1, title: 'a\ud83d', author: 'b\ud83d', highlights: [{id: 11, text: 'c\ud83d', note: 'd\ud83d'}],
    })

    expect((await repo.load(pluginBlockId(WS, READWISE_NS, 'book:1')))?.content).toBe('a\ufffd')
    expect((await repo.load(pluginBlockId(WS, READWISE_NS, 'hl:11:note')))?.content).toBe('d\ufffd')
    expect(await storedLastSynced()).toBeDefined()
  })

  it('stamps the cursor with the time the export was asked for, not when the import finished', async () => {
    const start = Date.parse('2026-12-01T10:00:00.000Z')
    vi.useFakeTimers({toFake: ['Date'], now: start})
    try {
      // The import takes a minute: anything Readwise records in that minute
      // was not in this export, and must be in the next one.
      vi.mocked(fetch).mockImplementationOnce(async () => {
        vi.setSystemTime(start + 60_000)
        return new Response(JSON.stringify({results: [book(1, 'Deep Work', 11)], nextPageCursor: null}))
      })
      await runSync(repo, {silent: true})
    } finally {
      vi.useRealTimers()
    }

    expect(await storedLastSynced()).toBe(new Date(start).toISOString())
  })
})

describe('readwise sync — supplemental books', () => {
  const supplemental = (userBookId: number, title: string, highlightId: number) =>
    ({...book(userBookId, title, highlightId), category: 'supplementals'})

  it('imports the books beside one and leaves it out', async () => {
    await syncWith(supplemental(1, 'Outliers', 11), book(2, 'Deep Work', 21))

    expect((await repo.load(pluginBlockId(WS, READWISE_NS, 'book:2')))?.content).toBe('Deep Work')
    expect(await repo.load(pluginBlockId(WS, READWISE_NS, 'book:1'))).toBeNull()
    expect(await repo.load(pluginBlockId(WS, READWISE_NS, 'hl:11'))).toBeNull()
  })

  it('writes nothing for an export that holds only those', async () => {
    await syncWith(book(2, 'Deep Work', 21))

    expect(await writesDuring(() => syncWith(supplemental(1, 'Outliers', 11)))).toBe(0)
    expect(requestedSince).toHaveLength(2)
  })
})

describe('readwise sync — a book that will not write', () => {
  /** A record whose import throws before it writes anything. */
  const brokenBook = (userBookId: number, title: string) =>
    ({user_book_id: userBookId, title, highlights: [null]})

  it('costs only itself, holds the cursor, and says which book failed', async () => {
    await syncWith(book(1, 'Deep Work', 11))
    const cursor = await storedLastSynced()
    vi.spyOn(console, 'error').mockImplementation(() => {})

    await syncWith(brokenBook(2, 'Broken Book'), book(3, 'Digital Minimalism', 31))

    // The book after the failed one still lands.
    expect((await repo.load(pluginBlockId(WS, READWISE_NS, 'book:3')))?.content)
      .toBe('Digital Minimalism')
    expect(await repo.load(pluginBlockId(WS, READWISE_NS, 'book:2'))).toBeNull()
    // The cursor is the only thing that brings the failed book back.
    expect(await storedLastSynced()).toBe(cursor)
    await syncWith()
    expect(requestedSince.at(-1)).toBe(cursor)
    // Reported on a silent sync too, counted from what landed.
    const failures = vi.mocked(showProgress).mock.results
      .flatMap(result => result.value.fail.mock.calls.map((call: unknown[]) => call[0]))
    expect(failures).toEqual([expect.stringMatching(
      /^Readwise: synced 1 book\(s\), 1 highlight\(s\) — 1 failed \(Broken Book\)/,
    )])
  })
})

describe('readwise library root — written only when it is not already in place', () => {
  it('creates the root on the first sync', async () => {
    const id = await ensureRoot(repo, WS)

    const root = await repo.load(id)
    expect(root?.content).toBe(ROOT_ALIAS)
    expect(getBlockTypes(root!)).toEqual(expect.arrayContaining([PAGE_TYPE, LIBRARY_TYPE]))
    expect(aliasesOf(root)).toEqual([ROOT_ALIAS])
  })

  it('restores a deleted root', async () => {
    const id = await ensureRoot(repo, WS)
    await repo.tx(tx => tx.delete(id), {scope: ChangeScope.BlockDefault})

    await ensureRoot(repo, WS)

    const root = await repo.load(id)
    expect(root?.deleted).toBe(false)
    expect(aliasesOf(root)).toEqual([ROOT_ALIAS])
  })

  /** A live root missing one piece of what `ensureRoot` gives it — the shape a
   *  hand edit, or a root that predates one of the tags, leaves behind. */
  const strip = async (edit: (properties: Record<string, unknown>) => void) => {
    const id = await ensureRoot(repo, WS)
    const row = await repo.load(id)
    const properties = {...row!.properties}
    edit(properties)
    await repo.tx(tx => tx.update(id, {properties}), {scope: ChangeScope.BlockDefault})
    return id
  }
  const typesWithout = (typeId: string) => (properties: Record<string, unknown>) => {
    const held = typesProp.codec.decode(properties[typesProp.name]) as readonly string[]
    properties[typesProp.name] = typesProp.codec.encode(held.filter(t => t !== typeId))
  }

  it.each([
    ['the page type', typesWithout(PAGE_TYPE)],
    ['the library type', typesWithout(LIBRARY_TYPE)],
  ])('puts back %s', async (_label, edit) => {
    const id = await strip(edit)

    await ensureRoot(repo, WS)

    expect(getBlockTypes((await repo.load(id))!)).toEqual(expect.arrayContaining([PAGE_TYPE, LIBRARY_TYPE]))
  })

  it('names a root whose alias bag was lost', async () => {
    const id = await strip(properties => { delete properties[aliasesProp.name] })
    expect((await repo.load(id))!.properties[aliasesProp.name]).toBeUndefined()

    await ensureRoot(repo, WS)

    expect(aliasesOf(await repo.load(id))).toEqual([ROOT_ALIAS])
  })

  it('re-decides the reclaim inside its transaction rather than trusting the read before it', async () => {
    await createRivalPage('rival', ROOT_ALIAS)
    const id = await ensureRoot(repo, WS)
    await repo.tx(tx => tx.setProperty('rival', aliasesProp, []), {scope: ChangeScope.BlockDefault})

    // The read ahead of the transaction sees the name free; by the time the
    // transaction runs, the rival holds it again.
    const tx = repo.tx.bind(repo)
    vi.spyOn(repo, 'tx').mockImplementationOnce(async (fn, opts) => {
      await tx(t => t.setProperty('rival', aliasesProp, [ROOT_ALIAS]), {scope: ChangeScope.BlockDefault})
      return tx(fn, opts)
    })
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    await ensureRoot(repo, WS)

    // The one transaction asked for is the reclaim the read let through.
    expect(repo.tx).toHaveBeenCalledTimes(1)
    expect(aliasesOf(await repo.load(id))).toEqual([])
    // Refused by the transaction's own check, not by the uniqueness trigger
    // throwing out of a write it should never have attempted.
    expect(consoleError).not.toHaveBeenCalled()
  })
})

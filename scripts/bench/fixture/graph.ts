/**
 * The graph every suite measures against: one the app could have produced, at
 * the size asked for.
 *
 * Built the way a second device gets its copy. The production writers make a
 * template on one database (pages with aliases, nested notes, inline and
 * whole-block references, todos, dates), the template is cloned under fresh
 * ids and renamed pages, and the production sync observer drains the clones
 * into a second database. So every derived row, index entry and property child
 * is what the app itself would hold.
 *
 * The workspace is the local-only personal workspace of {@link BENCH_USER}, so
 * the same database file opens in a signed-in-locally browser tab.
 *
 * Built once per size and schema into the system temp directory; later opens
 * copy it. `--rebuild` replaces it.
 */

import {createHash} from 'node:crypto'
import {existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {ChangeScope, type Tx} from '@/data/api'
import {aliasesProp} from '@/data/properties.js'
import {PAGE_TYPE} from '@/data/blockTypes.js'
import {runAnalyzeTables} from '@/data/maintenance.js'
import {resolveAnalyzeTables, resolveLocalSchemaContributions} from '@/data/localSchema.js'
import {ensureLocalPersonalWorkspace} from '@/data/workspaces.js'
import {noteColdFirstSync} from '@/data/workspaceFirstSync.js'
import type {Repo} from '@/data/repo.js'
import {createTestDb, type TestDb} from '@/data/test/createTestDb.js'
import {createTestRepo} from '@/data/test/createTestRepo.js'
import {resolveFacetRuntimeSync} from '@/facets/facet.js'
import {staticDataExtensions} from '@/extensions/staticDataExtensions.js'
import {openWorkspaceData} from '@/bootstrap/openWorkspaceData.js'
import {dailyNoteBlockId, getOrCreateDailyNote} from '@/plugins/daily-notes/dailyNotes.js'
import {statusProp, TODO_TYPE} from '@/plugins/todo/schema.js'
import {cloneRows, readRows, stageRows, type StoredRow} from './cloneRows.js'

/** Bump when the shape built below changes: a cached graph is keyed on it. */
const SHAPE = 2

export const BENCH_USER = {id: 'bench-user', name: 'Bench'}

const UNITS = 40
const BLOCKS_PER_UNIT = 24
/** Days of journal, ending on {@link LAST_DAY}. */
const DAYS = 60
const LAST_DAY = '2026-06-30'
const LONG_PAGE_BLOCKS = 1500
/** Backlinks to these grow with the graph: every copy of the template names
 *  `hubSmall` once and `hubLarge` ten times. The long page adds 500 more to
 *  `hubLarge`. */
const HUBS = {hubLarge: 'Hub large', hubSmall: 'Hub small'} as const

export interface GraphManifest {
  workspaceId: string
  blocks: number
  /** 500 backlinks and more, against a handful on `hubSmall`. */
  hubLarge: string
  hubSmall: string
  /** {@link LONG_PAGE_BLOCKS} blocks, three levels deep, a third with links. */
  longPage: string
  /** An ordinary page of the first copy and its first child. */
  page: string
  pageChild: string
  /** Journal days, oldest first, as `[iso, block id]`. */
  days: [string, string][]
}

const isoDay = (back: number): string =>
  new Date(Date.parse(`${LAST_DAY}T00:00:00Z`) - back * 86_400_000).toISOString().slice(0, 10)

/** Deferred jobs start on `setTimeout(0)` in Node, and their drains wait only
 *  for jobs that have started. */
export const settleRepo = async (repo: Repo): Promise<void> => {
  for (let i = 0; i < 4; i++) {
    await new Promise(resolve => setTimeout(resolve, 5))
    await repo.awaitDeferredWork()
    await repo.awaitProcessors()
  }
}

/** A Repo wired as the app's, on the bench workspace. `db` may be wrapped. */
export const openRepo = (db: TestDb['db'], workspaceId: string | null, options: {observer?: boolean} = {}): Repo => {
  const {repo} = createTestRepo({db, user: BENCH_USER, appGenerators: true, startSyncObserver: false})
  repo.setFacetRuntime(resolveFacetRuntimeSync(staticDataExtensions))
  if (workspaceId) repo.setActiveWorkspaceId(workspaceId)
  if (options.observer) repo.startSyncObserver()
  return repo
}

/** The timers a Repo leaves armed would fire after its database closes. */
export const releaseRepo = async (repo: Repo): Promise<void> => {
  await settleRepo(repo)
  repo.cancelDelayedProcessors()
  repo.stopSyncObserver()
}

const createPage = async (repo: Repo, tx: Tx, workspaceId: string, title: string, orderKey: string): Promise<string> => {
  const id = await tx.create({workspaceId, parentId: null, orderKey, content: title})
  await repo.addTypeInTx(tx, id, PAGE_TYPE)
  await tx.setProperty(id, aliasesProp, [title])
  return id
}

const PROSE = [
  'Went through the draft again and moved the second section up front.',
  'The **estimate** still looks low; add a week for review and `rollout`.',
  'Rough notes, not checked against the source yet.',
  'Ask whether the numbers include returns, and what changed since spring.',
]

/** All unit pages first: a reference to a page that does not exist creates it. */
const buildUnitPages = (repo: Repo, workspaceId: string) => repo.tx(async tx => {
  const pages: string[] = []
  for (let unit = 0; unit < UNITS; unit++) {
    pages.push(await createPage(repo, tx, workspaceId, `Topic-${unit}`, `m${String(unit).padStart(3, '0')}`))
  }
  return pages
}, {scope: ChangeScope.BlockDefault})

const buildUnit = (repo: Repo, workspaceId: string, page: string, unit: number) => repo.tx(async tx => {
  let section = page
  for (let n = 0; n < BLOCKS_PER_UNIT; n++) {
    const orderKey = `a${String(n).padStart(2, '0')}`
    const parentId = n % 6 === 0 ? page : section
    const content = (() => {
      switch (n % 8) {
        case 1: return `See [[Topic-${(unit + n) % UNITS}]] before the next round`
        case 3: return `[[Topic-${(unit + 2 * n) % UNITS}]]`
        case 5: return `On [[${isoDay((unit * 7 + n) % DAYS)}]]: ${PROSE[n % PROSE.length]}`
        case 7: return unit % 4 === 0 && n === 7 ? `Filed under [[${HUBS.hubLarge}]]`
          : unit === 1 && n === 15 ? `Filed under [[${HUBS.hubSmall}]]` : PROSE[n % PROSE.length]
        default: return `Topic-${unit} note ${n}. ${PROSE[n % PROSE.length]}`
      }
    })()
    const id = await tx.create({workspaceId, parentId, orderKey, content})
    if (n % 6 === 0) section = id
    if (n % 6 === 4) {
      await repo.addTypeInTx(tx, id, TODO_TYPE)
      await tx.setProperty(id, statusProp, n % 12 === 4 ? 'open' : 'done')
    }
  }
}, {scope: ChangeScope.BlockDefault})

const buildLongPage = (repo: Repo, workspaceId: string) => repo.tx(async tx => {
  const page = await createPage(repo, tx, workspaceId, 'Long page', 'c0')
  let [top, middle] = [page, page]
  for (let n = 0; n < LONG_PAGE_BLOCKS; n++) {
    const level = n % 15 === 0 ? 0 : n % 5 === 0 ? 1 : 2
    const id = await tx.create({
      workspaceId,
      parentId: [page, top, middle][level],
      orderKey: `a${String(n).padStart(5, '0')}`,
      content: n % 3 === 0 ? `Row ${n}, see [[${HUBS.hubLarge}]] and [[${isoDay(n % DAYS)}]]` : `Row ${n}. ${PROSE[n % PROSE.length]}`,
    })
    if (level === 0) top = middle = id
    if (level === 1) middle = id
  }
  return page
}, {scope: ChangeScope.BlockDefault})

interface Template {
  /** Rows every copy repeats under fresh ids. */
  unit: StoredRow[]
  /** Rows all copies share: seeds, journal, hubs, the long page. */
  shared: StoredRow[]
  manifest: Omit<GraphManifest, 'blocks'>
}

const buildTemplate = async (db: TestDb['db']): Promise<Template> => {
  const repo = openRepo(db, null)
  const {workspace: {id: workspaceId}} = await ensureLocalPersonalWorkspace(repo)
  repo.setActiveWorkspaceId(workspaceId)
  await Promise.all(await openWorkspaceData(repo, workspaceId))
  await settleRepo(repo)

  const days: [string, string][] = []
  for (let back = DAYS - 1; back >= 0; back--) {
    const iso = isoDay(back)
    await getOrCreateDailyNote(repo, workspaceId, iso)
    days.push([iso, dailyNoteBlockId(workspaceId, iso)])
  }
  const [hubLarge, hubSmall] = await repo.tx(async tx => [
    await createPage(repo, tx, workspaceId, HUBS.hubLarge, 'b0'),
    await createPage(repo, tx, workspaceId, HUBS.hubSmall, 'b1'),
  ], {scope: ChangeScope.BlockDefault})
  const longPage = await buildLongPage(repo, workspaceId)
  await settleRepo(repo)
  const shared = await readRows(db)

  const pages = await buildUnitPages(repo, workspaceId)
  for (const [unit, page] of pages.entries()) await buildUnit(repo, workspaceId, page, unit)
  await releaseRepo(repo)
  const sharedIds = new Set(shared.map(row => row.id))
  const rows = await readRows(db)
  const unit = rows.filter(row => !sharedIds.has(row.id))
  const pageChild = unit.find(row => row.parent_id === pages[0] && String(row.content).startsWith('Topic-0 note 0'))
  if (!pageChild) throw new Error('The first unit page has no first note')
  return {
    unit,
    shared: rows.filter(row => sharedIds.has(row.id)),
    manifest: {workspaceId, hubLarge, hubSmall, longPage, page: pages[0], pageChild: String(pageChild.id), days},
  }
}

const buildGraph = async (blocks: number, into: string): Promise<void> => {
  const first = await createTestDb()
  const second = await createTestDb()
  try {
    const {unit, shared, manifest} = await buildTemplate(first.db)
    const copies = Math.max(1, Math.round((blocks - shared.length) / unit.length))
    const {rows, idIn} = cloneRows(unit, copies, (text, copy) => text.replace(/Topic-(\d+)/g, `Topic-$1-${copy}`))

    const seedRepo = openRepo(second.db, null)
    await ensureLocalPersonalWorkspace(seedRepo)
    await releaseRepo(seedRepo)
    await stageRows(second.db, [...shared, ...rows])
    await noteColdFirstSync(second.db, manifest.workspaceId)
    const repo = openRepo(second.db, manifest.workspaceId, {observer: true})
    const release = repo.holdBulkSyncLoad(manifest.workspaceId)
    await repo.flushSyncObserver()
    release()
    await repo.flushSyncObserver()
    await Promise.all(await openWorkspaceData(repo, manifest.workspaceId))
    await releaseRepo(repo)
    // Named here because a process that only copied its schema has not recorded
    // the plugins' tables as installed.
    await runAnalyzeTables(second.db,
      resolveAnalyzeTables(resolveLocalSchemaContributions(staticDataExtensions)).map(table => table.name))
    const count = await second.db.get<{n: number}>('SELECT count(*) AS n FROM blocks')
    await second.db.execute('PRAGMA wal_checkpoint(TRUNCATE)')
    const complete: GraphManifest = {
      ...manifest, blocks: count.n, page: idIn(0, manifest.page), pageChild: idIn(0, manifest.pageChild),
    }
    await second.db.close()
    writeFileSync(join(second.dir, 'manifest.json'), JSON.stringify(complete))
    rmSync(into, {recursive: true, force: true})
    renameSync(second.dir, into)
  } finally {
    await first.cleanup()
    await second.cleanup()
  }
}

const schemaKey = async (): Promise<string> => {
  const {db, cleanup} = await createTestDb()
  try {
    const rows = await db.getAll<{sql: string}>('SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name')
    return createHash('sha256').update(JSON.stringify([SHAPE, rows])).digest('hex').slice(0, 12)
  } finally {
    await cleanup()
  }
}

/** The closed directory of a graph of about `blocks` blocks: `test.db` and
 *  `manifest.json`. Do not open it in place; copies come from it. */
export const graphDir = async (blocks: number, {rebuild = false} = {}): Promise<string> => {
  const root = join(tmpdir(), 'km-bench-graphs')
  mkdirSync(root, {recursive: true})
  const dir = join(root, `${blocks}-${await schemaKey()}`)
  if (rebuild || !existsSync(join(dir, 'manifest.json'))) {
    console.error(`building a ${blocks}-block graph …`)
    await buildGraph(blocks, dir)
  }
  return dir
}

export const readManifest = (dir: string): GraphManifest =>
  JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as GraphManifest

/** A private copy of the graph. */
export const openGraph = async (blocks: number, options?: {rebuild?: boolean}): Promise<Awaited<ReturnType<typeof createTestDb>> & {manifest: GraphManifest}> => {
  const dir = await graphDir(blocks, options)
  return {...await createTestDb({from: dir}), manifest: readManifest(dir)}
}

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
 * Two builds from one source hold the same block rows, so that counts agree
 * between checkouts: ids, times and the jitter in order keys come from
 * {@link reproducibleGenerators} and `fixJitter`, never from the machine.
 *
 * The workspace is the local-only personal workspace of {@link BENCH_USER}, so
 * the same database file opens in a signed-in-locally browser tab.
 */

import {createHash} from 'node:crypto'
import {constants, cpSync, readFileSync, writeFileSync} from 'node:fs'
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
import {createTestRepo, type CreateTestRepoOptions} from '@/data/test/createTestRepo.js'
import {resolveFacetRuntimeSync} from '@/facets/facet.js'
import {staticDataExtensions} from '@/extensions/staticDataExtensions.js'
import {openWorkspaceData} from '@/bootstrap/openWorkspaceData.js'
import {dailyNoteBlockId, getOrCreateDailyNote} from '@/plugins/daily-notes/dailyNotes.js'
import {statusProp, TODO_TYPE} from '@/plugins/todo/schema.js'
import {cachedDir} from '../core/cache.js'
import {holdHandles} from '../core/handles.js'
import type {Probe} from '../core/measure.js'
import {repoProbe, writeFootprintProbe} from '../core/repoProbe.js'
import {SqlProbe} from '../core/sqlProbe.js'
import {cloneRows, readRows, scatteredId, stageRows, type StoredRow} from './cloneRows.js'
import {fixJitter} from './fixJitter.js'

/** Bump when the shape built below changes: a cached graph is keyed on it. */
const SHAPE = 4
/** The sizes one run of every suite opens. */
const KEPT_GRAPHS = 3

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

/** Waits for what a Repo does by itself after a write, and drops what it puts
 *  off for seconds, which would run in whichever case is open by then. */
export const settleRepo = async (repo: Repo): Promise<void> => {
  // Deferred jobs start on `setTimeout(0)` in Node, and their drains wait only
  // for jobs that have started.
  for (let i = 0; i < 4; i++) {
    await new Promise(resolve => setTimeout(resolve, 5))
    await repo.awaitDeferredWork()
    await repo.awaitProcessors()
  }
  repo.cancelDelayedProcessors()
}

type Generators = Pick<CreateTestRepoOptions, 'now' | 'newId' | 'newTxSeq'>

/** Shared by every Repo of one build, whose ids must not meet. */
const reproducibleGenerators = (): Generators => {
  let [at, ids, txs] = [Date.parse(`${LAST_DAY}T12:00:00Z`), 0, 0]
  return {now: () => ++at, newId: () => scatteredId(0xffff, ids++), newTxSeq: () => ++txs}
}

interface RepoOptions {
  observer?: boolean
  /** Instead of the app's own. */
  generators?: Generators
}

/** A Repo wired as the app's, on the bench workspace. `db` may be wrapped. */
export const openRepo = (db: TestDb['db'], workspaceId: string | null, {observer, generators}: RepoOptions = {}): Repo => {
  const {repo} = createTestRepo({
    db, user: BENCH_USER, startSyncObserver: false,
    ...(generators ? {...generators, blockIdPolicy: 'canonical'} : {appGenerators: true}),
  })
  repo.setFacetRuntime(resolveFacetRuntimeSync(staticDataExtensions))
  if (workspaceId) repo.setActiveWorkspaceId(workspaceId)
  if (observer) repo.startSyncObserver()
  return repo
}

/** Leaves nothing running that would use the database after it closes. */
export const releaseRepo = async (repo: Repo): Promise<void> => {
  await settleRepo(repo)
  repo.stopSyncObserver()
}

/** A device's own personal workspace, just created, with its opening done. */
export const openFreshWorkspace = async (db: TestDb['db'], generators?: Generators) => {
  const repo = openRepo(db, null, {generators})
  const {workspace: {id: workspaceId}} = await ensureLocalPersonalWorkspace(repo)
  repo.setActiveWorkspaceId(workspaceId)
  await Promise.all(await openWorkspaceData(repo, workspaceId))
  await settleRepo(repo)
  return {repo, workspaceId}
}

/** Applies `rows` as another device's first sync of the workspace does.
 *  `noted` records it as one, as the app does before it starts: without that
 *  the open's reconcile rescans every row. */
export const receiveFirstSync = async (
  db: TestDb['db'], workspaceId: string, rows: readonly StoredRow[], {generators, noted = true}: {generators?: Generators; noted?: boolean} = {},
): Promise<Repo> => {
  const seedRepo = openRepo(db, null, {generators})
  await ensureLocalPersonalWorkspace(seedRepo)
  await releaseRepo(seedRepo)
  await stageRows(db, rows)
  if (noted) await noteColdFirstSync(db, workspaceId)
  // Not the active workspace until every row is in: a Repo at once mints the
  // definitions it misses there, as many as it can before their own rows land.
  const repo = openRepo(db, null, {observer: true, generators})
  const release = repo.holdBulkSyncLoad(workspaceId)
  await repo.flushSyncObserver()
  release()
  await repo.flushSyncObserver()
  repo.setActiveWorkspaceId(workspaceId)
  return repo
}

export const createPage = async (repo: Repo, tx: Tx, workspaceId: string, title: string, orderKey: string): Promise<string> => {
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

const buildTemplate = async (db: TestDb['db'], generators: Generators): Promise<Template> => {
  const {repo, workspaceId} = await openFreshWorkspace(db, generators)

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

/** Writes `test.db`, closed, and `manifest.json` into the directory `into`. */
export const buildGraph = async (blocks: number, into: string): Promise<void> => {
  const restoreJitter = fixJitter()
  const generators = reproducibleGenerators()
  const first = await createTestDb()
  const second = await createTestDb()
  try {
    const {unit, shared, manifest} = await buildTemplate(first.db, generators)
    const copies = Math.max(1, Math.round((blocks - shared.length) / unit.length))
    const {rows, idIn} = cloneRows(unit, copies, (text, copy) => text.replace(/Topic-(\d+)/g, `Topic-$1-${copy}`))

    const repo = await receiveFirstSync(second.db, manifest.workspaceId, [...shared, ...rows], {generators})
    await Promise.all(await openWorkspaceData(repo, manifest.workspaceId))
    await releaseRepo(repo)
    // Named here because a process that only copied its schema has not recorded
    // the plugins' tables as installed.
    await runAnalyzeTables(second.db,
      resolveAnalyzeTables(resolveLocalSchemaContributions(staticDataExtensions)).map(table => table.name))
    const count = await second.db.get<{n: number}>('SELECT count(*) AS n FROM blocks')
    await second.db.execute('PRAGMA wal_checkpoint(TRUNCATE)')
    await second.db.close()
    cpSync(join(second.dir, 'test.db'), join(into, 'test.db'), {mode: constants.COPYFILE_FICLONE})
    writeFileSync(join(into, 'manifest.json'), JSON.stringify({
      ...manifest, blocks: count.n, page: idIn(0, manifest.page), pageChild: idIn(0, manifest.pageChild),
    } satisfies GraphManifest))
  } finally {
    restoreJitter()
    await first.cleanup()
    await second.cleanup()
  }
}

/** Of the schema the graph was written under, not of the code that wrote it. */
export const graphKey = async (blocks: number): Promise<string> => {
  const {db, cleanup} = await createTestDb()
  try {
    const rows = await db.getAll<{sql: string}>('SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name')
    return `${blocks}-${createHash('sha256').update(JSON.stringify([SHAPE, rows])).digest('hex').slice(0, 12)}`
  } finally {
    await cleanup()
  }
}

/** The cached graph of about `blocks` blocks, which other runs may replace:
 *  copy the directory before reading any of it, the manifest included. */
export const cachedGraph = async (blocks: number): Promise<string> =>
  cachedDir('graphs', await graphKey(blocks), KEPT_GRAPHS, async into => {
    console.error(`building a ${blocks}-block graph …`)
    await buildGraph(blocks, into)
  })

export const readManifest = (dir: string): GraphManifest =>
  JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as GraphManifest

export interface OpenGraph {
  /** No probe counts what goes through this handle. */
  db: TestDb['db']
  dir: string
  manifest: GraphManifest
}

/** Runs `body` on a private copy of the graph. */
export const withGraph = async <T>(blocks: number, body: (graph: OpenGraph) => Promise<T>): Promise<T> => {
  const {db, dir, cleanup} = await createTestDb({from: await cachedGraph(blocks)})
  try {
    return await body({db, dir, manifest: readManifest(dir)})
  } finally {
    await cleanup()
  }
}

export interface OpenRepo extends OpenGraph {
  repo: Repo
  sql: SqlProbe
  /** `sql`, the Repo's own counters, and what it left in the database. */
  probes: readonly Probe[]
  settle: () => Promise<void>
}

/** Leaves applying synced rows to `flushSyncObserver`: the observer's own timer
 *  adds a look at its queue or does not, by when it fires. */
const holdSyncTimer = (db: TestDb['db']): void => {
  const onChange = db.onChange.bind(db) as (...args: unknown[]) => () => void
  Object.assign(db, {
    onChange: (handler: unknown, options?: {tables?: string[]}) =>
      options?.tables?.includes('blocks_synced_changes') ? () => {} : onChange(handler, options),
  })
}

/** Runs `body` with a Repo at rest on a private copy of the graph. */
export const withRepo = <T>(
  {blocks, observer}: {blocks: number; observer?: boolean}, body: (open: OpenRepo) => Promise<T>,
): Promise<T> => withGraph(blocks, async graph => {
  const {db, manifest: {workspaceId}} = graph
  const sql = new SqlProbe()
  holdSyncTimer(db)
  const repo = openRepo(sql.wrap(db), workspaceId, {observer})
  const settle = () => settleRepo(repo)
  try {
    holdHandles(repo.handleStore)
    await repo.whenPropertyDefinitionsReady(workspaceId)
    await settle()
    return await body({...graph, repo, sql, settle, probes: [sql, repoProbe(repo), writeFootprintProbe(db)]})
  } finally {
    await releaseRepo(repo)
  }
})

/**
 * The graph every suite measures against: one the app could have produced, at
 * the size asked for.
 *
 * Built the way a second device gets its copy. The production writers make a
 * template on one database (`content.ts` has what is in it), the template is
 * cloned under fresh ids, renamed pages and other days, and the production sync
 * observer drains the clones into a second database. So every derived row,
 * index entry and property child is what the app itself would hold.
 *
 * Two builds from one source hold the same block rows, so that counts agree
 * between checkouts: ids, times and the jitter in order keys come from
 * {@link reproducibleGenerators} and `fixJitter`, never from the machine.
 *
 * The workspace is the local-only personal workspace of {@link BENCH_USER}, so
 * the same database file opens in a signed-in-locally browser tab.
 */

import {createHash} from 'node:crypto'
import {readFileSync, renameSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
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
import {cachedDir} from '../core/cache.js'
import {holdHandles} from '../core/handles.js'
import type {Probe} from '../core/measure.js'
import {repoProbe, writeFootprintProbe} from '../core/repoProbe.js'
import {SqlProbe} from '../core/sqlProbe.js'
import {calendarFor, dayShifter, LAST_DAY, writeDailyNotes, type Calendar, type Day} from './calendar.js'
import {cloneRows, readRows, scatteredId, stageRows, type StoredRow} from './cloneRows.js'
import {writeShared, writeUnits, type Shared} from './content.js'
import {fixJitter} from './fixJitter.js'

/** Bump when the shape built below changes: a cached graph is keyed on it. */
const SHAPE = 5
/** The sizes one run of every suite opens. */
const KEPT_GRAPHS = 3

export const BENCH_USER = {id: 'bench-user', name: 'Bench'}

/** Copies of the template cloned and staged at once: all of a large graph's
 *  rows do not fit in memory together. */
const COPIES_PER_BATCH = 10

export interface GraphManifest extends Shared {
  workspaceId: string
  blocks: number
  /** An ordinary page of the first copy and its first child. */
  page: string
  pageChild: string
  /** Journal days, oldest first, as `[iso, block id]`. The last is the graph's
   *  today: the `now` to ask for due cards with. */
  days: Day[]
  /** Daily notes after the last day, in order. Only cards not yet due name them. */
  upcoming: Day[]
}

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

/** Applies `batches` of rows as another device's first sync of the workspace does.
 *  `noted` records it as one, as the app does before it starts: without that
 *  the open's reconcile rescans every row. */
export const receiveFirstSync = async (
  db: TestDb['db'], workspaceId: string, batches: Iterable<readonly StoredRow[]>, {generators, noted = true}: {generators?: Generators; noted?: boolean} = {},
): Promise<Repo> => {
  const seedRepo = openRepo(db, null, {generators})
  await ensureLocalPersonalWorkspace(seedRepo)
  await releaseRepo(seedRepo)
  for (const rows of batches) await stageRows(db, rows)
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

interface Template {
  /** Rows every copy repeats under fresh ids. */
  unit: StoredRow[]
  /** Rows all copies share: seeds, journal, hubs, the long and typical pages. */
  shared: StoredRow[]
  calendar: Calendar
  manifest: Omit<GraphManifest, 'blocks'>
}

const buildTemplate = async (db: TestDb['db'], blocks: number, generators: Generators): Promise<Template> => {
  const {repo, workspaceId} = await openFreshWorkspace(db, generators)
  const calendar = calendarFor(workspaceId, blocks)
  await writeDailyNotes(repo, calendar)
  const pages = await writeShared(repo, calendar)
  await settleRepo(repo)
  const sharedIds = new Set((await readRows(db)).map(row => row.id))

  const [page] = await writeUnits(repo, calendar, pages.agent)
  await releaseRepo(repo)
  const rows = await readRows(db)
  const unit = rows.filter(row => !sharedIds.has(row.id))
  const pageChild = unit.find(row => row.parent_id === page && String(row.content).startsWith('Topic-0 note 0'))
  if (!pageChild) throw new Error('The first unit page has no first note')
  return {
    unit,
    shared: rows.filter(row => sharedIds.has(row.id)),
    calendar,
    manifest: {...pages, workspaceId, page, pageChild: String(pageChild.id), days: calendar.journal, upcoming: calendar.upcoming},
  }
}

/** Writes `test.db`, closed, and `manifest.json` into the directory `into`. */
export const buildGraph = async (blocks: number, into: string): Promise<void> => {
  const restoreJitter = fixJitter()
  const generators = reproducibleGenerators()
  const first = await createTestDb()
  const second = await createTestDb()
  try {
    const {unit, shared, calendar, manifest} = await buildTemplate(first.db, blocks, generators)
    const copies = Math.max(1, Math.round((blocks - shared.length) / unit.length))
    const shiftDays = dayShifter(calendar)
    const cloned = (count: number, from: number) => cloneRows(unit, count,
      (text, copy) => shiftDays(text, copy).replace(/Topic-(\d+)/g, `Topic-$1-${copy}`), from)
    const batches = function* () {
      yield shared
      for (let from = 0; from < copies; from += COPIES_PER_BATCH) yield cloned(Math.min(COPIES_PER_BATCH, copies - from), from).rows
    }

    const repo = await receiveFirstSync(second.db, manifest.workspaceId, batches(), {generators})
    await Promise.all(await openWorkspaceData(repo, manifest.workspaceId))
    await releaseRepo(repo)
    // Named here because a process that only copied its schema has not recorded
    // the plugins' tables as installed.
    await runAnalyzeTables(second.db,
      resolveAnalyzeTables(resolveLocalSchemaContributions(staticDataExtensions)).map(table => table.name))
    const count = await second.db.get<{n: number}>('SELECT count(*) AS n FROM blocks')
    await second.db.execute('PRAGMA wal_checkpoint(TRUNCATE)')
    await second.db.close()
    // Not copied: a large graph would need twice its size on disk.
    renameSync(join(second.dir, 'test.db'), join(into, 'test.db'))
    const {idIn} = cloned(0, 0)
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

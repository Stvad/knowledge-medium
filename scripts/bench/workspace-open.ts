/**
 * First-open benchmark: how long each workspace-open pass takes right after a
 * large workspace's first sync, and how long a trivial read waits meanwhile.
 *
 * Run with:
 *   pnpm exec vite-node --config vitest.config.ts scripts/bench/workspace-open.ts --rows 200000
 *
 * The fixture is written by the production writers on one device (a template
 * of pages with inline references, whole-reference rows, a daily-note `ref`
 * property as owner cell + field row + value row), then cloned with fresh ids
 * and renamed aliases to the requested size. A second device stages every row
 * into `blocks_synced` and drains it with the production deps (arrival-time
 * reference-target derivation included), as a first sync does. Then each pass
 * `openWorkspaceData` schedules runs ALONE, with a probe issuing `SELECT 1`
 * every 25 ms on the same database and recording how long each one waited and
 * how late the event loop fired it.
 *
 * Both databases use one read connection, as the headless host does.
 * `--ghost-rate` is the fraction of whole-reference `[[alias]]` rows whose
 * target page is absent on the second device (deleted pages, never synced):
 * the rows the per-open reference-target sweep finds unresolved every time.
 * `--stale-rate` is the fraction of `next-review-date` owners that arrive with a
 * `references` column the parse would not write: the property's projection
 * missing and a content entry the content does not hold (#1820's shape).
 * `--passes a,b` runs only the named passes; `--full-rescan` reproduces the
 * reconcile rescan a host ran before #1831.
 */

import { createTestDb, type TestDb } from '@/data/test/createTestDb.js'
import { createTestRepo } from '@/data/test/createTestRepo.js'
import { resolveFacetRuntimeSync } from '@/facets/facet.js'
import { staticDataExtensions } from '@/extensions/staticDataExtensions.js'
import { openWorkspaceData } from '@/bootstrap/openWorkspaceData.js'
import { ChangeScope } from '@/data/api'
import { BLOCKS_SYNCED_RAW_TABLE, BLOCK_STORAGE_COLUMNS } from '@/data/blockSchema.js'
import { dailyNoteBlockId } from '@/plugins/daily-notes/dailyNotes.js'
import { noteColdFirstSync } from '@/data/workspaceFirstSync.js'
import type { Repo } from '@/data/repo.js'

const WS = '3f2b7c10-9d4e-4a61-8c2f-15b0e7a94d33'
const USER = 'user-1'
const TEMPLATE_UNITS = 40

const arg = (flag: string, fallback: number) => {
  const i = process.argv.indexOf(flag)
  return i < 0 ? fallback : Number(process.argv[i + 1])
}
const targetRows = arg('--rows', 100_000)
const ghostRate = arg('--ghost-rate', 0.2)
const staleRate = arg('--stale-rate', 0)
/** Skip `noteColdFirstSync`: the reconcile rescan then runs at scope 'all', as
 *  it did on a host before #1831. */
const fullRescan = process.argv.includes('--full-rescan')
const only = (() => {
  const i = process.argv.indexOf('--passes')
  return i < 0 ? null : new Set(process.argv[i + 1].split(','))
})()

const quietConsole = () => {
  const warn = console.warn
  console.warn = (...args: unknown[]) => {
    if (typeof args[0] === 'string' && args[0].includes('duplicate')) return
    warn(...args)
  }
}

/** The workspace row, and the member row seed materialization waits for. */
const insertWorkspace = async (db: TestDb['db']) => {
  await db.execute(
    `INSERT INTO workspaces (id, name, owner_user_id, create_time, update_time, encryption_mode, properties_migration)
     VALUES (?, 'bench', ?, 1, 1, 'none', 'children')`, [WS, USER])
  await db.execute(
    `INSERT INTO workspace_members (id, workspace_id, user_id, role, create_time) VALUES (?, ?, ?, 'owner', 1)`,
    [`member-${USER}`, WS, USER])
}

const makeRepo = (db: TestDb['db'], observer: boolean): Repo => {
  const {repo} = createTestRepo({db, user: {id: USER}, appGenerators: true, startSyncObserver: false})
  repo.setFacetRuntime(resolveFacetRuntimeSync(staticDataExtensions))
  repo.setActiveWorkspaceId(WS)
  if (observer) repo.startSyncObserver()
  return repo
}

/** Deferred jobs fire on `setTimeout(0)` in Node; their drains only wait on
 *  jobs that have started. */
const fired = () => new Promise(resolve => setTimeout(resolve, 5))

const settle = async (repo: Repo) => {
  for (let i = 0; i < 4; i++) { await fired(); await repo.awaitDeferredWork() }
}

/** Device A: seeds + a production-written template. Returns every row and the
 *  ids of the rows that make up one clonable unit set. */
const buildTemplate = async (db: TestDb['db']) => {
  await insertWorkspace(db)
  const repo = makeRepo(db, false)
  await Promise.all(await openWorkspaceData(repo, WS))
  await settle(repo)
  const before = new Set((await db.getAll<{id: string}>('SELECT id FROM blocks')).map(r => r.id))
  const nextReview = repo.snapshotTypeRegistries().propertySchemas.get('next-review-date')!
  const firstChild: string[] = []
  for (let u = 0; u < TEMPLATE_UNITS; u++) {
    await repo.tx(async tx => {
      const page = await tx.create({workspaceId: WS, parentId: null, orderKey: `a${u}`, content: `Unit ${u} root`})
      const c0 = await tx.create({workspaceId: WS, parentId: page, orderKey: 'b0',
        content: `note ${u}: see [[Topic-${(u + 1) % TEMPLATE_UNITS}]]${u > 0 ? ` and ((${firstChild[u - 1]}))` : ''}`})
      firstChild.push(c0)
      const c1 = await tx.create({workspaceId: WS, parentId: page, orderKey: 'b1', content: `review item ${u}`})
      const iso = `2026-${String(1 + (u % 12)).padStart(2, '0')}-${String(1 + (u % 28)).padStart(2, '0')}`
      await tx.setProperty(c1, nextReview, dailyNoteBlockId(WS, iso))
      await tx.create({workspaceId: WS, parentId: page, orderKey: 'b2', content: `[[Topic-${(u + 2) % TEMPLATE_UNITS}]]`})
      await tx.create({workspaceId: WS, parentId: page, orderKey: 'b3', content: `((${c0}))`})
      await tx.create({workspaceId: WS, parentId: page, orderKey: 'b4', content: `[[Ghost-${u}]]`})
      for (let p = 5; p < 12; p++) {
        await tx.create({workspaceId: WS, parentId: page, orderKey: `b${p}`,
          content: `A realistic paragraph ${u}.${p}: planning, notes, and a few ordinary words.`})
      }
    }, {scope: ChangeScope.BlockDefault})
  }
  await settle(repo)
  const rows = await db.getAll<Record<string, unknown>>(
    `SELECT ${BLOCK_STORAGE_COLUMNS.map(c => c.name).join(', ')} FROM blocks`)
  const isDaily = (row: Record<string, unknown>) => String(row.properties_json).includes('"daily-note:date"')
  const unit = rows.filter(r => !before.has(String(r.id)) && !isDaily(r))
  const shared = rows.filter(r => before.has(String(r.id)) || isDaily(r))
  // Its 4 s orphan-alias cleanups would fire after this database closes.
  repo.cancelDelayedProcessors()
  return {unit, shared}
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g
const cloneId = (k: number, n: number) =>
  `${(Math.imul(k * 100_003 + n, 0x9e3779b1) >>> 0).toString(16).padStart(8, '0')}-${(k % 65536).toString(16).padStart(4, '0')}-4000-8000-${n.toString(16).padStart(12, '0')}`

const cloneUnits = (unit: Record<string, unknown>[], copies: number) => {
  const index = new Map(unit.map((r, n) => [String(r.id), n]))
  const out: Record<string, unknown>[] = []
  let ghostsDropped = 0
  let staled = 0
  for (let k = 0; k < copies; k++) {
    const rewrite = (value: unknown) => typeof value !== 'string' ? value : value
      .replace(UUID, id => index.has(id) ? cloneId(k, index.get(id)!) : id)
      .replace(/Topic-(\d+)/g, `Topic-$1-${k}`)
      .replace(/Ghost-(\d+)/g, `Ghost-$1-${k}`)
    for (const row of unit) {
      const copy = Object.fromEntries(Object.entries(row).map(([key, v]) =>
        [key, key === 'id' || key === 'parent_id' || key === 'content' || key.endsWith('_json') ? rewrite(v) : v]))
      // A ghost PAGE (the alias target) is dropped at the requested rate: the
      // rows naming it then stay unresolved on the second device.
      const ghost = /^Ghost-(\d+)-\d+$/.exec(String(copy.content))
      if (ghost && (Number(ghost[1]) + k * TEMPLATE_UNITS) % 100 < ghostRate * 100) { ghostsDropped++; continue }
      if (String(copy.properties_json).includes('"next-review-date"') && (k * 7 + out.length) % 100 < staleRate * 100) {
        const refs = JSON.parse(String(copy.references_json)) as {id: string; alias: string; sourceField?: string}[]
        copy.references_json = JSON.stringify([
          ...refs.filter(ref => ref.sourceField === undefined),
          {id: cloneId(k, 0xfffff), alias: 'Gone'},
        ])
        staled++
      }
      out.push(copy)
    }
  }
  return {rows: out, ghostsDropped, staled}
}

const stage = async (db: TestDb['db'], rows: Record<string, unknown>[]) => {
  const names = BLOCK_STORAGE_COLUMNS.map(c => c.name)
  for (let i = 0; i < rows.length; i += 5000) {
    await db.writeTransaction(async tx => {
      for (const row of rows.slice(i, i + 5000)) {
        await tx.execute(BLOCKS_SYNCED_RAW_TABLE.put.sql, names.map(n => row[n] ?? null))
      }
    })
  }
}

interface ProbeStats { samples: number; maxMs: number; p95Ms: number; over1s: number }
/** `SELECT 1` every 25 ms, one in flight at a time. A sample is the event
 *  loop's lateness in firing it plus the read's own wait: what a bridge
 *  request on the host pays. The read goes to the one read connection, so a
 *  write transaction alone never delays it. */
const startProbe = (db: TestDb['db']) => {
  const samples: number[] = []
  let stopped = false
  let inFlight: Promise<void> = Promise.resolve()
  let timer: ReturnType<typeof setTimeout> | undefined
  const tick = (dueAt: number) => {
    timer = setTimeout(() => {
      inFlight = db.get('SELECT 1').then(() => { samples.push(performance.now() - dueAt) })
        .then(() => { if (!stopped) tick(performance.now() + 25) })
    }, 25)
  }
  tick(performance.now() + 25)
  return async (): Promise<ProbeStats> => {
    // A tick still waiting on its timer would read after this pass, or after
    // the database closes.
    stopped = true
    clearTimeout(timer)
    await inFlight
    const sorted = [...samples].sort((a, b) => a - b)
    return {
      samples: sorted.length,
      maxMs: Math.round(sorted.at(-1) ?? 0),
      p95Ms: Math.round(sorted[Math.floor(sorted.length * 0.95)] ?? 0),
      over1s: sorted.filter(ms => ms > 1000).length,
    }
  }
}

const counts = async (db: TestDb['db']) => ({
  events: (await db.get<{n: number}>('SELECT COALESCE(MAX(id), 0) n FROM row_events')).n,
  crud: (await db.get<{n: number}>('SELECT count(*) n FROM ps_crud')).n,
})

const timed = async (db: TestDb['db'], name: string, run: () => Promise<unknown>) => {
  if (only && !only.has(name)) return
  const before = await counts(db)
  const stop = startProbe(db)
  const started = performance.now()
  await run()
  const ms = Math.round(performance.now() - started)
  const probe = await stop()
  const after = await counts(db)
  console.log(JSON.stringify({pass: name, ms, rowEvents: after.events - before.events, uploads: after.crud - before.crud, probe}))
}

const main = async () => {
  quietConsole()
  const a = await createTestDb()
  const b = await createTestDb()
  try {
    const t0 = performance.now()
    const {unit, shared} = await buildTemplate(a.db)
    const copies = Math.max(1, Math.ceil((targetRows - shared.length) / unit.length))
    const {rows: clones, ghostsDropped, staled} = cloneUnits(unit, copies)
    console.log(JSON.stringify({template: {unitRows: unit.length, sharedRows: shared.length, copies, rows: shared.length + clones.length, ghostsDropped, staled, ms: Math.round(performance.now() - t0)}}))

    await insertWorkspace(b.db)
    const t1 = performance.now()
    await stage(b.db, [...shared, ...clones])
    // As the host's cold first sync does (`scripts/headless/host.ts`): note it
    // before the Repo, drain through the observer under the bulk hold, and
    // record no rescan marker, so the open's rescan picks its own scope.
    if (!fullRescan) await noteColdFirstSync(b.db, WS)
    const repo = makeRepo(b.db, true)
    const releaseBulk = repo.holdBulkSyncLoad(WS)
    await repo.flushSyncObserver()
    releaseBulk()
    await repo.flushSyncObserver()
    const blocks = (await b.db.get<{n: number}>('SELECT count(*) n FROM blocks')).n
    const unresolved = (await b.db.get<{n: number}>(
      "SELECT count(*) n FROM blocks WHERE reference_target_id IS NULL AND (content LIKE '[[%]]' OR content LIKE '((%))')")).n
    console.log(JSON.stringify({firstSync: {ms: Math.round(performance.now() - t1), blocks, unresolvedWholeRefs: unresolved}}))
    await repo.whenPropertyDefinitionsReady(WS)

    await timed(b.db, 'refBackfill', async () => {
      repo.scheduleWorkspaceRefBackfill(WS)
      await fired()
      await repo.awaitReprojections()
      await repo.awaitProcessors()
    })
    await timed(b.db, 'referenceTargetSweep', async () => {
      repo.scheduleReferenceTargetDerivePass(WS)
      await fired()
      await repo.awaitReferenceTargetDerive()
      await repo.awaitProcessors()
    })
    await timed(b.db, 'reconcileRescan', async () => {
      repo.scheduleReconcileRescan(WS)
      await fired()
      await repo.awaitReconcileRescans()
      await repo.awaitProcessors()
    })
    await timed(b.db, 'systemPagesAndSeeds', async () => {
      await repo.ensureSystemPages(WS)
      repo.scheduleWorkspaceSeedMaterialization(WS, false)
      await fired()
      await repo.awaitSeedMaterialization()
      await repo.awaitProcessors()
    })
    await timed(b.db, 'secondOpen', async () => {
      const second = makeRepo(b.db, false)
      await Promise.all(await openWorkspaceData(second, WS))
      await settle(second)
      second.cancelDelayedProcessors()
    })
    await settle(repo)
    repo.cancelDelayedProcessors()
    repo.stopSyncObserver()
  } finally {
    await a.cleanup()
    await b.cleanup()
  }
}

await main()

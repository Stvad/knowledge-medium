/**
 * Cache-bound materialization probe: pages read and written per materialized
 * row, by statement and connection (scripts/bench/materialize.md has the method
 * and the measurements).
 *
 *   pnpm exec vite-node --config vitest.config.ts scripts/bench/materialize-page-reads.ts -- \
 *     --records 150000 --cache-kb 32000 --window 20000 --bulk-load
 *
 * Runs the production materializer over `bench-materialize.ts`'s fixture,
 * consuming the change queue as the observer does, on the two-connection
 * database in `page-reads/probeDb.ts`. Scale `--cache-kb` with `--records`:
 * the ratio of index size to cache decides the miss rate.
 *
 * Flags: --records N, --window N (default 20000, the bulk window), --cache-kb N
 * (total), --writer-share F (of the total; default production's,
 * `WRITER_PAGE_CACHE_SHARE`), --mode e2ee|none, --sequential-ids (default:
 * scattered, as real UUIDs are), --bulk-load, --drop-index a,b (--recreate: build them again after the
 * pass, counted in it), --top N (statements printed), --keep (leave the
 * database for ad-hoc probing), --dbstat (pages per b-tree afterwards), --json.
 */
import {mkdtempSync, rmSync, statSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {parseArgs} from 'node:util'
import {initializeClientDatabase} from '@/data/internals/initializeClientDatabase'
import {POWERSYNC_STUB_TABLES_SQL} from '@/data/test/powerSyncStubTables'
import {pageCacheKb, WRITER_PAGE_CACHE_SHARE} from '@/data/pageCacheBudget'
import {makeMaterializeFixture} from './materialize-fixture'
import {
  makeMaterializeWireRows, runMaterializePass, stageMaterializeRows, validateMaterializeDb,
  type MaterializeMode,
} from './materialize-benchmark-core'
import {openProbeDb, type PageLedger} from './page-reads/probeDb'

const {values: flags} = parseArgs({
  // vite-node passes the `--` separator through; parseArgs would end options at it.
  args: process.argv.slice(2).filter(arg => arg !== '--'),
  strict: true,
  options: {
    records: {type: 'string', default: '150000'},
    window: {type: 'string', default: '20000'},
    'cache-kb': {type: 'string', default: '32000'},
    'writer-share': {type: 'string', default: String(WRITER_PAGE_CACHE_SHARE)},
    mode: {type: 'string', default: 'e2ee'},
    'sequential-ids': {type: 'boolean', default: false},
    'bulk-load': {type: 'boolean', default: false},
    'drop-index': {type: 'string', default: ''},
    recreate: {type: 'boolean', default: false},
    top: {type: 'string', default: '14'},
    keep: {type: 'boolean', default: false},
    dbstat: {type: 'boolean', default: false},
    json: {type: 'boolean', default: false},
  },
})
const records = Number(flags.records)
const window = Number(flags.window)
const totalCacheKb = Number(flags['cache-kb'])
const writerShare = Number(flags['writer-share'])
const mode = flags.mode as MaterializeMode
const randomIds = !flags['sequential-ids']
const bulkLoad = flags['bulk-load']
const droppedIndexes = flags['drop-index'].split(',').filter(Boolean)
const top = Number(flags.top)

const summarize = (ledger: PageLedger) => {
  const rows = [...ledger.entries()].map(([key, pages]) => ({key, ...pages}))
  const total = (filter: (key: string) => boolean, field: 'misses' | 'writes') =>
    rows.filter(row => filter(row.key)).reduce((sum, row) => sum + row[field], 0)
  return {
    rows: rows.sort((a, b) => b.misses - a.misses),
    writerMisses: total(key => key.startsWith('writer'), 'misses'),
    readerMisses: total(key => key.startsWith('reader'), 'misses'),
    writes: total(() => true, 'writes'),
  }
}

const main = async () => {
  const dir = mkdtempSync(join(tmpdir(), 'materialize-page-reads-'))
  const path = join(dir, 'probe.db')
  const {writer: writerKb, reader: readerKb} = pageCacheKb(1, totalCacheKb, writerShare)
  try {
    // Build and stage with a generous cache, then reopen cold at the cap.
    const setup = openProbeDb(path, 256_000)
    for (const sql of POWERSYNC_STUB_TABLES_SQL) await setup.db.execute(sql)
    await initializeClientDatabase(setup.db, 'node', {scheduleAnalyzeCheck: () => {}})
    const dropped: {sql: string}[] = []
    for (const name of droppedIndexes) {
      const found = setup.writer.prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?`).get(name)
      if (!found) throw new Error(`no index ${name}`)
      dropped.push(found as {sql: string})
      await setup.db.execute(`DROP INDEX "${name}"`)
    }
    const fixture = makeMaterializeFixture(records, {randomIds})
    const key = await crypto.subtle.generateKey({name: 'AES-GCM', length: 256}, false, ['encrypt', 'decrypt'])
    await stageMaterializeRows(setup.db, fixture, await makeMaterializeWireRows(fixture, mode, key))
    setup.close()

    const probe = openProbeDb(path, writerKb, readerKb)
    const started = performance.now()
    const result = await runMaterializePass(probe.db, fixture, mode, key, {windowSize: window, bulkLoad, consumeQueue: true})
    // Counted in the pass: a load that defers an index pays for building it.
    if (flags.recreate) for (const {sql} of dropped) await probe.db.execute(sql)
    const wallMs = performance.now() - started
    const ledger = new Map(probe.ledger)
    await validateMaterializeDb(probe.db, fixture)
    const btrees = flags.dbstat
      ? probe.writer.prepare(`SELECT name, count(*) AS pages FROM dbstat GROUP BY name ORDER BY pages DESC LIMIT 16`).all()
      : undefined
    probe.close()

    const {rows, writerMisses, readerMisses, writes} = summarize(ledger)
    const fileKb = Math.round(statSync(path).size / 1024)
    const perRow = (n: number) => Math.round(n / records * 100) / 100
    const report = {
      records, window, mode, randomIds, bulkLoad, droppedIndexes,
      cacheKb: {writer: writerKb, reader: readerKb}, fileKb, cachedFraction: Math.round(totalCacheKb / fileKb * 1000) / 1000,
      wallMs: Math.round(wallMs), applied: result.applied,
      missesPerRow: {writer: perRow(writerMisses), reader: perRow(readerMisses), total: perRow(writerMisses + readerMisses)},
      writesPerRow: perRow(writes),
      ...(btrees ? {btreePages: Object.fromEntries(btrees.map(b => [b.name, b.pages]))} : {}),
      statements: rows.slice(0, top).map(row => ({
        missesPerRow: perRow(row.misses), writesPerRow: perRow(row.writes), calls: row.calls,
        ms: Math.round(row.ms), statement: row.key,
      })),
    }
    if (flags.json) {
      console.log(JSON.stringify(report))
      return
    }
    const {statements, ...head} = report
    console.log(JSON.stringify(head))
    for (const s of statements) {
      console.log(`${String(s.missesPerRow).padStart(7)} miss/row ${String(s.writesPerRow).padStart(6)} write/row ${String(s.calls).padStart(6)} calls  ${s.statement}`)
    }
  } finally {
    if (flags.keep) console.error(`kept ${path}`)
    else rmSync(dir, {recursive: true, force: true})
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})

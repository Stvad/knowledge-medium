/**
 * Cache-bound materialization probe: pages read per materialized row, by
 * statement and connection.
 *
 *   pnpm exec vite-node --config vitest.config.ts scripts/bench/materialize-page-reads.ts -- \
 *     --records 150000 --cache-kb 32000 --window 20000 --bulk-load
 *
 * A device whose database outgrows its page cache is bound by page reads, not
 * CPU: the first-sync measurement behind #1771 was ~35 one-page reads per row.
 * Wall time on a laptop SSD understates that, and moves with machine load; a
 * miss count does neither. This runs the production materializer over the same
 * fixture as `bench-materialize.ts`, consuming the change queue as the
 * observer does, on a writer and a reader connection
 * (`page-reads/probeDb.ts`) and prints every statement's misses.
 *
 * Scale the cache with the fixture: production gives 256 MB to ~1.2M rows on
 * the device that measured it, so 150k rows ≈ 32 MB keeps the ratio of index
 * size to cache, which is what decides the miss rate.
 *
 * Flags: --records N, --window N (default 20000, the bulk window), --cache-kb N
 * (total), --writer-share F (of the total; default 0.5, production's even
 * split), --mode e2ee|none, --sequential-ids
 * (default: scattered, as real UUIDs are), --bulk-load, --drop-index a,b (--recreate: build them again
 * after the pass, counted in it),
 * --top N (statements printed), --keep (leave the database for ad-hoc probing), --dbstat (pages per b-tree afterwards), --json.
 */
import {mkdtempSync, rmSync, statSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import * as blockSchema from '@/data/blockSchema'
import {CLIENT_SCHEMA_STATEMENTS} from '@/data/internals/clientSchema'
import {CREATE_WORKSPACES_TABLE_SQL, CREATE_WORKSPACE_MEMBERS_TABLE_SQL} from '@/data/workspaceSchema'
import {applyLocalSchemaContributions, resolveLocalSchemaContributions} from '@/data/localSchema'
import {staticDataExtensions} from '@/extensions/staticDataExtensions'
import {makeMaterializeFixture} from './materialize-fixture'
import {
  makeMaterializeWireRows, runMaterializePass, stageMaterializeRows, validateMaterializeDb,
  type MaterializeMode,
} from './materialize-benchmark-core'
import {openProbeDb, type PageLedger} from './page-reads/probeDb'

const argv = process.argv.slice(2).filter(arg => arg !== '--')
const value = (name: string, fallback: string): string => {
  const at = argv.indexOf(name)
  return at >= 0 && argv[at + 1] !== undefined ? argv[at + 1]! : fallback
}
const has = (name: string) => argv.includes(name)

const records = Number(value('--records', '150000'))
const window = Number(value('--window', '20000'))
const totalCacheKb = Number(value('--cache-kb', '32000'))
const mode = value('--mode', 'e2ee') as MaterializeMode
const randomIds = !has('--sequential-ids')
const bulkLoad = has('--bulk-load')
const droppedIndexes = value('--drop-index', '').split(',').filter(Boolean)
const top = Number(value('--top', '14'))
const recreate = has('--recreate')
const writerShare = Number(value('--writer-share', '0.5'))

/** The schema `openBrowserTestDb` builds, plus a stand-in for PowerSync's
 *  upload queue, which the materializer reads and the triggers write. */
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS ps_crud (id INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT, tx_id INTEGER)`,
  `CREATE TABLE IF NOT EXISTS ps_kv (key TEXT PRIMARY KEY NOT NULL, value BLOB)`,
  blockSchema.CREATE_BLOCKS_TABLE_SQL,
  blockSchema.CREATE_BLOCKS_SYNCED_TABLE_SQL,
  blockSchema.CREATE_BLOCKS_SYNCED_NEEDS_APPLY_INDEX_SQL,
  blockSchema.CREATE_BLOCKS_PARENT_ORDER_INDEX_SQL,
  blockSchema.CREATE_BLOCKS_PARENT_DELETED_INDEX_SQL,
  blockSchema.CREATE_BLOCKS_WORKSPACE_ACTIVE_INDEX_SQL,
  blockSchema.CREATE_BLOCKS_WORKSPACE_NONEMPTY_PROPERTIES_INDEX_SQL,
  blockSchema.CREATE_BLOCKS_REFERENCE_TARGET_PARENT_INDEX_SQL,
  blockSchema.CREATE_BLOCKS_REFERENCE_CANDIDATES_INDEX_SQL,
  blockSchema.CREATE_BLOCKS_FIELD_FORM_INDEX_SQL,
  blockSchema.CREATE_BLOCKS_ANY_FIELD_FORM_INDEX_SQL,
  blockSchema.CREATE_BLOCKS_WORKSPACE_RECENT_INDEX_SQL,
  blockSchema.CREATE_BLOCKS_BEING_EDITED_INDEX_SQL,
  CREATE_WORKSPACES_TABLE_SQL, CREATE_WORKSPACE_MEMBERS_TABLE_SQL,
  ...CLIENT_SCHEMA_STATEMENTS,
]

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
  const writerKb = Math.floor(totalCacheKb * writerShare)
  const readerKb = totalCacheKb - writerKb
  try {
    // Build and stage with a generous cache, then reopen cold at the cap.
    const setup = openProbeDb(path, 256_000)
    for (const sql of SCHEMA) await setup.db.execute(sql)
    await applyLocalSchemaContributions(setup.db, resolveLocalSchemaContributions(staticDataExtensions))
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
    setup.writer.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    setup.close()

    const probe = openProbeDb(path, writerKb, readerKb)
    const started = performance.now()
    const result = await runMaterializePass(probe.db, fixture, mode, key, {windowSize: window, bulkLoad, consumeQueue: true})
    // Counted in the pass: a load that defers an index pays for building it.
    if (recreate) for (const {sql} of dropped) await probe.db.execute(sql)
    const wallMs = performance.now() - started
    const ledger = new Map(probe.ledger)
    await validateMaterializeDb(probe.db, fixture)
    const btrees = has('--dbstat')
      ? probe.writer.prepare(`SELECT name, count(*) AS pages FROM dbstat GROUP BY name ORDER BY pages DESC LIMIT 16`).all()
      : undefined
    probe.writer.exec('PRAGMA wal_checkpoint(TRUNCATE)')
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
      statements: rows.slice(0, top).map(row => ({
        missesPerRow: perRow(row.misses), writesPerRow: perRow(row.writes), calls: row.calls,
        ms: Math.round(row.ms), statement: row.key,
      })),
    }
    if (has('--json')) {
      console.log(JSON.stringify(report))
      return
    }
    const {statements, ...head} = report
    console.log(JSON.stringify(head))
    if (btrees) console.log(JSON.stringify({btreePages: Object.fromEntries(btrees.map(b => [b.name, b.pages]))}))
    for (const s of statements) {
      console.log(`${String(s.missesPerRow).padStart(7)} miss/row ${String(s.writesPerRow).padStart(6)} write/row ${String(s.calls).padStart(6)} calls  ${s.statement}`)
    }
  } finally {
    if (has('--keep')) console.error(`kept ${path}`)
    else rmSync(dir, {recursive: true, force: true})
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})

import {createHash} from 'node:crypto'
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {expect, it, onTestFinished} from 'vitest'
import Database from 'better-sqlite3'
import {propertyDefinitionBlockId} from '@/data/definitionSeeds.js'
import {SRS_SM25_TYPE, srsNextReviewDateProp} from '@/plugins/srs-rescheduling/schema.js'
import {buildGraph, readManifest, type GraphManifest} from './graph.js'

/** Large enough for two copies of the template. */
const BLOCKS = 11_000

const build = async (): Promise<{manifest: GraphManifest; db: Database.Database; hash: string}> => {
  const dir = mkdtempSync(join(tmpdir(), 'bench-graph-test-'))
  onTestFinished(() => rmSync(dir, {recursive: true, force: true}))
  await buildGraph(BLOCKS, dir)
  const db = new Database(join(dir, 'test.db'), {readonly: true})
  onTestFinished(() => { db.close() })
  const rows = db.prepare('SELECT * FROM blocks ORDER BY id').all()
  return {manifest: readManifest(dir), db, hash: createHash('sha256').update(JSON.stringify(rows)).digest('hex')}
}

const checkShape = (db: Database.Database, {workspaceId, blocks, days, upcoming, page, hubLarge, agent}: GraphManifest): void => {
  const ids = (sql: string, ...params: unknown[]) => db.prepare<unknown[], string>(sql).pluck().all(...params)
  const linkedFrom = (id: string) => new Set(ids('SELECT source_id FROM block_references WHERE target_id = ?', id)).size

  // The app's SQLite makes none, so a plan that needs them is not the app's.
  if (ids(`SELECT name FROM sqlite_schema WHERE name = 'sqlite_stat4'`).length) expect(ids('SELECT tbl FROM sqlite_stat4')).toEqual([])
  expect(ids('SELECT tbl FROM sqlite_stat1')).not.toEqual([])

  // A day or page a copy was renamed to wrongly would be missing, or made anew.
  expect(ids('SELECT source_id FROM block_references WHERE target_id NOT IN (SELECT id FROM blocks)')).toEqual([])
  expect(new Set(ids(`SELECT block_id FROM block_types WHERE type = 'daily-note'`)))
    .toEqual(new Set([...days, ...upcoming].map(([, id]) => id)))
  expect(ids('SELECT id FROM blocks WHERE content = ?', 'Topic-0-1')).not.toEqual([])

  expect(linkedFrom(hubLarge) / blocks).toBeGreaterThan(0.03)
  for (const [, id] of days) expect(linkedFrom(id)).toBeGreaterThan(0)

  const cards = new Set(ids('SELECT block_id FROM block_types WHERE type = ?', SRS_SM25_TYPE))
  const due = ids('SELECT target_id FROM block_references WHERE source_field = ?', srsNextReviewDateProp.name)
  expect(due.length).toBe(cards.size)
  // Two copies' cards are due on other days.
  expect(new Set(due).size).toBeGreaterThan(cards.size * 0.6)
  // Copies are moved to other days in every place a row names one.
  expect(ids(`
    SELECT day.id FROM block_references due JOIN blocks day ON day.id = due.target_id
      JOIN blocks field ON field.parent_id = due.source_id JOIN blocks value ON value.parent_id = field.id
    WHERE due.source_field = ? AND field.reference_target_id = ? AND value.content <> '[[' || day.content || ']]'`,
    srsNextReviewDateProp.name, propertyDefinitionBlockId(workspaceId, srsNextReviewDateProp.seedKey))).toEqual([])
  const [overdue, later] = [days, upcoming].map(list => due.filter(id => list.some(day => day[1] === id)).length)
  expect(Math.min(overdue, later)).toBeGreaterThan(cards.size / 5)

  // `fanout` writes to these as rows that no open page shows or links to.
  const elsewhere = ids(`
    WITH RECURSIVE tree(id) AS (
      SELECT id FROM blocks WHERE content IN ('Topic-3-0', 'Topic-7-0') AND parent_id IS NULL
      UNION ALL SELECT b.id FROM tree JOIN blocks b ON b.parent_id = tree.id)
    SELECT target_id FROM tree JOIN block_references ON source_id = tree.id`)
  expect(elsewhere.length).toBeGreaterThan(20)
  expect(elsewhere).not.toContain(page)
  expect(elsewhere).not.toContain(days.at(-1)![1])
  expect(linkedFrom(agent)).toBeGreaterThan(400)
  expect(elsewhere).not.toContain(agent)
}

// About 10 s a build on an idle machine.
it('builds the same graph twice, with the shape suites count on', async () => {
  const first = await build()
  checkShape(first.db, first.manifest)
  const second = await build()
  expect(second.manifest).toEqual(first.manifest)
  expect(second.hash).toBe(first.hash)
}, 300_000)

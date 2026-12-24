import {createHash} from 'node:crypto'
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {expect, it} from 'vitest'
import Database from 'better-sqlite3'
import {buildGraph, readManifest} from './graph.js'

const build = async (): Promise<{manifest: unknown; rows: number; hash: string}> => {
  const dir = mkdtempSync(join(tmpdir(), 'bench-graph-test-'))
  try {
    await buildGraph(1500, dir)
    const db = new Database(join(dir, 'test.db'), {readonly: true})
    const rows = db.prepare('SELECT * FROM blocks ORDER BY id').all()
    db.close()
    return {manifest: readManifest(dir), rows: rows.length, hash: createHash('sha256').update(JSON.stringify(rows)).digest('hex')}
  } finally {
    rmSync(dir, {recursive: true, force: true})
  }
}

// About 7 s a build on an idle machine.
it('builds the same block rows twice', async () => {
  const first = await build()
  expect(first.rows).toBeGreaterThan(1500)
  expect(await build()).toEqual(first)
}, 240_000)

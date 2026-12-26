import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const script = fileURLToPath(new URL('./bd-export-public.mjs', import.meta.url))

it('writes neither people nor agent session ids to the public file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bd-export-public-'))
  mkdirSync(join(dir, '.beads'))
  const row = {
    _type: 'issue',
    id: 'km-x',
    title: 'T',
    status: 'closed',
    assignee: 'someone',
    closed_by_session: 'session-id',
    dependencies: [{ issue_id: 'km-x', depends_on_id: 'km-y', type: 'blocks', created_by: 'someone' }],
  }
  writeFileSync(join(dir, 'row.jsonl'), JSON.stringify(row) + '\n')
  writeFileSync(join(dir, 'bd'), `#!/bin/sh\ncat "${dir}/row.jsonl"\n`)
  chmodSync(join(dir, 'bd'), 0o755)

  const r = spawnSync('node', [script], { cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } })

  expect(r.status).toBe(0)
  expect(JSON.parse(readFileSync(join(dir, '.beads', 'issues.jsonl'), 'utf8'))).toEqual({
    _type: 'issue',
    id: 'km-x',
    title: 'T',
    status: 'closed',
    dependencies: [{ issue_id: 'km-x', depends_on_id: 'km-y', type: 'blocks' }],
  })
})

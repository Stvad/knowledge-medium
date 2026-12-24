import {mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import type {Browser} from 'playwright'
import {afterAll, beforeAll, expect, it} from 'vitest'
import {
  APP_BOOT_WAIT_MS,
  APP_COLD_BOOT_WAIT_MS,
  APP_WARM_UP_TIMEOUT_MS,
  fixtureModule,
  launchChromium,
  openApp,
} from '@/test/browserApp'

const fixtureCall = fixtureModule<typeof import('./exportWhileWritingFixture')>('/src/utils/test/exportWhileWritingFixture.ts')

let browser: Browser | undefined

const open = (bootWaitMs?: number) => {
  if (!browser) throw new Error('Chromium did not start')
  return openApp(browser, {user: {id: 'export-while-writing', name: 'Export While Writing'}, bootWaitMs})
}

beforeAll(async () => {
  browser = await launchChromium()
  await (await open(APP_COLD_BOOT_WAIT_MS)).close()
}, APP_WARM_UP_TIMEOUT_MS)

afterAll(() => browser?.close())

it('takes writes while the database is being copied, and copies the database as it was when the copy began', async () => {
  const page = await open()
  const {rowsDuringCopy, copy} = await fixtureCall(page, 'exportWhileWriting')
  expect(rowsDuringCopy).toBe(4_000)

  const dir = mkdtempSync(join(tmpdir(), 'km-export-'))
  try {
    writeFileSync(join(dir, 'copy.db'), Buffer.from(copy, 'base64'))
    const db = new DatabaseSync(join(dir, 'copy.db'), {readOnly: true})
    try {
      expect(db.prepare('SELECT phase, count(*) AS n FROM export_probe GROUP BY phase').all().map(row => ({...row})))
        .toEqual([{phase: 'before', n: 2_000}])
      expect(db.prepare('PRAGMA integrity_check').all().map(row => ({...row}))).toEqual([{integrity_check: 'ok'}])
    } finally {
      db.close()
    }
  } finally {
    rmSync(dir, {recursive: true, force: true})
  }
}, APP_BOOT_WAIT_MS + 60_000)

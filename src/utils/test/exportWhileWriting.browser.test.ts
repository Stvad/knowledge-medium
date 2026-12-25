import {mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import type {Browser, Page} from 'playwright'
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

/** Enough rows of a page each to fill both files of the write-ahead log, so a
 *  tab's writer looks for a checkpoint to run several times over. */
const ROWS_PER_TAB = 3_000

/** A second tab of the same profile, booted. */
const openSecondTab = async (page: Page): Promise<Page> => {
  const [second] = await Promise.all([page.waitForEvent('popup'), page.evaluate(() => { window.open(location.href) })])
  await second.waitForFunction(() => !!window.__omniliner?.repo?.activeWorkspaceId, null, {timeout: APP_BOOT_WAIT_MS})
  return second
}

it('takes writes from every tab while the database is being copied, and copies it as it was when the copy began', async () => {
  const page = await open()
  await fixtureCall(page, 'startStalledExport', 2_000)
  const fileAtStart = await fixtureCall(page, 'mainFileDigest')
  expect(await fixtureCall(page, 'writeDuringCopy', ROWS_PER_TAB)).toBe(ROWS_PER_TAB)
  const second = await openSecondTab(page)
  expect(await fixtureCall(second, 'writeDuringCopy', ROWS_PER_TAB)).toBe(2 * ROWS_PER_TAB)
  // The copy alone would not show a file that changed under it: the browser
  // reads ahead of what the destination has taken.
  expect(await fixtureCall(page, 'mainFileDigest')).toBe(fileAtStart)
  const copy = await fixtureCall(page, 'finishStalledExport')
  // The same writes do reach the file once no copy holds them off.
  await fixtureCall(page, 'writeDuringCopy', ROWS_PER_TAB)
  await expect.poll(() => fixtureCall(page, 'mainFileDigest'), {timeout: 10_000}).not.toBe(fileAtStart)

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
}, 2 * APP_BOOT_WAIT_MS + 60_000)

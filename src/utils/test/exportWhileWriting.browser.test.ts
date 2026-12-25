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

/** What a copy holds: its probe rows by phase, and SQLite's own check. */
const inspectCopy = (copy: string) => {
  const dir = mkdtempSync(join(tmpdir(), 'km-export-'))
  try {
    writeFileSync(join(dir, 'copy.db'), Buffer.from(copy, 'base64'))
    const db = new DatabaseSync(join(dir, 'copy.db'), {readOnly: true})
    try {
      const phases = db.prepare('SELECT phase, count(*) AS n FROM export_probe GROUP BY phase').all()
      return {
        rows: Object.fromEntries(phases.map(({phase, n}) => [phase, n])),
        integrity: db.prepare('PRAGMA integrity_check').get()?.integrity_check,
      }
    } finally {
      db.close()
    }
  } finally {
    rmSync(dir, {recursive: true, force: true})
  }
}

it('takes writes from every tab while the database is being copied, and copies it as it was when the copy began', async () => {
  const page = await open()
  const second = await openSecondTab(page)
  await fixtureCall(page, 'startStalledExport', 2_000)
  const fileAtStart = await fixtureCall(page, 'mainFileDigest')
  // It must wait without the writer, or no write below would finish.
  await fixtureCall(page, 'startSecondExport')
  expect(await fixtureCall(page, 'writeDuringCopy', ROWS_PER_TAB)).toBe(ROWS_PER_TAB)
  expect(await fixtureCall(second, 'writeDuringCopy', ROWS_PER_TAB)).toBe(2 * ROWS_PER_TAB)

  // The copy alone would not show a file that changed under it: the browser
  // reads ahead of what the destination has taken.
  expect(await fixtureCall(page, 'mainFileDigest')).toBe(fileAtStart)
  expect(inspectCopy(await fixtureCall(page, 'finishStalledExport'))).toEqual({rows: {before: 2_000}, integrity: 'ok'})
  // The same writes do reach the file once no copy holds them off.
  expect(inspectCopy(await fixtureCall(page, 'finishSecondExport')))
    .toEqual({rows: {before: 2_000, during: 2 * ROWS_PER_TAB}, integrity: 'ok'})
  expect(await fixtureCall(page, 'mainFileDigest')).not.toBe(fileAtStart)
}, 2 * APP_BOOT_WAIT_MS + 120_000)

it('lets go of the database when stopped, though the destination never answers', async () => {
  const page = await open()
  expect(await fixtureCall(page, 'stopExportIntoDeadDestination')).toBe('stopped')
  // Its checkpoint waits out every open read, so one left behind would hold it.
  await fixtureCall(page, 'startStalledExport', 100)
  expect(inspectCopy(await fixtureCall(page, 'finishStalledExport'))).toEqual({rows: {before: 100}, integrity: 'ok'})
}, APP_BOOT_WAIT_MS + 60_000)

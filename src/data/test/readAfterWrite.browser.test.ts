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

const fixtureCall = fixtureModule<typeof import('./readAfterWriteFixture')>('/src/data/test/readAfterWriteFixture.ts')

let browser: Browser | undefined

const open = (bootWaitMs?: number) => {
  if (!browser) throw new Error('Chromium did not start')
  return openApp(browser, {user: {id: 'read-after-write', name: 'Read After Write'}, bootWaitMs})
}

beforeAll(async () => {
  browser = await launchChromium()
  await (await open(APP_COLD_BOOT_WAIT_MS)).close()
}, APP_WARM_UP_TIMEOUT_MS)

afterAll(() => browser?.close())

it('reads back every row its awaited write transaction committed', async () => {
  const page = await open()
  expect(await fixtureCall(page, 'usesWriteAheadVfs')).toBe(true)
  expect(await fixtureCall(page, 'readAfterWrite', 8, 250)).toEqual({reads: 2000, misses: 0, missesTheWriterSaw: 0})
  // Boot plus the 2,000 rounds took about 47 s on a heavily loaded machine.
}, APP_BOOT_WAIT_MS + 180_000)

it('gives the writer three quarters of the page cache and the reader the rest', async () => {
  const page = await open()
  expect(await fixtureCall(page, 'usesWriteAheadVfs')).toBe(true)
  expect(await fixtureCall(page, 'cacheSizeByConnection')).toEqual({writer: -196608, reader: -65536})
}, APP_BOOT_WAIT_MS + 30_000)

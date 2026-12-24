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

const fixtureCall = fixtureModule<typeof import('./caretWhileTypingFixture')>('/src/components/test/caretWhileTypingFixture.ts')

let browser: Browser | undefined

const openRow = async (bootWaitMs?: number) => {
  if (!browser) throw new Error('Chromium did not start')
  const page = await openApp(browser, {user: {id: 'caret-fixture', name: 'Caret Tester'}, bootWaitMs})
  return {page, id: await fixtureCall(page, 'seedRows')}
}

const clickRow = async (page: Page, id: string) => {
  const shell = page.locator(`[data-panel-active="true"] [data-block-shell][data-block-id="${id}"]`).first()
  await shell.locator('.block-content').first().click({timeout: 10_000})
  await page.waitForFunction(row => {
    const editor = document.activeElement?.closest('.cm-editor')
    return editor?.closest('[data-block-shell]')?.getAttribute('data-block-id') === row
  }, id, {timeout: 10_000})
}

beforeAll(async () => {
  browser = await launchChromium()
  await (await openRow(APP_COLD_BOOT_WAIT_MS)).page.close()
}, APP_WARM_UP_TIMEOUT_MS)

afterAll(() => browser?.close())

it.each([
  {gesture: 'indent', key: 'Tab'},
  {gesture: 'outdent', key: 'Shift+Tab'},
  {gesture: 'move down', key: 'ControlOrMeta+Shift+ArrowDown'},
  {gesture: 'move up', key: 'ControlOrMeta+Shift+ArrowUp'},
])('$gesture right after typing leaves the caret after what was typed', async ({key}) => {
  const {page, id} = await openRow()
  try {
    await clickRow(page, id)
    await page.keyboard.press('End')
    // Past the save debounces: `start` and a caret after it are what is stored.
    await page.waitForTimeout(500)
    const place = await fixtureCall(page, 'placeOf', id)

    await page.keyboard.type(' one', {delay: 20})
    await page.keyboard.press(key)
    // Some of this reaches the editor the move takes away.
    await page.keyboard.type(' two', {delay: 20})
    await expect.poll(() => fixtureCall(page, 'placeOf', id), {timeout: 10_000}).not.toBe(place)
    await page.waitForTimeout(300)
    await page.keyboard.type(' three', {delay: 20})

    await expect.poll(() => fixtureCall(page, 'storedContent', id), {timeout: 5_000}).toBe('start one two three')
  } finally {
    await page.close()
  }
}, APP_BOOT_WAIT_MS + 60_000)

it('text typed the moment a clicked row takes the caret stays in order', async () => {
  const {page, id} = await openRow()
  try {
    await clickRow(page, id)
    await page.keyboard.type('abcdefghijklmnop', {delay: 15})
    await expect.poll(() => fixtureCall(page, 'storedContent', id), {timeout: 5_000})
      .toContain('abcdefghijklmnop')
  } finally {
    await page.close()
  }
}, APP_BOOT_WAIT_MS + 60_000)

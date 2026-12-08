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

const fixtureCall = fixtureModule<typeof import('./fullscreenFixture')>('/src/plugins/html-document/test/fullscreenFixture.ts')
const user = {id: 'html-fullscreen-fixture', name: 'Fullscreen Tester'}
const viewport = {width: 900, height: 700}

let browser: Browser

beforeAll(async () => {
  browser = await launchChromium()
  const page = await openApp(browser, {user, bootWaitMs: APP_COLD_BOOT_WAIT_MS})
  await page.context().close()
}, APP_WARM_UP_TIMEOUT_MS)

afterAll(() => browser?.close())

it.each([true, false])('expands the same HTML embed and restores it (native fullscreen: %s)', async native => {
  const page = await openApp(browser, {
    user,
    context: {viewport},
    beforeLoad: native ? undefined : page => page.addInitScript(() => {
      Object.defineProperty(Document.prototype, 'fullscreenEnabled', {get: () => false})
    }),
  })
  try {
    const id = await fixtureCall(page, 'seedHtmlEmbed')
    const embed = page.locator(`[data-block-shell][data-block-id="${id}"]`)
    const frame = embed.locator('iframe')
    const documentFrame = frame.contentFrame().frameLocator('iframe')
    const input = documentFrame.getByRole('textbox', {name: 'Draft'})
    const enter = embed.getByRole('button', {name: 'Full screen', exact: true})
    const exit = embed.getByRole('button', {name: 'Exit full screen'})

    await enter.press('ControlOrMeta+k', {timeout: 5_000})
    expect(await fixtureCall(page, 'isCommandPaletteOpen')).toBe(true)
    await page.keyboard.press('Escape')
    expect(await fixtureCall(page, 'isCommandPaletteOpen')).toBe(false)

    await input.fill('Keep this draft', {timeout: 5_000})
    await expect.poll(async () => (await frame.boundingBox())?.height, {timeout: 5_000}).toBeLessThan(100)
    await enter.click({timeout: 5_000})
    await exit.waitFor({timeout: 5_000})
    expect(await exit.evaluate((button, isNative) => isNative
      ? document.fullscreenElement?.contains(button)
      : button.closest(':modal') !== null, native)).toBe(true)
    const expanded = await frame.boundingBox()
    expect(expanded?.width).toBe(viewport.width)
    expect(expanded?.height).toBeGreaterThan(viewport.height - 75)
    expect(await input.inputValue()).toBe('Keep this draft')
    await exit.press('ControlOrMeta+k', {timeout: 5_000})
    expect(await fixtureCall(page, 'isCommandPaletteOpen')).toBe(false)

    await embed.getByRole('img', {name: 'HTML document'}).click({timeout: 5_000})
    await exit.click({timeout: 5_000})
    await enter.waitFor({timeout: 5_000})
    await expect.poll(async () => (await frame.boundingBox())?.height, {timeout: 5_000}).toBeLessThan(100)
    expect(await input.inputValue()).toBe('Keep this draft')

    await enter.click()
    await exit.waitFor({timeout: 5_000})
    await documentFrame.getByText('Details', {exact: true}).click({timeout: 5_000})
    await exit.focus()
    if (native) await page.evaluate(() => document.exitFullscreen())
    else await page.keyboard.press('Escape')
    await enter.waitFor({timeout: 5_000})
    await expect.poll(async () => (await frame.boundingBox())?.height, {timeout: 5_000}).toBeGreaterThan(175)
    expect((await frame.boundingBox())?.height).toBeLessThan(300)
    expect(await input.inputValue()).toBe('Keep this draft')
    await enter.press('ControlOrMeta+k', {timeout: 5_000})
    expect(await fixtureCall(page, 'isCommandPaletteOpen')).toBe(true)

    await page.keyboard.press('Escape')
    await embed.getByText('Edit source', {exact: true}).click({timeout: 5_000})
    await embed.locator('.cm-content').waitFor({timeout: 5_000})
  } finally {
    await page.context().close()
  }
}, APP_BOOT_WAIT_MS + 30_000)

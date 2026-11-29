import type {Browser} from 'playwright'
import {afterAll, beforeAll, expect, it} from 'vitest'
import {
  APP_COLD_BOOT_WAIT_MS,
  APP_WARM_UP_TIMEOUT_MS,
  fixtureModule,
  launchChromium,
  openApp,
} from '@/test/browserApp'

const fixtureCall = fixtureModule<typeof import('./typeChipsGutterFixture')>('/src/plugins/supertags/test/typeChipsGutterFixture.ts')

let browser: Browser | undefined

const openFixture = async (bootWaitMs?: number) => {
  if (!browser) throw new Error('Chromium did not start')
  const page = await openApp(browser, {
    user: {id: 'gutter-fixture', name: 'Layout Tester'},
    context: {viewport: {width: 394, height: 840}, isMobile: true, hasTouch: true},
    bootWaitMs,
  })
  return {page, id: await fixtureCall(page, 'seedTypeChipsGutterFixture')}
}

beforeAll(async () => {
  browser = await launchChromium()
  const {page} = await openFixture(APP_COLD_BOOT_WAIT_MS)
  await page.close()
}, APP_WARM_UP_TIMEOUT_MS)

afterAll(() => browser?.close())

// Budget: a warm boot (APP_BOOT_WAIT_MS) plus the waits below.
it('wraps tagged mobile prose beneath a crowded top-right gutter', async () => {
  const {page, id} = await openFixture()

  const host = page.locator(`[data-block-id="${id}"] .km-gutter-host`).first()
  await host.getByRole('group', {name: 'Block types'}).waitFor({timeout: 10_000})
  await expect.poll(() => host.evaluate(element =>
    element.querySelector(':scope > .km-gutter-top-right')?.getBoundingClientRect().width ?? 0,
  ), {timeout: 10_000}).toBeGreaterThan(230)
  await page.evaluate(async () => {
    await document.fonts.ready
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  })

  const {gutterBounds, lines} = await host.evaluate(element => {
    const gutter = element.querySelector(':scope > .km-gutter-top-right')
    const text = element.querySelector('.block-read-text')
    if (!gutter || !text) throw new Error('Missing gutter or block prose')
    const range = new Range()
    range.selectNodeContents(text.querySelector('p') ?? text)
    return {
      gutterBounds: gutter.getBoundingClientRect().toJSON() as Pick<DOMRect, 'left' | 'top' | 'bottom'>,
      lines: Array.from(range.getClientRects(), rect => ({top: rect.top, bottom: rect.bottom, right: rect.right})),
    }
  })
  expect(lines.length).toBeGreaterThan(1)
  expect(lines[0].top).toBeLessThan(gutterBounds.bottom)
  expect(lines[0].bottom).toBeGreaterThan(gutterBounds.top)
  expect(lines[0].right).toBeLessThanOrEqual(gutterBounds.left + 1)
  const linesBelowGutter = lines.filter(line => line.top >= gutterBounds.bottom)
  expect(Math.max(...linesBelowGutter.map(line => line.right))).toBeGreaterThan(gutterBounds.left + 80)
}, 120_000)

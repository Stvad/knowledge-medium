import {mkdtemp, rm} from 'node:fs/promises'
import {resolve} from 'node:path'
import {chromium, type Browser} from 'playwright'
import {createServer, type ViteDevServer} from 'vite'
import {afterAll, expect, it} from 'vitest'
import type {seedTypeChipsGutterFixture} from './typeChipsGutterFixture'

let server: ViteDevServer | undefined
let browser: Browser | undefined
let cacheDir: string | undefined

afterAll(async () => {
  await browser?.close()
  await server?.close()
  if (cacheDir) await rm(cacheDir, {recursive: true, force: true})
})

it('wraps tagged mobile prose beneath a crowded top-right gutter', async () => {
  cacheDir = await mkdtemp(resolve('node_modules/.vite-type-chips-browser-'))
  server = await createServer({
    cacheDir,
    envFile: false,
    logLevel: 'error',
    server: {host: '127.0.0.1', port: 0, watch: null, forwardConsole: false},
  })
  await server.listen()
  const origin = server.resolvedUrls?.local[0]
  if (!origin) throw new Error('The browser fixture server has no local URL')

  browser = await chromium.launch({headless: true, channel: 'chromium'})
  const page = await browser.newPage({viewport: {width: 394, height: 840}, isMobile: true, hasTouch: true})
  await page.addInitScript(() => {
    localStorage.setItem('ftm.localOnly', 'true')
    localStorage.setItem('ftm.user', JSON.stringify({id: 'gutter-fixture', name: 'Layout Tester'}))
  })
  await page.goto(origin, {waitUntil: 'commit', timeout: 15_000})
  await page.waitForFunction(() => !!window.__omniliner?.repo?.activeWorkspaceId &&
    !!document.querySelector('[data-panel-active="true"]'), null, {timeout: 75_000})
  const fixtureUrl = new URL('/src/plugins/supertags/test/typeChipsGutterFixture.ts', origin).href
  const id = await page.evaluate<Awaited<ReturnType<typeof seedTypeChipsGutterFixture>>>(
    `import(${JSON.stringify(fixtureUrl)}).then(fixture => fixture.seedTypeChipsGutterFixture())`,
  )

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
}, 180_000)

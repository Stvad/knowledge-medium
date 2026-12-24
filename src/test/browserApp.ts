import {chromium, type Browser, type BrowserContextOptions, type Page} from 'playwright'
import {inject} from 'vitest'

/** Budget for a boot once the shared server (`browserAppServer.ts`) has served
 *  the app before. Must stay below `hookTimeout` in `vitest.browser.config.ts`,
 *  since suites boot a page per test in `beforeEach`. */
export const APP_BOOT_WAIT_MS = 60_000

/** Budget for a boot that may be the run's first, which also optimizes
 *  dependencies and transforms every module. Only the file that runs first
 *  pays it, and any file can be first, so each suite boots once in a
 *  `beforeAll` with this wait and `APP_WARM_UP_TIMEOUT_MS` as the hook's own.
 *  The hook's budget must cover this wait plus the suite's waits on its fixture. */
export const APP_COLD_BOOT_WAIT_MS = 150_000
export const APP_WARM_UP_TIMEOUT_MS = 300_000

/** Full Chromium, not Playwright's default headless shell: the shell isolates no
 *  frames and has no prerender, so it hides what a real Chrome does.
 *  `scrollbars` keeps the classic scrollbars, which take width from what they
 *  scroll; Playwright hides them in headless mode. */
export const launchChromium = (args: readonly string[] = [], {scrollbars = false} = {}): Promise<Browser> =>
  chromium.launch({
    headless: true,
    channel: 'chromium',
    args: [...args],
    ignoreDefaultArgs: scrollbars ? ['--hide-scrollbars'] : [],
  })

export interface OpenAppOptions {
  /** The local-only identity the page signs in as. */
  user: {id: string; name: string}
  context?: BrowserContextOptions
  bootWaitMs?: number
  /** Runs on the new page before it navigates, e.g. to add an init script. */
  beforeLoad?: (page: Page) => Promise<unknown>
}

/** A page with the app booted in a fresh local-only profile and its first
 *  panel active. A boot that never gets there fails with what the page shows
 *  and what it logged, and closes the page. */
export async function openApp(browser: Browser, options: OpenAppOptions): Promise<Page> {
  const page = await browser.newPage(options.context)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text())
  })
  await page.addInitScript(user => {
    localStorage.setItem('ftm.localOnly', 'true')
    localStorage.setItem('ftm.user', JSON.stringify(user))
  }, options.user)
  await options.beforeLoad?.(page)
  const bootWaitMs = options.bootWaitMs ?? APP_BOOT_WAIT_MS
  try {
    await page.goto(inject('browserAppOrigin'), {waitUntil: 'commit', timeout: 15_000})
    await page.waitForFunction(() => !!window.__omniliner?.repo?.activeWorkspaceId &&
      !!document.querySelector('[data-panel-active="true"]'), null, {timeout: bootWaitMs})
  } catch (cause) {
    const text = await page.locator('body').innerText().catch(() => '(the page has no body)')
    await page.close()
    throw new Error(`The app did not open its panel within ${bootWaitMs} ms. It shows:\n${text}\nIt logged:\n${errors.join('\n')}`, {cause})
  }
  return page
}

type FixtureExports<M> = {[K in keyof M]: (...args: never[]) => unknown}

/** Calls the exports of a fixture module INSIDE the app's page, where it
 *  shares the app's module instances. `modulePath` is root-relative
 *  (`/src/…/fooFixture.ts`). Arguments cross as JSON, so pass only what
 *  survives it. */
export const fixtureModule = <M extends FixtureExports<M>>(modulePath: string) =>
  <K extends keyof M & string>(page: Page, name: K, ...args: Parameters<M[K]>): Promise<Awaited<ReturnType<M[K]>>> => {
    const url = new URL(modulePath, inject('browserAppOrigin')).href
    return page.evaluate<Awaited<ReturnType<M[K]>>>(
      `import(${JSON.stringify(url)}).then(fixture => fixture[${JSON.stringify(name)}](...${JSON.stringify(args)}))`,
    )
  }

import {defineConfig} from 'vitest/config'
import base, {BROWSER_TESTS} from './vitest.config.ts'

/** Only the tests that drive real browsers through Playwright. They need browser
 *  binaries (`pnpm exec playwright install chromium webkit firefox`), so they run
 *  with `pnpm test:browser` and in their own CI job, not in the gate.
 *  `KM_BOUNDARY_ENGINES=chromium` narrows a local run to what is installed. */
export default defineConfig({
  ...base,
  test: {
    ...base.test,
    // The base config's projects would replace this include with the whole suite.
    projects: undefined,
    setupFiles: [],
    globalSetup: ['./src/test/browserAppServer.ts'],
    // One file at a time: these suites assert geometry against millisecond
    // budgets, and each already fills the machine (a dev server and up to
    // three browser engines), so files running together time each other out.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 120_000,
    include: [BROWSER_TESTS],
    exclude: ['**/node_modules/**'],
  },
})

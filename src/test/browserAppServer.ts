import {mkdtemp, rm} from 'node:fs/promises'
import {resolve} from 'node:path'
import {createServer} from 'vite'
import type {TestProject} from 'vitest/node'

declare module 'vitest' {
  interface ProvidedContext {
    /** Origin of the dev server every app-booting browser test shares. */
    browserAppOrigin: string
  }
}

/** Vitest global setup for `pnpm test:browser`: ONE dev server for the run.
 *  A server per test file made each file optimize dependencies and transform
 *  the whole app again, at the same time as the others. Its dependency cache
 *  starts empty so a run never inherits another server's optimizer state. */
export default async function setup(project: TestProject) {
  const cacheDir = await mkdtemp(resolve('node_modules/.vite-browser-tests-'))
  const server = await createServer({
    cacheDir,
    envFile: false,
    logLevel: 'error',
    server: {host: '127.0.0.1', port: 0, watch: null, forwardConsole: false},
  })
  await server.listen()
  const origin = server.resolvedUrls?.local[0]
  if (!origin) throw new Error('The browser test server has no local URL')
  project.provide('browserAppOrigin', origin)
  return async () => {
    await server.close()
    await rm(cacheDir, {recursive: true, force: true})
  }
}

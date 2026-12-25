/** The production build the browser suites load, and the server they load it
 *  from. */

import {execFile} from 'node:child_process'
import {createHash} from 'node:crypto'
import {createReadStream, globSync, readFileSync, statSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {promisify} from 'node:util'
import {preview} from 'vite'
import {atExit} from '../core/atExit.js'
import {cachedDir} from '../core/cache.js'

const ROOT = resolve(import.meta.dirname, '../../..')
/** Enough to compare a change against the build before it. */
const KEPT_BUILDS = 3

/** What the emitted files depend on, apart from the commit they are stamped with. */
const BUILD_INPUTS = [
  'src/**/*', 'public/**/*', 'vite-plugins/*.ts', 'packages/agent-cli/src/*.ts',
  'index.html', 'package.json', 'pnpm-lock.yaml', 'postcss.config.js', 'tsconfig.app.json', 'vite.config.ts',
  'scripts/bench/browser/buildApp.ts',
]

const buildKey = (): string => {
  const files = globSync(BUILD_INPUTS, {cwd: ROOT, exclude: ['**/test/**', '**/*.test.*']})
    .filter(file => statSync(join(ROOT, file)).isFile()).sort()
  const hash = createHash('sha256')
  for (const file of files) hash.update(`${file}\0`).update(readFileSync(join(ROOT, file))).update('\0')
  return hash.digest('hex').slice(0, 12)
}

export interface AppBuild {
  key: string
  dir: string
}

/** The production build of the working tree, reused while its inputs are unchanged. */
export const appBuild = async (): Promise<AppBuild> => {
  const key = buildKey()
  const dir = await cachedDir('builds', key, KEPT_BUILDS, async outDir => {
    console.error('building the app …')
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('VITE_') && name !== 'APP_BASE_PATH'))
    const building = promisify(execFile)(process.execPath, [join(import.meta.dirname, 'buildApp.ts'), outDir],
      {cwd: ROOT, env: {...env, NODE_ENV: 'production'}, maxBuffer: 1 << 26})
    const built = atExit(() => { building.child.kill() })
    await building.finally(built)
    if (buildKey() !== key) throw new Error('The sources changed while the app was being built: run again')
  })
  return {key, dir}
}

/** Where the server offers the graph file a new profile is seeded from. */
export const GRAPH_PATH = '/__bench/graph.db'

export interface AppServer {
  port: number
  close(): Promise<void>
}

export const serveApp = async (dir: string, graphFile?: string): Promise<AppServer> => {
  const server = await preview({
    configFile: false,
    root: ROOT,
    logLevel: 'error',
    build: {outDir: dir},
    preview: {host: '127.0.0.1', port: 0, cors: false},
    plugins: [{
      name: 'bench-graph',
      configurePreviewServer: ({middlewares}) => {
        middlewares.use(GRAPH_PATH, (_request, response) => {
          if (!graphFile) response.writeHead(404).end()
          else createReadStream(graphFile).pipe(response)
        })
      },
    }],
  })
  const address = server.httpServer.address()
  if (!address || typeof address === 'string') throw new Error('The bench server has no port')
  return {port: address.port, close: () => server.close()}
}


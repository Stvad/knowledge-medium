/** The production build the browser suites load, and the server they load it
 *  from. */

import {execFile} from 'node:child_process'
import {createHash} from 'node:crypto'
import {createReadStream, existsSync, globSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {promisify} from 'node:util'
import {preview} from 'vite'
import {cacheRoot} from '../core/cacheRoot.js'

const ROOT = resolve(import.meta.dirname, '../../..')
const BUILDS = cacheRoot('builds')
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

/** Far longer than any run: a dot-directory this old was left by a killed one. */
const ABANDONED_MS = 3 * 3_600_000

/** Drops all but the `keep` most recently used entries of the cache at `root`,
 *  and what killed runs left there. Work in progress lives in dot-directories. */
const pruneCache = (root: string, keep: number): void => {
  const dirs = readdirSync(root)
    .map(name => ({name, dir: join(root, name)}))
    .flatMap(entry => {
      const stat = statSync(entry.dir, {throwIfNoEntry: false})
      return stat ? [{...entry, usedAt: stat.mtimeMs}] : []
    })
    .sort((a, b) => b.usedAt - a.usedAt)
  const working = dirs.filter(({name}) => name.startsWith('.'))
  const entries = dirs.filter(({name}) => !name.startsWith('.'))
  const abandoned = working.filter(({usedAt}) => Date.now() - usedAt > ABANDONED_MS)
  for (const {dir} of [...abandoned, ...entries.slice(keep)]) rmSync(dir, {recursive: true, force: true})
}

/** `root/key`, built by `fill` on first use. Processes that race build it twice
 *  and keep the first. */
export const cachedDir = async (root: string, key: string, keep: number, fill: (dir: string) => Promise<void>): Promise<string> => {
  mkdirSync(root, {recursive: true})
  const dir = join(root, key)
  if (!existsSync(dir)) {
    const staged = mkdtempSync(join(root, '.building-'))
    try {
      await fill(staged)
      if (!existsSync(dir)) renameSync(staged, dir)
    } finally {
      rmSync(staged, {recursive: true, force: true})
    }
  }
  utimesSync(dir, new Date(), new Date())
  pruneCache(root, keep)
  return dir
}

export interface AppBuild {
  key: string
  dir: string
}

/** The production build of the working tree, reused while its inputs are unchanged. */
export const appBuild = async (): Promise<AppBuild> => {
  const key = buildKey()
  const dir = await cachedDir(BUILDS, key, KEPT_BUILDS, async outDir => {
    console.error('building the app …')
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('VITE_') && name !== 'APP_BASE_PATH'))
    await promisify(execFile)(process.execPath, [join(import.meta.dirname, 'buildApp.ts'), outDir],
      {cwd: ROOT, env: {...env, NODE_ENV: 'production'}, maxBuffer: 1 << 26})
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


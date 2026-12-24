import {execFileSync} from 'node:child_process'
import {createRequire} from 'node:module'
import {existsSync, mkdirSync, renameSync, statSync} from 'node:fs'
import {basename, dirname, join} from 'node:path'
import {cacheRoot, scratchDir} from './cache.js'

/** The loadable SQLite extension compiled from the C file `source`, once per
 *  version of it. Built to a private name first, so two runs never load half a
 *  file. The header is the one `better-sqlite3` vendors: Apple's omits the
 *  extension API. */
export const sqliteExtension = (source: string): string => {
  const built = join(cacheRoot('extensions'), `${basename(source, '.c')}.dylib`)
  if (existsSync(built) && statSync(built).mtimeMs >= statSync(source).mtimeMs) return built
  const header = join(dirname(createRequire(import.meta.url).resolve('better-sqlite3/package.json')), 'deps/sqlite3')
  mkdirSync(dirname(built), {recursive: true})
  const partial = join(scratchDir('extension'), basename(built))
  const flags = process.platform === 'darwin' ? ['-dynamiclib', '-undefined', 'dynamic_lookup'] : ['-shared']
  execFileSync('cc', ['-O2', '-fPIC', ...flags, `-I${header}`, source, '-o', partial])
  renameSync(partial, built)
  return built
}

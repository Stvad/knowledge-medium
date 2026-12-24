/** Where the benches keep files: what is slow to make, between runs, and what
 *  one run needs, until it ends.
 *
 *  Inside the checkout, never the system temp directory: these are loaded as
 *  code and opened as browser profiles, and other users may write there. */

import {existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {pidAlive} from '../../pid-alive.mjs'
import {atExit} from './atExit.js'

export const cacheRoot = (name: string): string =>
  join(resolve(import.meta.dirname, '../../..'), 'tmp', 'bench-cache', name)

const remove = (dir: string): void => rmSync(dir, {recursive: true, force: true, maxRetries: 5})

let ownDir: string | undefined

/** This process's own directory, deleted when it ends. One left by a process
 *  that was killed outright is deleted by the next. */
const runDir = (): string => {
  if (ownDir) return ownDir
  const root = cacheRoot('runs')
  mkdirSync(root, {recursive: true})
  for (const name of readdirSync(root)) if (!pidAlive(Number.parseInt(name))) remove(join(root, name))
  const dir = ownDir = mkdtempSync(join(root, `${process.pid}-`))
  atExit(() => remove(dir))
  return dir
}

/** A new empty directory that lasts as long as this process at most. */
export const scratchDir = (name: string): string => mkdtempSync(join(runDir(), `${name}-`))

/** The system's own, for a program that cannot use {@link redirectTemp}'s. */
export const SYSTEM_TEMP = tmpdir()

/** Makes the run's directory the temp directory, so the database copies
 *  `createTestDb` makes are deleted with it. */
export const redirectTemp = (): void => {
  const shared = join(SYSTEM_TEMP, 'ps-test-template-cache')
  mkdirSync(shared, {recursive: true})
  symlinkSync(shared, join(runDir(), 'ps-test-template-cache'))
  process.env.TMPDIR = runDir()
}

/** `<name>/<key>`, built by `fill` on first use, keeping the `keep` most
 *  recently used. Processes that race build it twice and keep the first. */
export const cachedDir = async (name: string, key: string, keep: number, fill: (dir: string) => Promise<void>): Promise<string> => {
  const root = cacheRoot(name)
  mkdirSync(root, {recursive: true})
  const dir = join(root, key)
  if (!existsSync(dir)) {
    const staged = scratchDir('building')
    await fill(staged)
    try {
      renameSync(staged, dir)
    } catch (error) {
      if (!existsSync(dir)) throw error
    }
  }
  utimesSync(dir, new Date(), new Date())
  const usedAt = (entry: string) => statSync(join(root, entry), {throwIfNoEntry: false})?.mtimeMs ?? 0
  for (const entry of readdirSync(root).sort((a, b) => usedAt(b) - usedAt(a)).slice(keep)) remove(join(root, entry))
  return dir
}

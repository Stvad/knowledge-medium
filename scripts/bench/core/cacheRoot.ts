import {join, resolve} from 'node:path'

/** Where the benches keep what is slow to make (graphs, builds, profiles).
 *  Inside the checkout, never the system temp directory: these are loaded as
 *  code and opened as browser profiles, and other users may write there. */
export const cacheRoot = (name: string): string =>
  join(resolve(import.meta.dirname, '../../..'), 'tmp', 'bench-cache', name)

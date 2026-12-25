import {ChangeScope, type Tx} from '@/data/api'
import type {Repo} from '@/data/repo.js'

/** `written`, once the references it named are parsed too. That parsing writes
 *  by itself, and would race the builder's next write: rows would be stamped in
 *  the order one build happened to run them. */
export const settled = async <T>(repo: Repo, written: Promise<T>): Promise<T> => {
  const result = await written
  await repo.awaitProcessors()
  return result
}

/** One block write of the template. */
export const write = <T>(repo: Repo, fn: (tx: Tx) => Promise<T>): Promise<T> =>
  settled(repo, repo.tx(fn, {scope: ChangeScope.BlockDefault}))

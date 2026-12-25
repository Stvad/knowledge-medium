/** Run `work` holding a named Web Lock, which is exclusive across every tab and
 *  worker of this origin. A concurrent caller queues behind the holder, until
 *  `signal` aborts; that never ends `work` itself. Runs `work` directly where
 *  `navigator.locks` is absent. */
export const withLock = async <T>(name: string, work: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined
  // `async`: Node never releases a lock whose callback throws synchronously.
  return locks?.request ? locks.request(name, signal ? {signal} : {}, async () => work()) : work()
}

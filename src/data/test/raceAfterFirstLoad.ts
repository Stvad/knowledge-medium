/** Land a write between a gesture's early check and its writing tx: after the
 *  FIRST `load()` of `handle` resolves, run `write` (a raw `db.writeTransaction`,
 *  so no processor repairs it) and only then hand the already-read result back.
 *  The handle must be the cached one the code under test will obtain (same
 *  query args). `fired()` lets the test assert the race actually happened. */
export const raceAfterFirstLoad = <T>(
  handle: {load: () => Promise<T>},
  write: () => Promise<void>,
): {fired: () => boolean} => {
  const load = handle.load.bind(handle)
  let fired = false
  handle.load = async () => {
    const result = await load()
    if (!fired) {
      fired = true
      await write()
    }
    return result
  }
  return {fired: () => fired}
}

/** The file whose `Math.random` the calling function is about to answer. */
const callerFile = (): string => {
  const {prepareStackTrace, stackTraceLimit} = Error
  const at: {stack?: unknown} = {}
  try {
    Error.stackTraceLimit = 3
    Error.prepareStackTrace = (_error, sites) => sites
    Error.captureStackTrace(at)
    return (at.stack as NodeJS.CallSite[])[2]?.getFileName() ?? ''
  } finally {
    Object.assign(Error, {prepareStackTrace, stackTraceLimit})
  }
}

/** Draws the jitter of order keys from one fixed sequence, and returns the
 *  undoing of that. Every other caller keeps its own randomness: the database
 *  driver draws an id for each message, so how often depends on timing. */
export const fixJitter = (): (() => void) => {
  const random = Math.random
  let state = 0
  Math.random = () => {
    if (!callerFile().includes('fractional-indexing-jittered')) return random()
    // mulberry32
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), state | 1)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32
  }
  return () => { Math.random = random }
}

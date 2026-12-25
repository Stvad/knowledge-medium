/** What the reads behind a page waited for: the arithmetic of `readTimeline.ts`,
 *  on plain records. Times are milliseconds on one clock. */

/** One read's turn on a connection. */
export interface ReadTurn {
  sql: string
  rows: number
  /** Asked for a connection, was given one, and had handed it back. */
  asked: number
  granted: number
  released: number
  /** Time SQLite ran for it, in the worker. */
  sqlMs: number
}

/** One run of a query's resolver. */
export interface Resolve {
  name: string
  from: number
  to: number
}

/** Where the time of a wait went. */
export interface Wait {
  /** Behind other turns, for a connection. */
  queueMs: number
  /** In SQLite. */
  sqlMs: number
  /** The rest: messages to the worker and back, their replies waiting for the
   *  main thread, and the app's own code. */
  jsMs: number
}

/** Two clocks meet in a turn, and a batch is sent a microtask after the resolver
 *  that asks for it starts. */
const SLACK_MS = 0.5

/** The reads that led up to `at`, first one first: the last to be answered by
 *  then, the last answered before that one was asked for, and so on back to
 *  `from`. One of them need not have caused the next: it is the longest chain
 *  there can be, not a proof of one. */
export const chainTo = (turns: readonly ReadTurn[], from: number, at: number): ReadTurn[] => {
  const chain: ReadTurn[] = []
  for (let until = at; ;) {
    const last = turns.reduce<ReadTurn | null>((best, turn) =>
      turn.released <= until && turn.asked >= from - SLACK_MS && turn.released > (best?.released ?? -Infinity) ? turn : best, null)
    if (!last) return chain.reverse()
    chain.push(last)
    until = last.asked
  }
}

/** A reply settles its resolver before the page handles another one, so the
 *  chain up to its end is the resolver's own reads. */
export const waitOf = (turns: readonly ReadTurn[], {from, to}: Resolve): Wait => {
  const own = chainTo(turns, from, to)
  const queueMs = own.reduce((sum, {asked, granted}) => sum + granted - asked, 0)
  const sqlMs = own.reduce((sum, turn) => sum + turn.sqlMs, 0)
  return {queueMs, sqlMs, jsMs: Math.max(0, to - from - queueMs - sqlMs)}
}

export const totalWait = (waits: readonly Wait[]): Wait => waits.reduce((sum, wait) => ({
  queueMs: sum.queueMs + wait.queueMs, sqlMs: sum.sqlMs + wait.sqlMs, jsMs: sum.jsMs + wait.jsMs,
}), {queueMs: 0, sqlMs: 0, jsMs: 0})

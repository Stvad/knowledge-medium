/** Follows the reads of an opening page one by one: when each was asked for, got
 *  a connection, ran and came back, which queries it answered, and what those of
 *  the visible rows waited for. */

import type {PageWork} from '../../browser/pageCounters.js'
import type {BenchSession} from '../../browser/session.js'
import type {Probe} from '../../core/measure.js'
import {normalizeSql} from '../../core/sqlProbe.js'
import {chainTo, totalWait, waitOf, type ReadTurn, type Resolve} from './readTurns.js'

/** What every visible row asks for beside its children. */
const BADGE_QUERIES = ['backlinks.countForBlock', 'annotations.threadsForBlock', 'annotations.commentLinksForBlock']
const CHILDREN_QUERY = 'core.childIds'

type Statement = PageWork['locks'][number]['statements'][number]

/** One statement as its worker saw it. */
interface WorkerCall {
  sql: string
  began: number
  done: number
}

interface TimelineGlobals {
  __resolves?: Resolve[]
  __workerCalls?: WorkerCall[]
}

/** In the page: notes every resolver run. */
const recordResolves = (): void => {
  const globals = window as unknown as TimelineGlobals
  if (globals.__resolves) return
  globals.__resolves = []
  const metrics = window.__omniliner!.repo!.queryMetrics
  const record = metrics.record.bind(metrics)
  metrics.record = (name, ms, uncontended) => {
    const to = performance.now()
    globals.__resolves!.push({name, from: to - ms, to})
    record(name, ms, uncontended)
  }
}

/** In a database worker, which PowerSync calls through Comlink: a request
 *  carries an id its reply repeats. */
const recordWorkerCalls = (): void => {
  const globals = globalThis as unknown as TimelineGlobals
  if (globals.__workerCalls) return
  const calls: WorkerCall[] = globals.__workerCalls = []
  interface Message {id?: string; path?: string[]; argumentList?: {value?: unknown}[]}
  const running = new Map<string, {sql: string; began: number}>()
  // The listener that runs a statement reads the request first. Another one
  // added here would hear it only after that.
  const {get} = Object.getOwnPropertyDescriptor(MessageEvent.prototype, 'data')!
  Object.defineProperty(MessageEvent.prototype, 'data', {
    configurable: true,
    get(this: MessageEvent) {
      const began = performance.now()
      const data = get!.call(this) as Message | null
      const sql = data?.argumentList?.[1]?.value
      if (data?.id && typeof sql === 'string' && !running.has(data.id)) running.set(data.id, {sql, began})
      return data
    },
  })
  const send = MessagePort.prototype.postMessage as (...args: unknown[]) => void
  MessagePort.prototype.postMessage = function (this: MessagePort, ...args: unknown[]) {
    const id = (args[0] as Message | null)?.id
    const call = id === undefined ? undefined : running.get(id)
    if (call) {
      calls.push({...call, done: performance.now()})
      running.delete(id!)
    }
    send.apply(this, args)
  }
}

/** Blocks whose children were read under more than one view of them. */
const listedTwice = (): number => {
  const {handles} = window.__omniliner!.repo!.handleStore as unknown as {handles: Map<string, {peek(): unknown}>}
  const seen = new Map<string, number>()
  for (const [key, handle] of handles) {
    const id = key.startsWith('query:core.childIds@') && handle.peek() ? /\["id",\["string","([^"]+)"/.exec(key)?.[1] : undefined
    if (id) seen.set(id, (seen.get(id) ?? 0) + 1)
  }
  return [...seen.values()].filter(n => n > 1).length
}

/** SQLite's part of each statement. The workers' clocks are not exactly the
 *  page's, so the calls of one text are paired in order, not by time. */
const timeInSql = ({locks}: PageWork, calls: readonly WorkerCall[]): Map<Statement, number> => {
  const byText = new Map<string, WorkerCall[]>()
  for (const call of [...calls].sort((a, b) => a.began - b.began)) byText.set(call.sql, [...byText.get(call.sql) ?? [], call])
  const sent = locks.flatMap(({statements}) => statements).sort((a, b) => a.at - b.at)
  return new Map(sent.map(statement => {
    const call = byText.get(statement.sql)?.shift()
    if (!call) throw new Error(`No worker ran: ${normalizeSql(statement.sql).slice(0, 80)}`)
    return [statement, call.done - call.began]
  }))
}

const readTurns = (work: PageWork, calls: readonly WorkerCall[]): ReadTurn[] => {
  const inSql = timeInSql(work, calls)
  return work.locks.flatMap(({lane, from, granted, to, statements}) => lane !== 'read' || granted === null || to === null ? [] : [{
    sql: statements.map(({sql}) => sql).join('; '),
    rows: statements.reduce((sum, {rows}) => sum + rows, 0),
    asked: from, granted, released: to,
    sqlMs: statements.reduce((sum, statement) => sum + inSql.get(statement)!, 0),
  }]).sort((a, b) => a.asked - b.asked)
}

const percent = (part: number, whole: number): number => whole > 0 ? part / whole * 100 : 0
const ms = (value: number): string => value.toFixed(1).padStart(6)

export class ReadTimeline implements Probe {
  private lastGauges: Record<string, number> = {}
  private lines: string[] = []
  private twiceBefore = 0

  /** `held`: the page's handles are still held, so its rows ask nothing. */
  constructor(private readonly session: BenchSession, private readonly held = false) {}

  async start(): Promise<void> {
    const {page} = this.session
    await page.evaluate(recordResolves)
    for (const worker of page.workers()) {
      await worker.evaluate(recordWorkerCalls)
      await worker.evaluate(() => { (globalThis as unknown as TimelineGlobals).__workerCalls!.length = 0 })
    }
    this.twiceBefore = await page.evaluate(listedTwice)
    await page.evaluate(() => { (window as unknown as TimelineGlobals).__resolves!.length = 0 })
  }

  async stop(): Promise<Record<string, number>> {
    const {page} = this.session
    const {work, resolves} = await page.evaluate(() => ({
      work: window.__bench.read(), resolves: (window as unknown as TimelineGlobals).__resolves!,
    }))
    const twice = await page.evaluate(listedTwice)
    const workers = (await Promise.all(page.workers().map(worker =>
      worker.evaluate(() => (globalThis as unknown as TimelineGlobals).__workerCalls ?? [])))).flat()
    const turns = readTurns(work, workers)
    this.report(work, turns, resolves)
    return {childrenListedTwice: twice - this.twiceBefore}
  }

  gauges(): Record<string, number> {
    return this.lastGauges
  }

  explain(): string[] {
    return this.lines
  }

  private report({startedAt, paintMs, locks}: PageWork, turns: readonly ReadTurn[], resolves: readonly Resolve[]): void {
    const start = startedAt ?? turns[0]?.asked ?? 0
    const badges = resolves.filter(({name}) => BADGE_QUERIES.includes(name))
    // A query renamed or no longer asked would report a wait of nothing.
    if (!this.held) {
      if (!resolves.some(({name}) => name === CHILDREN_QUERY)) throw new Error(`No ${CHILDREN_QUERY} ran`)
      if (badges.length === 0) throw new Error(`None of ${BADGE_QUERIES.join(', ')} ran`)
    }
    const badgesAt = badges.reduce((last, {to}) => Math.max(last, to), start)
    const before = turns.filter(({asked}) => asked <= badgesAt)
    const held = before.reduce((sum, {granted, released}) => sum + released - granted, 0)
    const inSql = before.reduce((sum, {sqlMs}) => sum + sqlMs, 0)
    const waits = (names: readonly string[]) => {
      const of = resolves.filter(({name}) => names.includes(name))
      const total = totalWait(of.map(resolve => waitOf(turns, resolve)))
      const whole = total.queueMs + total.sqlMs + total.jsMs
      return {meanMs: of.length ? whole / of.length : 0, queue: percent(total.queueMs, whole), sql: percent(total.sqlMs, whole)}
    }
    const [badge, children] = [waits(BADGE_QUERIES), waits([CHILDREN_QUERY])]
    const toBadges = chainTo(turns, start, badgesAt)
    this.lastGauges = {
      badgesMs: badgesAt - start,
      chainToPaint: chainTo(turns, start, start + (paintMs ?? 0)).length,
      chainToBadges: toBadges.length,
      badgeWaitMs: badge.meanMs, 'badgeQueue%': badge.queue, 'badgeSql%': badge.sql,
      childrenWaitMs: children.meanMs, 'childrenQueue%': children.queue, 'childrenSql%': children.sql,
      connectionSqlMs: inSql,
      connectionIdleMs: held - inSql,
    }

    const answers = new Map<ReadTurn, Set<string>>(turns.map(turn => [turn, new Set()]))
    for (const resolve of resolves) for (const turn of chainTo(turns, resolve.from, resolve.to)) answers.get(turn)!.add(resolve.name)
    const line = (turn: ReadTurn) => {
      const {sql, rows, asked, granted, released, sqlMs} = turn
      return `asked ${ms(asked - start)} got ${ms(granted - start)} back ${ms(released - start)} | sql ${ms(sqlMs)} rows ${String(rows).padStart(4)} `
      + `${[...answers.get(turn)!].join(' ') || '(no query)'}: ${normalizeSql(sql).slice(0, 90)}`
    }
    const names = [...new Set(resolves.map(({name}) => name))]
    this.lines = [
      `painted ${ms(paintMs ?? NaN)}, badges ${ms(badgesAt - start)}`,
      ...turns.map(line),
      // Readers may use the writing connection too, once it is free.
      'writes:', ...locks.filter(({lane}) => lane === 'tx').map(({from, granted, to, statements}) =>
        `asked ${ms(from - start)} got ${ms((granted ?? NaN) - start)} back ${ms((to ?? NaN) - start)} | ${statements.length} statements`),
      'chain to the last badge:', ...toBadges.map(line),
      'per query: runs, mean ms, of it in the queue and in SQLite, last one done',
      ...names.map(name => {
        const {meanMs, queue, sql} = waits([name])
        const of = resolves.filter(resolve => resolve.name === name)
        return `${name} ×${of.length} ${ms(meanMs)} queue ${queue.toFixed(0)}% sql ${sql.toFixed(0)}% done ${ms(Math.max(...of.map(({to}) => to)) - start)}`
      }),
    ]
  }
}

/** Records a page load from inside the page, as `window.__boot`: what crossed to
 *  the database worker and when, and what had been spent when content painted. */

import type {PageStatement, PageWork} from '../../browser/pageCounters.js'

/** One call to a worker and its reply. */
export interface WireCall {
  /** The worker method, such as `execute` or `requestAccess`. */
  method: string
  sql: string | null
  start: number
  /** Null while the reply is outstanding. */
  end: number | null
}

export interface PaintedContent {
  /** Milliseconds from the navigation. */
  at: number
  work: PageWork
  statements: PageStatement[]
  /** Rows whose text was in the document. */
  rows: number
}

declare global {
  interface Window {
    __boot?: {
      calls: WireCall[]
      /** When the open page's own text had painted. */
      titleAt: number | null
      content: PaintedContent | null
      longTasks: {start: number; ms: number}[]
    }
  }
}

/** Runs before the page's own scripts, sent as source, so it names nothing
 *  outside itself. Install it after `installPageCounters`. */
export const installBootRecorder = (): void => {
  if (window !== top || location.protocol !== 'http:' || location.pathname !== '/') return

  const calls: WireCall[] = []
  const boot: NonNullable<Window['__boot']> = {calls, titleAt: null, content: null, longTasks: []}
  window.__boot = boot

  // ── Worker calls. PowerSync speaks Comlink: a request carries an id its reply
  // repeats.
  interface Request {id?: string; type?: string; path?: string[]; argumentList?: {value?: unknown}[]}
  const pending = new WeakMap<object, Map<string, WireCall>>()
  const track = (endpoint: Worker | MessagePort, message: Request | null) => {
    if (typeof message?.id !== 'string' || !Array.isArray(message.path)) return
    let open = pending.get(endpoint)
    if (!open) {
      const byId = new Map<string, WireCall>()
      open = byId
      pending.set(endpoint, byId)
      endpoint.addEventListener('message', event => {
        const id = ((event as MessageEvent).data as Request | null)?.id
        const call = id === undefined ? undefined : byId.get(id)
        if (!call) return
        call.end = performance.now()
        byId.delete(id!)
      })
    }
    // `execute(leaseToken, sql, params)`
    const statement = message.argumentList?.[1]?.value
    const sql = typeof statement === 'string' ? statement : null
    const call: WireCall = {method: message.path.at(-1) ?? message.type ?? '?', sql, start: performance.now(), end: null}
    open.set(message.id, call)
    calls.push(call)
  }
  for (const {prototype} of [Worker, MessagePort]) {
    const send = prototype.postMessage as (...args: unknown[]) => void
    prototype.postMessage = function (this: Worker | MessagePort, ...args: unknown[]) {
      track(this, args[0] as Request | null)
      send.apply(this, args)
    }
  }

  new PerformanceObserver(list => {
    for (const {startTime, duration} of list.getEntries()) boot.longTasks.push({start: startTime, ms: duration})
  }).observe({type: 'longtask', buffered: true})

  // ── What is on screen: the open page's own text, then a row under it.
  const rowsWithText = () => [...document.querySelectorAll('[data-panel-active="true"] .block-content')]
    .filter(row => row.textContent?.trim()).length
  /** Runs `then` once the frame in which `rows` rows had text has painted. */
  const whenPainted = (rows: number, then: () => void) => {
    if (rowsWithText() < rows) {
      requestAnimationFrame(() => whenPainted(rows, then))
      return
    }
    const {port1, port2} = new MessageChannel()
    port1.onmessage = then
    port2.postMessage(null)
  }
  requestAnimationFrame(() => {
    whenPainted(1, () => { boot.titleAt = performance.now() })
    whenPainted(2, () => {
      boot.content = {
        at: performance.now(), work: window.__bench.read(), statements: window.__bench.statements(), rows: rowsWithText(),
      }
    })
  })
}

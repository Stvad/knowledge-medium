/** The counters that run inside the app's page, as `window.__bench`. */

import type {Repo} from '@/data/repo.js'

/** One turn on a database connection. */
export interface PageLock {
  lane: 'tx' | 'read'
  /** Asked for the connection, and gave it back; null while it is held. */
  from: number
  /** Got it; null while it waits. */
  granted: number | null
  to: number | null
  statements: {sql: string; rows: number; ms: number; at: number}[]
}

/** What the page did since `reset`. Times are `performance.now()`'s. */
export interface PageWork {
  locks: PageLock[]
  /** React commits, each with its component renders by name. */
  commits: {at: number; renders: Record<string, number>}[]
  /** Main-thread tasks over 50 ms, and the part of each past 50 ms. */
  longTasks: number
  longTaskMs: number
  blockingMs: number
  /** Animation frames over 50 ms, whatever number of tasks filled them. */
  longFrames: number
  /** From the gesture's start; null when nothing marked one. */
  paintMs: number | null
  quietMs: number | null
  /** When the gesture started. */
  startedAt: number | null
}

/** React's record of one component, as far as the counters read it. */
export interface Fiber {
  tag: number
  flags: number
  type: unknown
  memoizedProps: {block?: {id?: unknown}; blockId?: unknown} | null
  child: Fiber | null
  sibling: Fiber | null
  return: Fiber | null
  alternate: Fiber | null
}

export interface PageBench {
  /** The app's own instance of `src/<path>`: the build emits every source module
   *  at its own path. */
  module<M>(path: string): Promise<M>
  reset(): void
  read(): PageWork
  /** Called for every component render; `mounted` when the commit added it. */
  onRender: ((fiber: Fiber, name: string, mounted: boolean) => void) | null
  /** Resolves once the app has nothing running and there has been no input, SQL,
   *  React commit or long task for `gapMs`. */
  quiet(gapMs: number, timeoutMs: number): Promise<void>
  /** Starts the gesture's clock. The first pointer or key press after `watch`
   *  starts it too, so only a gesture made by script calls this. */
  begin(): void
  /** Watches for `shown` to turn true, from the gesture's start. */
  watch(shown: () => unknown): void
  /** Resolves when the frame in which `shown` was first true has been painted. */
  painted(timeoutMs: number): Promise<number>
}

declare global {
  interface Window {
    __bench: PageBench
  }
}

/** Runs before any of the page's own scripts. Sent to the page as source, so it
 *  can name nothing outside itself. */
export const installPageCounters = ({userId, idleJobsMs}: {userId: string; idleJobsMs: number}): void => {
  // Not in frames, nor in the origin's other documents, where importing one of
  // the app's modules would start the app.
  if (window !== top || location.protocol !== 'http:' || location.pathname !== '/') return

  let commits: PageWork['commits'] = []
  let locks: PageLock[] = []
  let inFlight = 0
  let lastActivity = 0
  let tasks: {end: number; ms: number}[] = []
  let longFrames = 0
  let started: number | null = null
  let paintedAt: number | null = null
  let shown: (() => unknown) | null = null

  // Housekeeping the app leaves for a tab open that long would land in whichever
  // case is running by then.
  for (const name of ['setTimeout', 'setInterval'] as const) {
    const set = window[name] as (...args: unknown[]) => number
    Object.assign(window, {[name]: (run: unknown, ms = 0, ...args: unknown[]) => ms >= idleJobsMs ? 0 : set(run, ms, ...args)})
  }

  // Built from text: vite-node rewrites an `import()` it can see into its own.
  const importUrl = new Function('url', 'return import(url)') as (url: string) => Promise<unknown>
  const appModule = <M>(path: string) => importUrl(`/src/${path}.js`) as Promise<M>

  const touch = (at = performance.now()) => { lastActivity = Math.max(lastActivity, at) }

  // ── React: production builds report every commit to this hook.
  /** Function, class, forward-ref, memo and simple-memo components. */
  const COMPONENT_TAGS = new Set([0, 1, 11, 14, 15])
  const PERFORMED_WORK = 1
  const nameOf = (type: unknown): string => {
    const component = type as {displayName?: string; name?: string; type?: unknown; render?: {name?: string}} | null
    return component?.displayName || component?.name || (component?.type ? nameOf(component.type) : component?.render?.name) || '(anonymous)'
  }
  const countRenders = (root: Fiber): Record<string, number> => {
    const renders: Record<string, number> = {}
    const pending: {fiber: Fiber; mounted: boolean}[] = [{fiber: root, mounted: !root.alternate}]
    for (let next = pending.pop(); next; next = pending.pop()) {
      const {fiber, mounted} = next
      if (COMPONENT_TAGS.has(fiber.tag) && fiber.flags & PERFORMED_WORK) {
        const name = nameOf(fiber.type)
        renders[name] = (renders[name] ?? 0) + 1
        window.__bench.onRender?.(fiber, name, mounted)
      }
      // The same child list means React skipped everything below this fiber.
      if (!mounted && fiber.child === fiber.alternate?.child) continue
      for (let child = fiber.child; child; child = child.sibling) {
        pending.push({fiber: child, mounted: !child.alternate})
      }
    }
    return renders
  }
  Object.assign(window, {
    __REACT_DEVTOOLS_GLOBAL_HOOK__: {
      renderers: new Map(),
      supportsFiber: true,
      inject: () => 1,
      onCommitFiberRoot: (_renderer: number, root: {current: Fiber}) => {
        commits.push({at: performance.now(), renders: countRenders(root.current)})
        touch()
      },
      onCommitFiberUnmount: () => {},
      onPostCommitFiberRoot: () => {},
    },
  })

  // ── Main thread
  const observe = (type: string, each: (entry: PerformanceEntry) => void): (() => void) => {
    const observer = new PerformanceObserver(list => list.getEntries().forEach(each))
    observer.observe({type, buffered: true})
    return () => observer.takeRecords().forEach(each)
  }
  const flushTasks = observe('longtask', ({startTime, duration}) => {
    tasks.push({end: startTime + duration, ms: duration})
    touch(startTime + duration)
  })
  const flushFrames = observe('long-animation-frame', () => { longFrames++ })

  // ── SQL: every statement passes one of the adapter's two locks.
  type Lock = (fn: (context: object) => Promise<unknown>, options?: unknown) => Promise<unknown>
  const METHODS = new Set(['execute', 'executeRaw', 'executeBatch', 'getAll', 'getOptional', 'get'])
  const rowsOf = (result: unknown): number => {
    const rows = Array.isArray(result) ? result : (result as {rows?: {length?: number}} | null)?.rows
    return rows ? rows.length ?? 0 : result ? 1 : 0
  }
  const counted = (context: object, {statements}: PageLock): object => new Proxy(context, {
    get: (inner, key) => {
      const value = Reflect.get(inner, key, inner) as unknown
      if (typeof value !== 'function') return value
      if (!METHODS.has(key as string)) return value.bind(inner) as unknown
      return async (sql: string, ...rest: unknown[]) => {
        const at = performance.now()
        const result = await (value as (...args: unknown[]) => Promise<unknown>).call(inner, sql, ...rest)
        if (!/^\s*(BEGIN|COMMIT|ROLLBACK)/i.test(sql)) statements.push({sql, rows: rowsOf(result), ms: performance.now() - at, at})
        return result
      }
    },
  })
  const tapLocks = (adapter: object) => {
    // The app's adapter is a proxy whose own locks call the target's. Setting a
    // lock through it lands on the target, so read the target's too: the
    // proxy's would call back into the replacement.
    const target = Object.getPrototypeOf(adapter) as Record<string, Lock>
    for (const [name, lane] of [['readLock', 'read'], ['writeLock', 'tx']] as const) {
      const take = (Object.getOwnPropertyDescriptor(adapter, name)?.value as Lock | undefined ?? target[name]).bind(adapter)
      const lock: Lock = async (fn, options) => {
        const turn: PageLock = {lane, from: performance.now(), granted: null, to: null, statements: []}
        locks.push(turn)
        inFlight++
        try {
          return await take(context => {
            turn.granted = performance.now()
            return fn(counted(context, turn))
          }, options)
        } finally {
          turn.to = performance.now()
          inFlight--
          touch()
        }
      }
      Reflect.set(adapter, name, lock)
    }
  }
  const tapDatabase = async () => {
    const {getPowerSyncDb} = await appModule<typeof import('@/data/repoProvider.js')>('data/repoProvider')
    const attempt = () => {
      try {
        tapLocks(getPowerSyncDb(userId).database)
      } catch {
        // It refuses until the app has prepared the database file.
        setTimeout(attempt, 1)
      }
    }
    attempt()
  }
  // Once the document is parsed (an import before its import map would disable
  // the map) and before the app's own module script runs.
  document.addEventListener('readystatechange', () => { void tapDatabase() }, {once: true})

  // ── Gesture clock
  const begin = (at = performance.now()) => {
    started ??= at
    touch(at)
  }
  for (const type of ['pointerdown', 'keydown', 'wheel']) {
    addEventListener(type, event => {
      if (shown) begin(event.timeStamp)
      // Work an input only schedules, such as the editor's debounced save, is
      // still to come: `quiet` waits its gap from here.
      touch(event.timeStamp)
    }, {capture: true, passive: true})
  }
  const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve))
  const afterPaint = () => new Promise<void>(resolve => requestAnimationFrame(() => {
    const {port1, port2} = new MessageChannel()
    port1.onmessage = () => resolve()
    port2.postMessage(null)
  }))
  const within = async <T>(promise: Promise<T>, ms: number, what: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} within ${ms} ms`)), ms)
    })
    try {
      return await Promise.race([promise, late])
    } finally {
      clearTimeout(timer)
    }
  }

  let watching: Promise<number> | null = null
  const watchFrames = async (test: () => unknown): Promise<number> => {
    while (started === null || !test()) {
      if (shown !== test) throw new Error('Another gesture replaced this one')
      await nextFrame()
    }
    await afterPaint()
    paintedAt = performance.now()
    return paintedAt - started
  }

  window.__bench = {
    module: appModule,
    onRender: null,
    reset() {
      flushTasks()
      flushFrames();
      [commits, locks, tasks, longFrames] = [[], [], [], 0]
      started = paintedAt = shown = watching = null
    },
    read() {
      flushTasks()
      flushFrames()
      const sum = (values: number[]) => values.reduce((total, value) => total + value, 0)
      return {
        // Copied: an open lock goes on changing.
        locks: structuredClone(locks), commits: [...commits],
        longTasks: tasks.length,
        longTaskMs: sum(tasks.map(t => t.ms)),
        blockingMs: sum(tasks.map(t => t.ms - 50)),
        longFrames,
        paintMs: started !== null && paintedAt !== null ? paintedAt - started : null,
        quietMs: started !== null ? Math.max(0, lastActivity - started) : null,
        startedAt: started,
      }
    },
    quiet: (gapMs, timeoutMs) => {
      const deadline = performance.now() + timeoutMs
      const settle = async () => {
        while (performance.now() < deadline) {
          const repo = (window.__omniliner as {repo?: Repo} | undefined)?.repo
          await repo?.awaitDeferredWork()
          await new Promise(resolve => requestIdleCallback(resolve, {timeout: 1000}))
          flushTasks()
          if (inFlight === 0 && performance.now() - lastActivity >= gapMs) return
          await new Promise(resolve => setTimeout(resolve, 20))
        }
      }
      return within(settle(), timeoutMs, 'The app did not go quiet')
    },
    begin: () => begin(),
    watch(test) {
      started = paintedAt = null
      shown = test
      watching = watchFrames(test)
      watching.catch(() => {})
    },
    painted: timeoutMs => {
      if (!watching) throw new Error('No gesture is being watched')
      return within(watching, timeoutMs, 'The gesture\'s result was not painted')
    },
  }
}

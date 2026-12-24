/** Says which queries a write re-ran, which dependency woke each, what the
 *  reruns read, and whether the answer changed. The counters in
 *  `repo.metrics()` give totals only. */

import {AsyncLocalStorage} from 'node:async_hooks'
import {isEqual} from 'lodash-es'
import type {PowerSyncDb} from '@/data/internals/commitPipeline.js'
import {LoaderHandle, type ChangeNotification, type Loader} from '@/data/internals/handleStore.js'
import type {Repo} from '@/data/repo.js'
import type {Probe} from '../../core/measure.js'

type Counts = Record<string, number>

const queryName = (key: string): string => key.replace(/^query:/, '').replace(/@.*$/s, '')

/** One narrower change per kind of dependency, so `matches` itself says which
 *  kind of dependency a handle was woken through. */
const byKind = (change: ChangeNotification): [string, ChangeNotification][] => [
  ['row', {rowIds: change.rowIds}],
  ['parent-edge', {parentIds: change.parentIds}],
  ['workspace', {workspaceIds: change.workspaceIds}],
  ['table', {tables: change.tables}],
  ...[...change.plugin ?? []].map(([channel, keys]): [string, ChangeNotification] =>
    [channel, {plugin: new Map([[channel, keys]])}]),
]

export class RerunProbe implements Probe {
  private readonly loading = new AsyncLocalStorage<{statements: number; rows: number}>()
  private readonly handles = new Map<string, LoaderHandle<unknown>>()
  private readonly ours = new WeakSet<Loader<unknown>>()
  private readonly causes = new Map<string, string>()
  private counts: Counts = {}
  private inflight = 0

  /** Hand the result to the Repo. */
  wrap<Db extends PowerSyncDb>(db: Db): Db {
    const count = (method: (sql: string, params?: unknown[]) => Promise<unknown>) =>
      async (sql: string, params?: unknown[]) => {
        const load = this.loading.getStore()
        const result = await method(sql, params)
        if (load) {
          load.statements++
          load.rows += Array.isArray(result) ? result.length : result ? 1 : 0
        }
        return result
      }
    return new Proxy(db, {
      get: (inner, key) => {
        const value = Reflect.get(inner, key, inner) as unknown
        if (typeof value !== 'function') return value
        const bound = value.bind(inner) as never
        return key === 'getAll' || key === 'get' || key === 'getOptional' ? count(bound) : bound
      },
    })
  }

  /** Before the app mounts: a handle made earlier is not seen. */
  attach({handleStore: store}: Repo): void {
    const getOrCreate = store.getOrCreate.bind(store)
    store.getOrCreate = (key, factory) => {
      const handle = getOrCreate(key, factory)
      if (handle instanceof LoaderHandle) this.observe(handle as LoaderHandle<unknown>)
      return handle
    }
    const invalidate = store.invalidate.bind(store)
    store.invalidate = change => {
      for (const [key, handle] of this.handles) {
        if (store.peekHandle(key) !== handle) this.handles.delete(key)
        else if (handle.matches(change)) {
          this.causes.set(key, byKind(change).filter(([, part]) => handle.matches(part)).map(([kind]) => kind).join('+'))
        }
      }
      invalidate(change)
    }
  }

  private observe(handle: LoaderHandle<unknown>): void {
    // Private to the class, and the only place that knows a run from its result.
    const inside = handle as unknown as {loader: Loader<unknown>}
    this.handles.set(handle.key, handle)
    if (this.ours.has(inside.loader)) return
    const load = inside.loader
    inside.loader = async ctx => {
      const before = handle.peek()
      const work = {statements: 0, rows: 0}
      this.inflight++
      try {
        const value = await this.loading.run(work, () => load(ctx))
        this.record(handle.key, work, before === undefined ? 'mounted' : isEqual(before, value) ? 'unchanged' : 'changed')
        return value
      } finally {
        this.inflight--
      }
    }
    this.ours.add(inside.loader)
  }

  private record(key: string, work: {statements: number; rows: number}, outcome: 'mounted' | 'unchanged' | 'changed'): void {
    const name = queryName(key)
    const add = (metric: string, by = 1) => { this.counts[metric] = (this.counts[metric] ?? 0) + by }
    if (outcome === 'mounted') {
      add('mounted')
      return
    }
    add('reruns')
    add(`reruns.${outcome}`)
    add('reruns.statements', work.statements)
    add('reruns.rows', work.rows)
    add(`${outcome}[${name} < ${this.causes.get(key) ?? 'not invalidated'}]`)
  }

  busy(): boolean { return this.inflight > 0 }

  start(): void { this.counts = {} }

  stop(): Counts { return this.counts }
}

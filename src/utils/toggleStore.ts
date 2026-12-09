/**
 * Tiny module-level open/closed store for a globally-mounted UI surface
 * (command palette, find-replace, quick-find, left sidebar). The surface
 * is mounted once via `appMountsFacet` and reads `isOpen()` with
 * `useSyncExternalStore`; actions and header buttons flip it directly.
 *
 * This is the typed replacement for the old `window.CustomEvent` toggle
 * bus — same single-instance, global semantics, but no stringly event
 * names and no manual add/removeEventListener lifecycle. It's the same
 * mechanism the app's own `DialogHost` uses for the dialog queue, and
 * the one the extension authoring lint now blesses. Cross-plugin /
 * external callers reach a surface through its action id
 * (`runActionById`), never by importing the store.
 */
import { useSyncExternalStore } from 'react'
import { CallbackSet } from '@/utils/callbackSet'

export interface ToggleStore {
  /** Current open state. Pass as `useSyncExternalStore`'s getSnapshot. */
  isOpen(): boolean
  /** Subscribe to changes. Pass as `useSyncExternalStore`'s subscribe. */
  subscribe(callback: () => void): () => void
  /** Set open state explicitly (e.g. a dialog's `onOpenChange`). */
  set(open: boolean): void
  open(): void
  close(): void
  toggle(): void
}

export const createToggleStore = (label?: string): ToggleStore => {
  let open = false
  const subscribers = new CallbackSet(label)
  const set = (next: boolean): void => {
    if (next === open) return
    open = next
    subscribers.notify()
  }
  return {
    isOpen: () => open,
    subscribe: callback => subscribers.add(callback),
    set,
    open: () => set(true),
    close: () => set(false),
    toggle: () => set(!open),
  }
}

/**
 * The keyed sibling of `ToggleStore`: a set of keys, each on or off, such as
 * which blocks have an inline section expanded. Deliberately ephemeral, per-tab
 * module state and never block data: expanding is a transient view action, and
 * writing it to blocks would put every peek into history and sync traffic.
 */
export interface KeyedToggleSet {
  /** Reactive: is `key` on? */
  useHas(key: string): boolean
  /** Reactive: every key that is on. */
  useKeys(): ReadonlySet<string>
  has(key: string): boolean
  toggle(key: string): void
  add(key: string): void
  delete(key: string): void
}

export const createKeyedToggleSet = (label?: string): KeyedToggleSet => {
  // Replaced, never mutated, so a snapshot of it stays what it was.
  let keys: ReadonlySet<string> = new Set()
  const subscribers = new CallbackSet(label)
  const subscribe = (callback: () => void): (() => void) => subscribers.add(callback)
  const replace = (next: ReadonlySet<string>): void => {
    keys = next
    subscribers.notify()
  }
  const without = (key: string): Set<string> => {
    const next = new Set(keys)
    next.delete(key)
    return next
  }
  return {
    useHas: key => useSyncExternalStore(subscribe, () => keys.has(key)),
    useKeys: () => useSyncExternalStore(subscribe, () => keys),
    has: key => keys.has(key),
    toggle: key => replace(keys.has(key) ? without(key) : new Set(keys).add(key)),
    add: key => replace(new Set(keys).add(key)),
    delete: key => replace(without(key)),
  }
}

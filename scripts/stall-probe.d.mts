// Hand-written declarations for stall-probe.mjs (runtime must stay plain
// node-runnable JS, like check.mjs, which imports it).
export interface Stalls {
  lateMs: number
  lateTotalMs: number
  syncMs: number
  syncFailed: boolean
}
export declare const startProbe: (options: {
  tickMs?: number
  syncEveryMs?: number
  sync: () => Promise<void>
}) => { syncing: () => boolean; stop: () => Stalls }
export declare const watchForStalls: (options?: { dir?: string }) => { stop: () => Promise<Stalls | null> }

// Whether the MACHINE stalled while the gate's tests ran, measured from outside
// them: how late a timer fires, and how long a small write takes to reach the
// disk the test databases live on (os.tmpdir()).
//
// The probe runs on a thread of its own. On the gate's main thread, the gate's
// own work, such as relaying a large output to a pipe (synchronous on Linux),
// would read as a stall. A frozen process or VM still stops this thread.

import { closeSync, fsync, mkdtempSync, openSync, rmdirSync, unlinkSync, write } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'

const TICK_MS = 250
const SYNC_EVERY_MS = 1_000
// Ordinary contention delays a tick by milliseconds; a tick this late is a stall.
const LATE_COUNTS_FROM_MS = 100
// A stopped probe answers within this, or the gate goes on without its note.
const STOP_ANSWER_MS = 2_000
const BLOCK = Buffer.alloc(4096)

const syncFd = fd => new Promise((resolve, reject) => {
  write(fd, BLOCK, 0, BLOCK.length, 0, error => {
    if (error) reject(error)
    else fsync(fd, error => (error ? reject(error) : resolve()))
  })
})

// The measuring half, on whatever thread calls it. One sync at a time, so a
// stuck disk is one long sample rather than a pile of them.
export const startProbe = ({tickMs = TICK_MS, syncEveryMs = SYNC_EVERY_MS, sync}) => {
  let lateMs = 0
  let lateTotalMs = 0
  let syncMs = 0
  let syncFailed = false
  let syncStartedAt = null
  let lastSyncAt = -Infinity
  let due = performance.now() + tickMs
  const noteLate = late => {
    lateMs = Math.max(lateMs, late)
    if (late >= LATE_COUNTS_FROM_MS) lateTotalMs += late
  }
  const timer = setInterval(() => {
    const now = performance.now()
    noteLate(now - due)
    due = now + tickMs
    if (syncStartedAt !== null || now - lastSyncAt < syncEveryMs) return
    const startedAt = syncStartedAt = lastSyncAt = now
    sync().then(
      () => { syncMs = Math.max(syncMs, performance.now() - startedAt) },
      () => { syncFailed = true },
    ).finally(() => { syncStartedAt = null })
  }, tickMs)
  timer.unref()
  return {
    syncing: () => syncStartedAt !== null,
    // Counts the tick and the sync still outstanding, so a stall that runs up
    // to the end of the watch is not lost.
    stop: () => {
      clearInterval(timer)
      const now = performance.now()
      noteLate(now - due)
      if (syncStartedAt !== null) syncMs = Math.max(syncMs, now - syncStartedAt)
      return {lateMs, lateTotalMs, syncMs, syncFailed}
    },
  }
}

// The gate's half: starts the probe on its own thread. `stop()` resolves to
// what it measured, or to null when the probe died or did not answer, which
// costs the verdict its stall note and never the gate.
export const watchForStalls = ({dir = tmpdir()} = {}) => {
  const worker = new Worker(new URL(import.meta.url), {workerData: {stallProbeDir: dir}})
  worker.unref()
  // A probe that cannot start just has nothing to say at stop.
  worker.on('error', () => {})
  const exited = new Promise(resolve => worker.once('exit', () => resolve(null)))
  return {
    stop: async () => {
      const answer = new Promise(resolve => worker.once('message', resolve))
      worker.postMessage('stop')
      let timeout
      const late = new Promise(resolve => { timeout = setTimeout(resolve, STOP_ANSWER_MS, null) })
      const stalls = await Promise.race([answer, exited, late])
      clearTimeout(timeout)
      // Not awaited: a thread inside a wedged syscall ends only with it, and an
      // unref'd worker does not hold the gate's exit.
      void worker.terminate()
      return stalls
    },
  }
}

const runProbeThread = dir => {
  const scratch = mkdtempSync(join(dir, 'km-check-stall-'))
  const file = join(scratch, 'probe')
  // Opened once: an open per sync could land after the cleanup below and
  // leave the directory behind.
  const fd = openSync(file, 'w')
  const probe = startProbe({sync: () => syncFd(fd)})
  parentPort.once('message', () => {
    const stalls = probe.stop()
    try {
      unlinkSync(file)
      rmdirSync(scratch)
    } catch {
      // A leftover 4 KiB file in the temp dir is no reason to lose the answer.
    }
    // Left open while a sync is in flight: a closed number can be reused by
    // the next open in this process, and the pending write would land there.
    if (!probe.syncing()) closeSync(fd)
    parentPort.postMessage(stalls)
  })
}

if (!isMainThread && workerData?.stallProbeDir) runProbeThread(workerData.stallProbeDir)

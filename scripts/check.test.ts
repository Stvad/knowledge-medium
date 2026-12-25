import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { acquireSlot, loadVerdict, placeOrder, unaccounted, type SlotHolder } from './check.mjs'
import { startProbe, watchForStalls, type Stalls } from './stall-probe.mjs'

// Far past what a pipe holds before the reader takes it: at 200 lines a gate
// that exits on its own output still delivers all of them, and the test loses
// its teeth without saying so.
const RELAYED_LINES = 4000

const temps: string[] = []
const tempDir = (prefix: string) => {
  temps.push(mkdtempSync(join(tmpdir(), prefix)))
  return temps.at(-1)!
}
afterAll(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })))

const holder = (pid = process.pid, worktree = 'this-wt', branch = 'this-branch'): SlotHolder =>
  ({ pid, worktree, branch, startedAt: Date.now() })
const quiet = () => {}
const writeTicket = (dir: string, number: number, record: SlotHolder) =>
  writeFileSync(join(dir, `${number}-${randomUUID()}.ticket`), JSON.stringify(record))
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid

// A PATH-fronted `pnpm`, so the real gate runs its real control flow over
// tasks whose behaviour each test picks through SHIM_MODE. Every task not
// named below exits 0. `process.exitCode` in the shim so the shim is not
// itself the thing that truncates.
const bin = tempDir('check-gate-')
writeFileSync(
  join(bin, 'pnpm'),
  `#!/usr/bin/env node
const { appendFileSync, existsSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
// A signal test's side channel to this shim (see shimFiles in the test).
const shimFile = name => join(process.env.SHIM_DIR, name)
const ready = () => process.env.SHIM_DIR && writeFileSync(shimFile('ready'), '')
const [, script, ...files] = process.argv.slice(2)
const mode = process.env.SHIM_MODE
// The line vitest prints last, once a run finishes.
const summary = (failed, total) =>
  process.stdout.write(\` Test Files  \${failed} failed\${total > failed ? \` | \${total - failed} passed\` : ''} (\${total})\\n\`)
if (script === 'test' && mode?.startsWith('flood')) {
  const out = mode === 'flood-stderr' ? process.stderr : process.stdout
  for (let i = 0; i < ${RELAYED_LINES}; i++) out.write(\`line \${i} \${'x'.repeat(60)}\\n\`)
  process.exitCode = 1
}
if (script === 'test' && mode === 'slow') {
  appendFileSync(process.env.SHIM_LOG, 'start\\n')
  setTimeout(() => appendFileSync(process.env.SHIM_LOG, 'end\\n'), 1500)
}
if (script === 'test' && mode === 'mixed') {
  // The whole suite fails a load-only file and a real one; re-run one file at
  // a time, only the real one still fails.
  const alone = files.includes('--no-file-parallelism')
  const failing = alone ? ['scripts/real.test.ts'] : ['scripts/slow.test.ts', 'scripts/real.test.ts']
  for (const file of failing) process.stdout.write(\` FAIL  \${file} > a test\\nError: boom\\n\`)
  summary(failing.length, 2)
  process.exitCode = 1
}
if (script === 'test' && mode === 'many') {
  for (let i = 0; i < 26; i++) process.stdout.write(\` FAIL  scripts/f\${i}.test.ts > a test\\n\`)
  summary(26, 26)
  process.exitCode = 1
}
if (script === 'test' && mode === 'stalled' && !files.length) {
  // The full run holds until the test has frozen and thawed the gate, then
  // fails one file. Its re-run, which names files, passes.
  ready()
  const wait = setInterval(() => {
    if (!existsSync(shimFile('release'))) return
    clearInterval(wait)
    process.stdout.write(' FAIL  scripts/slow.test.ts > a test\\n')
    summary(1, 1)
    process.exitCode = 1
  }, 10)
}
if (mode === 'interrupt-install' && process.argv[2] === 'install') {
  // Outlives the gate's SIGTERM and exits 0, as pnpm does when its script does.
  const keepAlive = setTimeout(() => {}, 10_000)
  process.on('SIGTERM', () => clearTimeout(keepAlive))
  ready()
}
if (mode === 'interrupt') {
  // The suite fails at once; the re-run would take a while.
  if (script === 'test' && !files.length) {
    process.stdout.write(' FAIL  scripts/slow.test.ts > a test\\n')
    summary(1, 1)
    process.exitCode = 1
  } else if (script === 'lint' || script === 'test') {
    setTimeout(() => {}, 10_000)
  }
}
if (mode === 'held-lint') {
  // Lint holds after each SIGTERM until the test releases it, so the gate is
  // still running for every step the test takes. With SHIM_TEST_FAILS the suite
  // fails, but only once lint can take that SIGTERM its own way.
  if (script === 'lint') {
    process.on('SIGTERM', () => appendFileSync(shimFile('sigterms'), 'x'))
    const hold = setInterval(() => existsSync(shimFile('release')) && clearInterval(hold), 10)
    ready()
  } else if (script === 'test' && !files.length && process.env.SHIM_TEST_FAILS) {
    const wait = setInterval(() => {
      if (!existsSync(shimFile('ready'))) return
      clearInterval(wait)
      process.stdout.write(' FAIL  scripts/slow.test.ts > a test\\n')
      summary(1, 1)
      process.exitCode = 1
    }, 10)
  } else if (script === 'test') {
    setTimeout(() => {}, 10_000)
  }
}
`,
)
chmodSync(join(bin, 'pnpm'), 0o755)

// Deliberately slow: a writer's queued pipe writes only outlive it when the
// reader is behind, which in CI is just a loaded box. Draining eagerly hides
// the truncation and reordering these assert against.
const slowly = (d: string) => {
  const until = Date.now() + 30
  while (Date.now() < until) { /* burn the slice */ }
  return d
}

type Gate = ReturnType<typeof spawn>

const runGate = (
  env: Record<string, string>,
  {
    onStdout = (d: string) => d,
    mergeStderr = false,
    onSpawn = (() => {}) as (gate: Gate) => void,
  } = {},
) =>
  new Promise<{ status: number | null; out: string }>((resolve) => {
    const gate = [process.execPath, 'scripts/check.mjs']
    const [command, args] = mergeStderr
      ? ['/bin/sh', ['-c', `"${gate[0]}" ${gate[1]} 2>&1`]]
      : [gate[0], gate.slice(1)]
    const child = spawn(command, args, {
      // A slot directory of the test's own: the default is the repo's shared
      // one, where the gate running this very file holds a slot.
      env: {
        ...process.env,
        KM_CHECK_SLOT_DIR: tempDir('check-slots-'),
        ...env,
        PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    onSpawn(child)
    let out = ''
    child.stdout.on('data', (d) => {
      out += onStdout(String(d))
    })
    // Drained, not read: an unread pipe fills and would block the gate.
    child.stderr.resume()
    child.on('close', (status) => resolve({ status, out }))
  })

const lastLine = (out: string) => out.trimEnd().split('\n').at(-1)

// Skipped on Windows rather than supported there: the gate looks for
// `pnpm.cmd`, which needs a batch wrapper this repo has no CI or developer to
// run. Skipping is also the safe direction — a shim that fails to front the
// gate lets the real `pnpm run test` re-enter this file and spawn gates
// without bound.
describe.skipIf(process.platform === 'win32')('the check gate', () => {
  it('reports a failing task with a non-zero status and its whole output', async () => {
    const { status, out } = await runGate({ SHIM_MODE: 'flood' }, { onStdout: slowly })
    expect(status).not.toBe(0)
    expect(out).toContain('no verdict: the test run did not finish')
    expect(out.split('\n').filter((l) => l.startsWith('line ')).length).toBe(RELAYED_LINES)
    expect(lastLine(out)).toBe('check: FAIL (test)')
  }, 30_000)

  it('ends with its verdict line even when stderr shares the pipe', async () => {
    const { out } = await runGate({ SHIM_MODE: 'flood-stderr' }, { onStdout: slowly, mergeStderr: true })
    // Bytes, not lines: in one shared pipe the two streams' partial writes
    // interleave mid-line under backpressure.
    expect(out.length).toBeGreaterThan(RELAYED_LINES * 60)
    expect(lastLine(out)).toBe('check: FAIL (test)')
  }, 30_000)

  it('runs one gate at a time through a single slot, and the waiter says so', async () => {
    const log = join(tempDir('check-log-'), 'tests')
    const env = { SHIM_MODE: 'slow', SHIM_LOG: log, KM_CHECK_SLOTS: '1', KM_CHECK_SLOT_DIR: tempDir('check-slots-') }
    const gates = await Promise.all([runGate(env), runGate(env)])

    expect(gates.map((g) => [g.status, lastLine(g.out)])).toEqual([[0, 'check: PASS'], [0, 'check: PASS']])
    expect(gates.filter((g) => g.out.includes('waiting behind')).length).toBe(1)
    // Handed over by release, not by the waiter reclaiming a dead holder's slot.
    expect(gates.some((g) => g.out.includes('no longer running'))).toBe(false)
    // Interleaved (start, start, end, end) when both ran their tests at once.
    expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual(['start', 'end', 'start', 'end'])
  }, 30_000)

  it('re-runs the failing test files alone and says which fail without load', async () => {
    const { status, out } = await runGate({ SHIM_MODE: 'mixed' })
    expect(status).not.toBe(0)
    expect(out).toContain('pnpm run test --isolate --no-file-parallelism scripts/slow.test.ts scripts/real.test.ts')
    expect(out).toContain('fails alone too: scripts/real.test.ts; passed alone: scripts/slow.test.ts')
    expect(out).toMatch(/verdict: .*\(re-run at load average [\d.]+ on \d+ cores\)/)
    expect(lastLine(out)).toBe('check: FAIL (test)')
  }, 30_000)

  it('does not re-run more failing files than a suite run would cost', async () => {
    const { out } = await runGate({ SHIM_MODE: 'many' })
    expect(out).toContain('no verdict: 26 test files failed, too many to re-run alone')
    expect(out).not.toContain('failing files, alone')
  }, 30_000)

  it.each(['-1', '0.5', '1.5', '1oops'])('takes the nonsense slot count %s as the default', async (slots) => {
    const dir = tempDir('check-slots-')
    writeTicket(dir, 1, holder())
    const { status, out } = await runGate({ KM_CHECK_SLOTS: slots, KM_CHECK_SLOT_DIR: dir })
    expect(out).not.toContain('waiting behind')
    expect([status, lastLine(out)]).toEqual([0, 'check: PASS'])
  }, 30_000)

  it('runs without a slot when it cannot set the cap up', async () => {
    const { status, out } = await runGate({ KM_CHECK_SLOT_DIR: '/dev/null/slots' })
    expect(out).toContain('running without a gate slot')
    expect([status, lastLine(out)]).toEqual([0, 'check: PASS'])
  }, 30_000)

  // One SIGINT once `stream` shows `marker`.
  const interruptOn = (stream: 'stdout' | 'stderr', marker: string) => (gate: Gate) => {
    let seen = ''
    const watch = (d: Buffer) => {
      seen += d
      if (!seen.includes(marker)) return
      gate[stream]!.off('data', watch)
      gate.kill('SIGINT')
    }
    gate[stream]!.on('data', watch)
  }

  // A signal test's side channel to the shim, in files: `ready` once a task has
  // installed its SIGTERM handler, a byte in `sigterms` for each SIGTERM a held
  // lint took, and `release` to let it exit. Every step waits on one of these,
  // never on time.
  const shimFiles = () => {
    const dir = tempDir('check-shim-')
    const file = (name: string) => join(dir, name)
    return {
      env: { SHIM_DIR: dir },
      ready: () => existsSync(file('ready')),
      sigterms: () => (existsSync(file('sigterms')) ? readFileSync(file('sigterms'), 'utf8').length : 0),
      release: () => writeFileSync(file('release'), ''),
    }
  }
  // Resolves true once `condition` holds, or false once the gate has exited.
  const until = (gate: Gate, condition: () => boolean) =>
    new Promise<boolean>((resolve) => {
      const poll = setInterval(() => {
        const exited = gate.exitCode !== null || gate.signalCode !== null
        if (!exited && !condition()) return
        clearInterval(poll)
        resolve(!exited)
      }, 10)
    })

  it('takes a second copy of the interrupt as the same one, and still releases and reports', async () => {
    const dir = tempDir('check-slots-')
    const shim = shimFiles()
    const drive = async (gate: Gate) => {
      if (!(await until(gate, shim.ready))) return
      gate.kill('SIGINT')
      // The gate took the first copy and is stopping lint, which holds it.
      if (!(await until(gate, () => shim.sigterms() >= 1))) return
      gate.kill('SIGINT')
      if (!(await until(gate, () => shim.sigterms() >= 2))) return
      shim.release()
    }
    const { status, out } = await runGate(
      { SHIM_MODE: 'held-lint', KM_CHECK_SLOT_DIR: dir, ...shim.env },
      { onSpawn: (gate) => void drive(gate) },
    )
    expect([status, lastLine(out)]).toEqual([130, 'check: FAIL (interrupted)'])
    expect(readdirSync(dir)).toEqual([])
  }, 30_000)

  it('stops at an interrupt even when the task it lands in exits 0', async () => {
    const shim = shimFiles()
    const drive = async (gate: Gate) => {
      if (await until(gate, shim.ready)) gate.kill('SIGINT')
    }
    const { status, out } = await runGate(
      { SHIM_MODE: 'interrupt-install', ...shim.env },
      { onSpawn: (gate) => void drive(gate) },
    )
    expect(out).not.toContain('starting compile')
    expect([status, lastLine(out)]).toEqual([130, 'check: FAIL (interrupted)'])
  }, 30_000)

  it('starts no re-run once interrupted', async () => {
    const shim = shimFiles()
    const drive = async (gate: Gate) => {
      // The suite failed and the gate is stopping lint, which holds it.
      if (!(await until(gate, () => shim.sigterms() >= 1))) return
      gate.kill('SIGINT')
      if (!(await until(gate, () => shim.sigterms() >= 2))) return
      shim.release()
    }
    const { status, out } = await runGate(
      { SHIM_MODE: 'held-lint', SHIM_TEST_FAILS: '1', ...shim.env },
      { onSpawn: (gate) => void drive(gate) },
    )
    expect(out).not.toContain('failing files, alone')
    expect([status, lastLine(out)]).toEqual([130, 'check: FAIL (interrupted)'])
  }, 30_000)

  it('stops waiting for a slot once interrupted', async () => {
    const dir = tempDir('check-slots-')
    writeTicket(dir, 1, holder())
    const { status, out } = await runGate(
      { KM_CHECK_SLOTS: '1', KM_CHECK_SLOT_DIR: dir },
      { onSpawn: interruptOn('stdout', 'waiting behind') },
    )
    expect(out).not.toContain('in parallel')
    expect([status, lastLine(out)]).toEqual([130, 'check: FAIL (interrupted)'])
  }, 30_000)

  it('says the machine stalled when its own clock stopped during the full run', async () => {
    const shim = shimFiles()
    // The probe keeps its file in os.tmpdir() and writes 4 KiB to it on its
    // first tick. A freeze in the probe's first instant can go unseen, so wait
    // until the timer has demonstrably run.
    const tmp = tempDir('check-tmp-')
    const probing = () => readdirSync(tmp).some((name) => {
      const probe = join(tmp, name, 'probe')
      return existsSync(probe) && statSync(probe).size === 4096
    })
    const drive = async (gate: Gate) => {
      if (!(await until(gate, () => shim.ready() && probing()))) return
      // Frozen like a descheduled runner: every timer in the gate comes due late.
      gate.kill('SIGSTOP')
      await sleep(1_500)
      gate.kill('SIGCONT')
      shim.release()
    }
    const { status, out } = await runGate({ SHIM_MODE: 'stalled', TMPDIR: tmp, ...shim.env }, { onSpawn: (gate) => void drive(gate) })
    expect(out).toMatch(/verdict: failed only in the full run, during which this machine stalled \(its clock stopped for up to \d+\.\d+s[^)]*\), passed alone: scripts\/slow\.test\.ts/)
    expect([status, lastLine(out)]).toEqual([1, 'check: FAIL (test)'])
  }, 30_000)

  it('says it saw no stall when the full run fails and every file passes alone', async () => {
    const shim = shimFiles()
    const drive = async (gate: Gate) => {
      if (await until(gate, shim.ready)) shim.release()
    }
    const { out } = await runGate({ SHIM_MODE: 'stalled', ...shim.env }, { onSpawn: (gate) => void drive(gate) })
    expect(out).toContain("verdict: failed only in the full run (load, or state another file left in a shared worker; neither the gate's clock nor a temp-disk sync stalled for 1.00s or more), passed alone: scripts/slow.test.ts")
  }, 30_000)

  it('gives no verdict for an interrupted re-run', async () => {
    const { status, out } = await runGate({ SHIM_MODE: 'interrupt' }, { onSpawn: interruptOn('stdout', 'failing files, alone') })
    expect(out).not.toContain('verdict')
    expect([status, lastLine(out)]).toEqual([130, 'check: FAIL (interrupted)'])
  }, 30_000)
})

describe('acquireSlot', () => {
  let dir: string
  beforeEach(() => {
    dir = tempDir('check-slots-')
  })
  const tickets = () => readdirSync(dir).filter((name) => name.endsWith('.ticket')).sort()
  const ticketPids = () => tickets().map((name) => JSON.parse(readFileSync(join(dir, name), 'utf8')).pid)

  it('takes a ticket, and release gives it up', async () => {
    const slot = await acquireSlot({ dir, slots: 1, holder: holder(), log: quiet })
    expect(readdirSync(dir)).toEqual([expect.stringMatching(/^1-[\w-]+\.ticket$/)])
    slot!.release()
    expect(readdirSync(dir)).toEqual([])
  })

  it('waits while the slots are taken, naming the gates ahead, and proceeds when one leaves', async () => {
    const first = await acquireSlot({ dir, slots: 1, holder: holder(process.pid, 'other-wt', 'claude/other'), log: quiet })
    const lines: string[] = []
    let settled = false
    const second = acquireSlot({ dir, slots: 1, holder: holder(), pollMs: 10, log: (l) => lines.push(l) })
      .finally(() => { settled = true })

    await vi.waitFor(() => expect(lines.join('\n')).toContain('other-wt (claude/other'))
    expect(settled).toBe(false)
    first!.release()
    expect(await second).not.toBeNull()
  })

  it('admits as many gates as there are slots, and runs the next anyway once its wait is up', async () => {
    expect(await acquireSlot({ dir, slots: 2, holder: holder(), log: quiet })).not.toBeNull()
    expect(await acquireSlot({ dir, slots: 2, holder: holder(), log: quiet })).not.toBeNull()
    const lines: string[] = []
    expect(await acquireSlot({ dir, slots: 2, holder: holder(), maxWaitMs: 50, pollMs: 10, log: (l) => lines.push(l) }))
      .toBeNull()
    expect(lines.at(-1)).toMatch(/running anyway/)
    expect(tickets()).toHaveLength(2)
  })

  it('takes a number above every ticket in view', async () => {
    writeTicket(dir, 7, holder())
    await acquireSlot({ dir, slots: 2, holder: holder(), log: quiet })
    expect(tickets()).toEqual([expect.stringMatching(/^7-/), expect.stringMatching(/^8-/)])
  })

  it('serves waiting gates in the order they arrived', async () => {
    const first = await acquireSlot({ dir, slots: 1, holder: holder(), log: quiet })
    const admitted: string[] = []
    const lateLines: string[] = []
    const early = acquireSlot({ dir, slots: 1, holder: holder(), pollMs: 10, log: quiet })
      .then((slot) => { admitted.push('early'); return slot })
    const late = acquireSlot({ dir, slots: 1, holder: holder(), pollMs: 10, log: (l) => lateLines.push(l) })
      .then((slot) => { admitted.push('late'); return slot })

    first!.release()
    // `late` has looked again since `first` left, and stayed behind `early`.
    await vi.waitFor(() => expect(lateLines).toContainEqual(expect.stringContaining('waiting behind 1 gate(s)')))
    expect(admitted).toEqual(['early'])
    ;(await early)!.release()
    expect(await late).not.toBeNull()
  })

  it('drops the ticket of a gate that is no longer running', async () => {
    writeTicket(dir, 1, holder(deadPid()))
    expect(await acquireSlot({ dir, slots: 1, holder: holder(), maxWaitMs: 0, log: quiet })).not.toBeNull()
    expect(ticketPids()).toEqual([process.pid])
  })

  it('counts a gate it may not signal as still running', async () => {
    // pid 1 is root's: signalling it from here fails with EPERM, not ESRCH.
    writeTicket(dir, 1, holder(1))
    expect(await acquireSlot({ dir, slots: 1, holder: holder(), maxWaitMs: 0, log: quiet })).toBeNull()
    expect(ticketPids()).toEqual([1])
  })

  it('skips a ticket whose record is unreadable', async () => {
    writeFileSync(join(dir, `1-${randomUUID()}.ticket`), 'not json')
    expect(await acquireSlot({ dir, slots: 1, holder: holder(), maxWaitMs: 0, log: quiet })).not.toBeNull()
  })

  it('holds its count while another gate is still taking a number', async () => {
    writeFileSync(join(dir, `${process.pid}-${randomUUID()}.choosing`), '')
    expect(await acquireSlot({ dir, slots: 1, holder: holder(), maxWaitMs: 50, pollMs: 10, log: quiet })).toBeNull()
  })

  it('looks again soon once a gate has finished taking its number', async () => {
    const marker = join(dir, `${process.pid}-${randomUUID()}.choosing`)
    writeFileSync(marker, '')
    setTimeout(() => rmSync(marker), 50)
    // A full poll here would outlast the test.
    expect(await acquireSlot({ dir, slots: 1, holder: holder(), pollMs: 60_000, log: quiet })).not.toBeNull()
  })

  it('ignores the number-taking marker of a gate that is no longer running', async () => {
    writeFileSync(join(dir, `${deadPid()}-${randomUUID()}.choosing`), '')
    expect(await acquireSlot({ dir, slots: 1, holder: holder(), maxWaitMs: 0, log: quiet })).not.toBeNull()
    expect(readdirSync(dir).filter((name) => name.endsWith('.choosing'))).toEqual([])
  })

  it('leaves no marker behind when taking a number throws', async () => {
    // A directory where a ticket should be: the dead-ticket cleanup throws on it.
    mkdirSync(join(dir, `1-${randomUUID()}.ticket`))
    await expect(acquireSlot({ dir, slots: 1, holder: holder(), log: quiet })).rejects.toThrow()
    expect(readdirSync(dir).filter((name) => name.endsWith('.choosing'))).toEqual([])
  })

  it('stops waiting when the gate is interrupted, and gives up its ticket', async () => {
    await acquireSlot({ dir, slots: 1, holder: holder(), log: quiet })
    const abort = new AbortController()
    const waiting = acquireSlot({ dir, slots: 1, holder: holder(), pollMs: 60_000, signal: abort.signal, log: quiet })
    abort.abort()
    expect(await waiting).toBeNull()
    expect(tickets()).toHaveLength(1)
  })
})

describe('placeOrder', () => {
  it('orders by number, then by id between gates that drew the same number', () => {
    const places = [{ number: 2, id: 'a' }, { number: 1, id: 'b' }, { number: 1, id: 'a' }]
    expect(places.sort(placeOrder)).toEqual([{ number: 1, id: 'a' }, { number: 1, id: 'b' }, { number: 2, id: 'a' }])
  })
})

// Vitest's summary as both its default and agent reporters print it, with a
// test that failed and a file that failed to load.
const summary = `
 ❯ scripts/zz-probe2.test.ts (0 test)
 ❯ scripts/zz-probe.test.ts (3 tests | 2 failed) 108ms
   × times out 105ms
   × asserts 3ms

⎯⎯⎯⎯⎯⎯ Failed Suites 1 ⎯⎯⎯⎯⎯⎯⎯

 FAIL  scripts/zz-probe2.test.ts [ scripts/zz-probe2.test.ts ]
Error: Cannot find module './does-not-exist.mjs' imported from scripts/zz-probe2.test.ts

⎯⎯⎯⎯⎯⎯⎯ Failed Tests 2 ⎯⎯⎯⎯⎯⎯⎯

 FAIL  scripts/zz-probe.test.ts > times out
Error: Test timed out in 100ms.

 FAIL  scripts/zz-probe.test.ts > asserts
AssertionError: expected 1 to be 2 // Object.is equality

 Test Files  2 failed (2)
      Tests  2 failed | 1 passed (3)
`

describe('unaccounted', () => {
  const named = ['scripts/zz-probe2.test.ts', 'scripts/zz-probe.test.ts']

  it('accounts for a finished run that names every file it failed', () => {
    expect(unaccounted(summary, named)).toBeNull()
  })

  it('reads a summary in colour, as vitest prints it on CI', () => {
    const coloured = [
      '\x1b[41m\x1b[1m FAIL \x1b[22m\x1b[49m scripts/check.test.ts\x1b[2m > \x1b[22ma test',
      '\x1b[2m Test Files \x1b[22m \x1b[1m\x1b[31m1 failed\x1b[39m\x1b[22m\x1b[2m | \x1b[22m\x1b[1m\x1b[32m832 passed\x1b[39m\x1b[22m\x1b[90m (833)\x1b[39m',
    ].join('\n')
    expect(unaccounted(coloured, ['scripts/check.test.ts'])).toBeNull()
  })

  it('refuses a run that never printed its summary', () => {
    expect(unaccounted(summary.slice(0, summary.indexOf(' Test Files')), named)).toBe('the test run did not finish')
  })

  it('refuses a run with unhandled errors, which belong to no file', () => {
    expect(unaccounted(`${summary}      Errors  1 error\n`, named)).toMatch(/unhandled errors/)
  })

  it('refuses a run that counted more failing files than it named', () => {
    expect(unaccounted(summary, named.slice(1))).toBe('vitest counted 2 failing files but named 1')
  })
})

describe('loadVerdict', () => {
  const failed = ['a.test.ts', 'b.test.ts']

  it('blames the full run, not any one cause, when every file passes alone', () => {
    expect(loadVerdict(failed, { code: 0, output: '' }))
      .toBe('failed only in the full run (load, or state another file left in a shared worker), passed alone: a.test.ts, b.test.ts')
  })

  it.each([
    ['tree row', ' ❯ |shared| b.test.ts (2 tests | 1 failed) 3ms'],
    ['FAIL row', ' FAIL  |shared| b.test.ts > it'],
    // In colour (CI) vitest drops the pipes and prints the label as a badge.
    ['coloured tree row', ' \x1b[31m❯\x1b[39m \x1b[30m\x1b[42m shared \x1b[49m\x1b[39m b.test.ts \x1b[2m(2 tests | \x1b[22m\x1b[31m1 failed\x1b[39m\x1b[2m)\x1b[22m 3ms'],
    ['coloured FAIL row', '\x1b[41m\x1b[1m FAIL \x1b[22m\x1b[49m \x1b[30m\x1b[42m shared \x1b[49m\x1b[39m b.test.ts\x1b[2m > \x1b[22mit'],
  ])('reads a failing file behind the project label on a %s', (_row, line) => {
    const output = [line, ' Test Files  1 failed | 1 passed (2)'].join('\n')
    expect(loadVerdict(failed, { code: 1, output })).toBe('fails alone too: b.test.ts; passed alone: a.test.ts')
  })

  const quiet: Stalls = { lateMs: 4, lateTotalMs: 0, syncMs: 30, syncFailed: false }
  const verdict = (stalls: Partial<Stalls>) => loadVerdict(failed, { code: 0, output: '' }, { ...quiet, ...stalls })

  it('names a stalled clock and a stalled disk', () => {
    expect(verdict({ lateMs: 1_200, lateTotalMs: 1_500, syncMs: 4_400 }))
      .toBe('failed only in the full run, during which this machine stalled (its clock stopped for up to 1.20s, 1.50s in all; a temp-disk sync took 4.40s), passed alone: a.test.ts, b.test.ts')
  })

  it('counts many short stalls that add up past a second', () => {
    expect(verdict({ lateMs: 600, lateTotalMs: 6_000 }))
      .toBe('failed only in the full run, during which this machine stalled (its clock stopped for up to 0.60s, 6.00s in all), passed alone: a.test.ts, b.test.ts')
  })

  it('names a slow sync even when the clock stalled at another time', () => {
    expect(verdict({ lateMs: 600, lateTotalMs: 600, syncMs: 1_400 }))
      .toBe('failed only in the full run, during which this machine stalled (a temp-disk sync took 1.40s), passed alone: a.test.ts, b.test.ts')
  })

  it('says what it checked when neither probe stalled', () => {
    expect(verdict({ lateMs: 999, lateTotalMs: 999, syncMs: 999 }))
      .toBe("failed only in the full run (load, or state another file left in a shared worker; neither the gate's clock nor a temp-disk sync stalled for 1.00s or more), passed alone: a.test.ts, b.test.ts")
  })

  it('claims nothing about the disk when its probe failed', () => {
    expect(verdict({ syncFailed: true }))
      .toBe("failed only in the full run (load, or state another file left in a shared worker; the gate's clock did not stall for 1.00s or more, and its temp-disk probe failed), passed alone: a.test.ts, b.test.ts")
  })

  it('leaves a stall out of the verdict for a file that fails alone too', () => {
    expect(loadVerdict(failed, { code: 1, output: ' FAIL  b.test.ts > it\n Test Files  1 failed | 1 passed (2)\n' }, { ...quiet, lateMs: 3_400 }))
      .toBe('fails alone too: b.test.ts; passed alone: a.test.ts')
  })

  it('names the files that fail alone, and the rest separately', () => {
    expect(loadVerdict(failed, { code: 1, output: ' FAIL  b.test.ts > it\n Test Files  1 failed | 1 passed (2)\n' }))
      .toBe('fails alone too: b.test.ts; passed alone: a.test.ts')
  })

  it('reads the failing files out of a real vitest summary', () => {
    expect(loadVerdict(['scripts/zz-probe.test.ts', 'scripts/zz-probe2.test.ts', 'a.test.ts'], { code: 1, output: summary }))
      .toBe('fails alone too: scripts/zz-probe2.test.ts, scripts/zz-probe.test.ts; passed alone: a.test.ts')
  })

  it('reads .spec files, which the vitest config also runs', () => {
    expect(loadVerdict(['a.spec.ts', 'b.spec.tsx'], { code: 1, output: ' FAIL  b.spec.tsx > it\n Test Files  1 failed | 1 passed (2)\n' }))
      .toBe('fails alone too: b.spec.tsx; passed alone: a.spec.ts')
  })

  it('blames every file when the re-run does not account for its failures', () => {
    const unfinished = ' FAIL  b.test.ts > it\n'
    expect(loadVerdict(failed, { code: 1, output: unfinished })).toBe('fails alone too: a.test.ts, b.test.ts')
  })

  it('blames every file when the re-run fails without naming one', () => {
    expect(loadVerdict(failed, { code: 1, output: 'Unhandled Rejection\n' })).toBe('fails alone too: a.test.ts, b.test.ts')
  })
})

const holdThread = (ms: number) => {
  const end = performance.now() + ms
  while (performance.now() < end) { /* hold the event loop */ }
}

// Each case waits out real time: ~1.3s at most alone.
describe('startProbe', () => {
  const instant = () => Promise.resolve()

  it('measures how late its timer fires while the event loop is held', async () => {
    const probe = startProbe({ tickMs: 50, sync: instant })
    await sleep(120)
    holdThread(1_100)
    await sleep(120)
    const { lateMs, lateTotalMs } = probe.stop()
    expect(lateMs).toBeGreaterThanOrEqual(1_000)
    expect(lateTotalMs).toBeGreaterThanOrEqual(lateMs)
  }, 10_000)

  it('counts a tick that never came before the probe stopped', () => {
    const probe = startProbe({ tickMs: 50, sync: instant })
    holdThread(1_100)
    expect(probe.stop().lateMs).toBeGreaterThanOrEqual(1_000)
  }, 10_000)

  it('adds up only the ticks late enough to be a stall', async () => {
    const probe = startProbe({ tickMs: 20, sync: instant })
    await sleep(300)
    expect(probe.stop().lateTotalMs).toBe(0)
  }, 10_000)

  it('measures how long a sync takes, one at a time', async () => {
    let inFlight = 0
    let most = 0
    const probe = startProbe({
      tickMs: 20,
      syncEveryMs: 0,
      sync: async () => {
        most = Math.max(most, ++inFlight)
        await sleep(300)
        inFlight--
      },
    })
    await sleep(700)
    expect(probe.stop().syncMs).toBeGreaterThanOrEqual(290)
    expect(most).toBe(1)
  }, 10_000)

  it('waits its interval between syncs', async () => {
    let syncs = 0
    const probe = startProbe({ tickMs: 20, syncEveryMs: 1_000, sync: async () => { syncs++ } })
    await sleep(500)
    probe.stop()
    expect(syncs).toBe(1)
  }, 10_000)

  it('keeps a slow sync whole when the clock stalled at another time', async () => {
    let slow = false
    const probe = startProbe({
      tickMs: 20,
      syncEveryMs: 0,
      sync: async () => {
        if (!slow) return
        slow = false
        await sleep(1_100)
      },
    })
    await sleep(60)
    holdThread(600)
    // The hold is over, and every sync it overlapped is settled, before the slow one starts.
    await sleep(60)
    slow = true
    await sleep(1_400)
    const { lateMs, syncMs } = probe.stop()
    expect(lateMs).toBeGreaterThanOrEqual(500)
    expect(syncMs).toBeGreaterThanOrEqual(1_000)
  }, 10_000)

  it('does not count the time a sync only waited out a held thread', async () => {
    const probe = startProbe({ tickMs: 20, syncEveryMs: 0, sync: () => sleep(50) })
    await sleep(30)
    holdThread(1_100)
    await sleep(200)
    const { lateMs, syncMs } = probe.stop()
    expect(lateMs).toBeGreaterThanOrEqual(1_000)
    expect(syncMs).toBeLessThan(500)
  }, 10_000)

  it('does not count the time a sync waited out a held thread when its answer comes back first', async () => {
    let held = false
    const probe = startProbe({
      tickMs: 50,
      syncEveryMs: 0,
      sync: async () => {
        // Its timer expires before the next tick's, so after the hold the sync
        // answers before the overdue tick runs.
        const answer = sleep(5)
        if (!held) {
          held = true
          holdThread(1_100)
        }
        await answer
      },
    })
    await sleep(1_400)
    const { lateMs, syncMs } = probe.stop()
    expect(lateMs).toBeGreaterThanOrEqual(1_000)
    expect(syncMs).toBeLessThan(500)
  }, 10_000)

  it('counts a sync still running when the probe stops', async () => {
    const probe = startProbe({ tickMs: 20, syncEveryMs: 0, sync: () => new Promise(() => {}) })
    await sleep(400)
    expect(probe.syncing()).toBe(true)
    expect(probe.stop().syncMs).toBeGreaterThanOrEqual(300)
  }, 10_000)

  it('says when a sync failed', async () => {
    const probe = startProbe({ tickMs: 20, syncEveryMs: 0, sync: () => Promise.reject(new Error('ENOSPC')) })
    await sleep(100)
    expect(probe.stop().syncFailed).toBe(true)
  }, 10_000)
})

describe('watchForStalls', () => {
  it('syncs a real file on its own thread and leaves nothing behind', async () => {
    const dir = tempDir('check-stall-')
    const watch = watchForStalls({ dir })
    await sleep(1_300)
    const stalls = await watch.stop()
    expect(stalls).toMatchObject({ syncFailed: false })
    expect(stalls!.syncMs).toBeGreaterThan(0)
    expect(readdirSync(dir)).toEqual([])
  }, 10_000)

  it('does not count the gate holding its own thread as a stall', async () => {
    const watch = watchForStalls({ dir: tempDir('check-stall-') })
    await sleep(100)
    holdThread(1_200)
    const stalls = await watch.stop()
    expect(stalls!.lateMs).toBeLessThan(1_000)
  }, 10_000)

  it('answers null at once when the probe could not start', async () => {
    const watch = watchForStalls({ dir: '/dev/null/stalls' })
    const askedAt = performance.now()
    expect(await watch.stop()).toBeNull()
    // Well inside the 2s it waits on a live probe that does not answer.
    expect(performance.now() - askedAt).toBeLessThan(1_500)
  }, 10_000)
})

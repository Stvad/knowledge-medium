// @vitest-environment node
/**
 * Stateful model test for the lazy-mount registry (./lazyMountRegistry.ts).
 * See `src/test/fuzz.ts` for the smoke/deep tier mechanics and
 * `docs/fuzzing.md` for conventions.
 *
 * The consumer is `LazyViewportMount` (LazyViewportMount.tsx, the
 * `registerPendingLazyMount(cacheKey, () => setMounted(true), blockIds)`
 * effect): a placeholder row registers under its surface key and, when it
 * knows its block, under `lazyBlockCacheKey(blockId)` too; keyboard
 * navigation (`FocusedRowLazyMount`, and thread navigation's landing rows)
 * requests the canonical key and withdraws when focus moves on. What that consumer needs true, checked after
 * EVERY step of a random interleaving of register (surface key that may or
 * may not equal the canonical key), cleanup (once or twice, possibly from
 * inside its own mount callback, as a re-render would), request and withdraw
 * (once or twice):
 *
 *  1. A registration's callback has fired iff one of its keys was wanted at
 *     or after it registered: wanted at registration mounts straight away,
 *     a later request fans out to every row registered under that key, and
 *     a dual-key row is reachable through either key. The "only if" half is
 *     what makes the row lazy at all — a stale want would eagerly mount the
 *     block in every panel showing it.
 *  2. A callback never fires after its registration's cleanup ran.
 *  3. Wants are refcounted per request handle: once every
 *     request of a key is withdrawn — double withdraws included — a new
 *     registration under it defers; while one request is outstanding, it
 *     mounts. A leak in either direction is user-visible (`j` dead-ends at a
 *     deferred row, or a withdrawn focus keeps eagerly mounting rows).
 *
 * At most once per key IS asserted, not exactly once: a dual-key row fires
 * once per key requested before its re-render unregisters it, and the
 * consumer callback is the idempotent `setMounted(true)`.
 *
 * Oracle: an independent model — registrations as key sets with
 * `mounted`/`live` flags, and requests as handles with a `withdrawn` flag, so
 * a key's want count is the number of its unwithdrawn handles (double
 * withdraw is a no-op in the model by construction, not by mirroring the
 * implementation's flag). Callbacks record ticks of a shared clock that
 * cleanup also stamps, so (2) is an ordering check, not a count.
 *
 * Not generated: a callback that unregisters a DIFFERENT row. `CallbackSet`
 * snapshots on notify, so a sibling removed mid-notify still fires; React
 * never runs an effect cleanup synchronously inside `setMounted`, so the
 * consumer cannot reach that ordering.
 *
 * Keys are drawn from a three-block universe plus two surface keys per
 * block, so collisions (two rows on one key, surface key == canonical key,
 * a request on one key of a dual-key row) are the common case; a
 * non-vacuity tally asserts each interesting ordering was reached.
 */
import { afterEach, describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { fuzzParams, fuzzTestTimeout } from '@/test/fuzz'
import {
  __resetLazyMountRegistryForTesting,
  lazyBlockCacheKey,
  registerPendingLazyMount,
  requestLazyMount,
} from './lazyMountRegistry'

const BLOCK_IDS = ['a', 'b', 'c'] as const
const CANONICAL_KEYS = BLOCK_IDS.map(lazyBlockCacheKey)
const SURFACE_KEYS = BLOCK_IDS.flatMap(id => [`backlink:s1:${id}`, `backlink:s2:${id}`])
const ALL_KEYS = [...CANONICAL_KEYS, ...SURFACE_KEYS]

type Command =
  | {kind: 'register', cacheKey: string, blockId: string | undefined, cleanupOnFire: boolean}
  | {kind: 'cleanup', pick: number}
  | {kind: 'request', key: string}
  | {kind: 'withdraw', pick: number}

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  {weight: 4, arbitrary: fc.record({
    kind: fc.constant('register' as const),
    cacheKey: fc.constantFrom(...ALL_KEYS),
    blockId: fc.option(fc.constantFrom(...BLOCK_IDS), {nil: undefined}),
    cleanupOnFire: fc.boolean(),
  })},
  {weight: 2, arbitrary: fc.record({kind: fc.constant('cleanup' as const), pick: fc.nat()})},
  {weight: 3, arbitrary: fc.record({
    kind: fc.constant('request' as const),
    key: fc.constantFrom(...ALL_KEYS),
  })},
  {weight: 3, arbitrary: fc.record({kind: fc.constant('withdraw' as const), pick: fc.nat()})},
)

interface Registration {
  keys: ReadonlySet<string>
  cleanupOnFire: boolean
  /** Model: must have fired at least once by now. */
  mounted: boolean
  /** Model: cleanup has not run. */
  live: boolean
  // Observed:
  fireTicks: number[]
  cleanupTick: number | undefined
  cleanup: (() => void) | undefined
}

interface Request {
  key: string
  withdrawn: boolean
  withdraw: () => void
}

const coverage = {
  mountedOnRegister: 0,
  mountedOnRegisterViaCanonicalOnly: 0,
  deferredAfterAllWithdrawn: 0,
  doubleWithdrawWithOtherWantOutstanding: 0,
  firedViaCanonicalOfDualKeyRow: 0,
  firedViaSurfaceOfDualKeyRow: 0,
  firedTwice: 0,
  cleanupInsideCallback: 0,
  doubleCleanup: 0,
}

const runScenario = (commands: readonly Command[]): void => {
  __resetLazyMountRegistryForTesting()
  let clock = 0
  const regs: Registration[] = []
  const requests: Request[] = []
  const everWanted = new Set<string>()

  const wantCount = (key: string): number =>
    requests.filter(r => r.key === key && !r.withdrawn).length

  const runCleanup = (reg: Registration): void => {
    if (reg.cleanupTick === undefined) reg.cleanupTick = ++clock
    reg.live = false
    reg.cleanup!()
  }

  const check = (step: number): void => {
    regs.forEach((reg, i) => {
      const where = `step ${step}, registration ${i} (keys ${[...reg.keys].join(', ')})`
      expect(reg.fireTicks.length > 0, `${where}: fired`).toBe(reg.mounted)
      expect(reg.fireTicks.length, `${where}: fired more than once per key`).toBeLessThanOrEqual(reg.keys.size)
      if (reg.cleanupTick !== undefined) {
        for (const tick of reg.fireTicks) {
          expect(tick, `${where}: fired after its cleanup`).toBeLessThan(reg.cleanupTick)
        }
      }
    })
  }

  commands.forEach((command, step) => {
    switch (command.kind) {
      case 'register': {
        const keys = new Set([command.cacheKey])
        if (command.blockId !== undefined) keys.add(lazyBlockCacheKey(command.blockId))
        const wantedNow = [...keys].some(key => wantCount(key) > 0)
        const reg: Registration = {
          keys,
          cleanupOnFire: command.cleanupOnFire,
          mounted: wantedNow,
          live: true,
          fireTicks: [],
          cleanupTick: undefined,
          cleanup: undefined,
        }
        regs.push(reg)
        if (wantedNow) {
          coverage.mountedOnRegister++
          if (wantCount(command.cacheKey) === 0) coverage.mountedOnRegisterViaCanonicalOnly++
        } else if ([...keys].some(key => everWanted.has(key))) {
          coverage.deferredAfterAllWithdrawn++
        }
        reg.cleanup = registerPendingLazyMount(command.cacheKey, () => {
          reg.fireTicks.push(++clock)
          // A re-render unregistering the row from inside the notify loop.
          // Not reachable for a straight-away mount: the cleanup isn't
          // returned yet.
          if (reg.cleanupOnFire && reg.cleanup !== undefined && reg.cleanupTick === undefined) {
            coverage.cleanupInsideCallback++
            runCleanup(reg)
          }
        }, command.blockId === undefined ? [] : [command.blockId])
        break
      }
      case 'cleanup': {
        if (regs.length === 0) return
        const reg = regs[command.pick % regs.length]
        if (reg.cleanupTick !== undefined) coverage.doubleCleanup++
        runCleanup(reg)
        break
      }
      case 'request': {
        everWanted.add(command.key)
        for (const reg of regs) {
          if (!reg.live || !reg.keys.has(command.key)) continue
          if (reg.keys.size === 2 && !reg.mounted) {
            if (CANONICAL_KEYS.includes(command.key)) coverage.firedViaCanonicalOfDualKeyRow++
            else coverage.firedViaSurfaceOfDualKeyRow++
          }
          reg.mounted = true
        }
        requests.push({key: command.key, withdrawn: false, withdraw: requestLazyMount(command.key)})
        break
      }
      case 'withdraw': {
        if (requests.length === 0) return
        const request = requests[command.pick % requests.length]
        if (request.withdrawn && wantCount(request.key) > 0) {
          coverage.doubleWithdrawWithOtherWantOutstanding++
        }
        request.withdrawn = true
        request.withdraw()
        break
      }
    }
    check(step)
  })

  coverage.firedTwice += regs.filter(reg => reg.fireTicks.length > 1).length
}

describe('lazyMountRegistry against a model', () => {
  // Each case resets on entry; this leaves no registrations or wants behind
  // for other files sharing the worker's module cache.
  afterEach(() => {
    __resetLazyMountRegistryForTesting()
  })

  it('mounts exactly the wanted live rows, never after cleanup, with refcounted wants', () => {
    fc.assert(
      fc.property(fc.array(commandArb, {minLength: 1, maxLength: 40, size: 'max'}), commands => {
        runScenario(commands)
      }),
      fuzzParams(300),
    )
    // Non-vacuity: every ordering the docblock names was reached. A replay
    // (`FUZZ_PATH` / `FUZZ_SEED`) may run too few cases, so skip it there.
    if (!process.env.FUZZ_PATH && !process.env.FUZZ_SEED) {
      for (const [name, count] of Object.entries(coverage)) {
        expect(count, `never reached: ${name}`).toBeGreaterThan(0)
      }
    }
  }, fuzzTestTimeout())
})

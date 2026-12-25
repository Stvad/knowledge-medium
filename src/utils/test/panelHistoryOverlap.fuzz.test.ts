// @vitest-environment node
/**
 * Fuzz: a panel's back, forward and navigate presses, each made at any moment
 * of the previous one's write, against a plain browser tab.
 *
 * The oracle is the generator's own tab: two lists and a current visit, stepped
 * at the press and never told what the store did. A visit is a page and the
 * scroll offset the user left it at, so the property also holds each entry to
 * its own offset. `Viewport` plays `PanelRenderer`, which draws each page as
 * its write commits, before the next press in line reads the scroll offset.
 */
import { afterAll, beforeAll, expect, it } from 'vitest'
import fc from 'fast-check'
import { ChangeScope } from '@/data/api'
import type { Block } from '@/data/block'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { releaseTestRepos } from '@/data/test/testRepoScope'
import { scrollTopProp, topLevelBlockIdProp } from '@/data/properties'
import { goBackInPanel, goForwardInPanel, navigateInPanel, panelHistory } from '@/utils/panelHistory'
import { fuzzParams, fuzzTestTimeout, isSmokeTier, statefulFuzzGuard } from '@/test/fuzz'

const PANEL = 'overlap-panel'
const PAGES = ['p0', 'p1', 'p2', 'p3']

let db: TestDb
beforeAll(async () => { db = await createTestDb() })
afterAll(async () => { await db.cleanup() })
const guard = statefulFuzzGuard()

interface Visit { page: string; scrollTop: number }

type Op =
  | {kind: 'navigate'; page: string}
  | {kind: 'back' | 'forward'}
  | {kind: 'scroll'; to: number}
  /** Hold the write lock, so every press until the next settle queues behind it. */
  | {kind: 'hold'}

interface Step {
  op: Op
  /** Event-loop turns before the next step; `settle` waits for every press. */
  gap: number | 'settle'
}

const stepArb: fc.Arbitrary<Step> = fc.record({
  op: fc.oneof(
    {weight: 4, arbitrary: fc.record({kind: fc.constant('navigate' as const), page: fc.constantFrom(...PAGES)})},
    {weight: 4, arbitrary: fc.record({kind: fc.constant('back' as const)})},
    {weight: 3, arbitrary: fc.record({kind: fc.constant('forward' as const)})},
    {weight: 2, arbitrary: fc.record({kind: fc.constant('scroll' as const), to: fc.integer({min: 1, max: 999})})},
    {weight: 1, arbitrary: fc.record({kind: fc.constant('hold' as const)})},
  ),
  gap: fc.oneof(fc.constant(0), fc.integer({min: 1, max: 6}), fc.constant('settle' as const)),
})

const turn = () => new Promise<void>(resolve => { setTimeout(resolve) })

class Viewport {
  scrollTop = 0
  private drawn: string | undefined
  readonly close: () => void

  constructor(private readonly panel: Block) {
    this.draw()
    this.close = panel.subscribe(() => this.draw())
  }

  private draw() {
    const page = this.panel.peekProperty(topLevelBlockIdProp)
    if (page === this.drawn) return
    this.drawn = page
    this.scrollTop = panelHistory.consumeRestore(PANEL)?.scrollTop ?? this.panel.peekProperty(scrollTopProp) ?? 0
  }
}

let overlapping = 0

const runCase = async (steps: readonly Step[]) => {
  await resetTestDb(db.db)
  const {repo} = createTestRepo({db: db.db})
  repo.setActiveWorkspaceId('ws')
  await repo.tx(async tx => {
    for (const [index, id] of [...PAGES, PANEL].entries()) {
      await tx.create({id, workspaceId: 'ws', parentId: null, orderKey: `a${index}`, content: id})
    }
  }, {scope: ChangeScope.BlockDefault})
  await repo.tx(tx => tx.setProperty(PANEL, topLevelBlockIdProp, 'p0'), {scope: ChangeScope.UiState})
  const panel = repo.block(PANEL)
  const viewport = new Viewport(panel)
  const unregister = panelHistory.registerSnapshotter(PANEL, () => ({scrollTop: viewport.scrollTop}))

  const back: Visit[] = []
  const forward: Visit[] = []
  let current: Visit = {page: 'p0', scrollTop: 0}

  const running = new Set<Promise<unknown>>()
  const start = (press: Promise<unknown>) => {
    if (running.size > 0) overlapping++
    running.add(press)
    void press.finally(() => running.delete(press)).catch(() => {})
  }
  let release: (() => void) | undefined
  let held: Promise<unknown> = Promise.resolve()
  const settle = async () => {
    release?.()
    release = undefined
    await held
    await Promise.all(running)
  }

  try {
    for (const {op, gap} of steps) {
      switch (op.kind) {
        case 'navigate':
          start(navigateInPanel(panel, op.page))
          if (op.page !== current.page) {
            back.push(current)
            forward.length = 0
            current = {page: op.page, scrollTop: 0}
          }
          break
        case 'back': {
          start(goBackInPanel(panel))
          const to = back.pop()
          if (to) { forward.push(current); current = to }
          break
        }
        case 'forward': {
          start(goForwardInPanel(panel))
          const to = forward.pop()
          if (to) { back.push(current); current = to }
          break
        }
        case 'scroll':
          // A user scrolls the page they see, so its write has to land first.
          await settle()
          viewport.scrollTop = op.to
          current = {...current, scrollTop: op.to}
          break
        case 'hold':
          if (!release) {
            const until = new Promise<void>(resolve => { release = resolve })
            held = repo.tx(() => until, {scope: ChangeScope.UiState})
          }
          break
      }
      if (gap === 'settle') await settle()
      else for (let i = 0; i < gap; i++) await turn()
    }
    await settle()

    const {back: storedBack, forward: storedForward} = panelHistory.getSnapshot(PANEL)
    const visits = (entries: typeof storedBack) =>
      entries.map(entry => ({page: entry.blockId, scrollTop: entry.state?.scrollTop}))
    expect({
      current: {page: panel.peekProperty(topLevelBlockIdProp), scrollTop: viewport.scrollTop},
      back: visits(storedBack), forward: visits(storedForward),
    }).toEqual({current, back, forward})
  } finally {
    release?.()
    await Promise.allSettled([held, ...running])
    unregister()
    viewport.close()
    panelHistory.clear(PANEL)
    await releaseTestRepos([repo])
  }
}

it('back, forward and navigate match a browser tab however closely they are pressed', async () => {
  overlapping = 0
  await fc.assert(
    fc.asyncProperty(fc.array(stepArb, {minLength: 2, maxLength: 12}), steps => guard.run(1, () => runCase(steps))),
    fuzzParams(40),
  )
  if (isSmokeTier()) expect(overlapping).toBeGreaterThan(40)
}, fuzzTestTimeout())

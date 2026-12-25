// @vitest-environment node
/**
 * Fuzz: the mounted views that read the blocks AROUND each backlink, which are
 * grouped backlinks (`groupedBacklinks.forBlock`) and the comments pill
 * (`annotations.commentLinks`). `mountedBacklinks.fuzz.test.ts` covers
 * which blocks are backlinks at all. See `src/test/fuzz.ts` for tiers and
 * `docs/fuzzing.md` for conventions.
 *
 * After every arrival, each subscribed handle holds what a new Repo over the same
 * database reads. The two share the statements and the grouping, so this says
 * nothing about whether an answer is right: it finds a block, edge or type the
 * resolver read without declaring a dependency, or a change
 * `kernelInvalidation.ts` does not announce.
 *
 * Rows arrive the way the sync observer applies them: written straight to
 * `blocks`, then announced by `applySyncInvalidation`. A local transaction
 * announces through the same rules. This route also reaches states a
 * transaction refuses, such as a live block under a missing parent and a
 * reference to a block that is not there yet.
 *
 * Two changes the grouped view accepts not following are kept out of the
 * generator:
 *  - recency, which only orders equal-sized groups: every row has one
 *    `user_updated_at`;
 *  - a linking block that gains or loses the thread type, which hides its
 *    content links (`edgeExclusions.ts`): only the pill's worlds draw that type.
 */
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Handle } from '@/data/api'
import { BLOCKS_TABLE_COLUMN_NAMES, parseBlockRow, type BlockRow } from '@/data/blockSchema'
import { invalidationRulesFacet } from '@/data/facets'
import { applySyncInvalidation } from '@/data/internals/syncObserver/invalidate'
import { typesProp } from '@/data/properties'
import type { Repo } from '@/data/repo'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { releaseTestRepos } from '@/data/test/testRepoScope'
import { annotationsDataExtension } from '@/plugins/annotations/dataExtension.ts'
import { COMMENT_LINKS_QUERY } from '@/plugins/annotations/queries.ts'
import { annotationStatusProp, annotationTargetProp, THREAD_TYPE } from '@/plugins/annotations/schema.ts'
import { GROUP_WITH_PROP_NAME } from '@/plugins/grouped-backlinks/config.ts'
import { groupedBacklinksDataExtension } from '@/plugins/grouped-backlinks/dataExtension.ts'
import { GROUPED_BACKLINKS_FOR_BLOCK_QUERY } from '@/plugins/grouped-backlinks/query.ts'
import { referencesInvalidationRule } from '@/plugins/references/invalidation.ts'
import { fuzzParams, fuzzTestTimeout, isSmokeTier, statefulFuzzGuard } from '@/test/fuzz'
import { backlinksDataExtension } from '../dataExtension.ts'

const WS = 'ws-context-views'
const OTHER_WS = 'ws-elsewhere'
const IDS = Array.from({length: 10}, (_, i) => `b${i}`)
/** One block's part of what a handle answers. */
const partOf = (handle: Handle<Readonly<Record<string, unknown>>>, id: string): MountedView => ({
  subscribe: onChange => handle.subscribe(onChange),
  load: async () => (await handle.load())[id],
  peek: () => handle.peek()?.[id],
})
type MountedView = Pick<Handle<unknown>, 'subscribe' | 'load' | 'peek'>

/** `watched`: how many blocks have the view mounted, from the first. The pill
 *  is on every row of a page, and they share one handle. */
const VIEWS = [
  {name: 'grouped backlinks',
    mount: (repo: Repo, id: string): MountedView => repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({workspaceId: WS, id}) as Handle<unknown>,
    types: ['page', 'kind'],
    fields: [GROUP_WITH_PROP_NAME, annotationTargetProp.name, 'other'], maxReferences: 4, watched: 2},
  {name: 'the comments pill',
    mount: (repo: Repo, id: string): MountedView => partOf(repo.query[COMMENT_LINKS_QUERY]({workspaceId: WS}), id),
    types: [THREAD_TYPE, 'kind'],
    fields: ['other'], maxReferences: 2, watched: IDS.length},
] as const
type View = typeof VIEWS[number]

// ─── worlds and arrivals ──────────────────────────────────────────────

interface Shape {
  parent: number | null
  references: {to: number; field?: string}[]
  types: string[]
  status: string
  threadTarget: number
  content: number
  /** A property row: what is under one is no comment. */
  isField: boolean
  elsewhere: boolean
  deleted: boolean
}
/** What an edit changes. A block that has not arrived yet arrives with its
 *  generated shape, changed the same way. */
interface Edit { block: number; change: Partial<Shape> }

const blockArb = fc.nat(IDS.length - 1)
/** Leans on two blocks: a view of a block nothing links stays empty. */
const linkedArb = fc.oneof({weight: 1, arbitrary: fc.nat(1)}, {weight: 1, arbitrary: blockArb})

const shapeArbs = (view: View) => ({
  parent: fc.option(blockArb, {freq: 5}),
  references: fc.uniqueArray(fc.record({
    to: linkedArb,
    field: fc.constantFrom<(string | undefined)[]>(undefined, undefined, undefined, ...view.fields),
  }), {maxLength: view.maxReferences, selector: ({to, field}) => `${to} ${field}`}),
  types: fc.uniqueArray(fc.constantFrom<string[]>(...view.types), {maxLength: 2}),
  status: fc.constantFrom('open', 'open', 'open', 'resolved'),
  // Mostly neither of those two: the pill leaves out a block's own threads.
  threadTarget: fc.oneof({weight: 4, arbitrary: fc.integer({min: 2, max: IDS.length - 1})}, {weight: 1, arbitrary: blockArb}),
  content: fc.nat(3),
  isField: fc.oneof({weight: 14, arbitrary: fc.constant(false)}, {weight: 1, arbitrary: fc.constant(true)}),
  elsewhere: fc.oneof({weight: 19, arbitrary: fc.constant(false)}, {weight: 1, arbitrary: fc.constant(true)}),
  deleted: fc.boolean(),
}) satisfies {[K in keyof Shape]: fc.Arbitrary<Shape[K]>}

const caseArb = (view: View) => {
  const arbs = shapeArbs(view)
  const one = <K extends keyof Shape>(key: K) => arbs[key].map(value => ({[key]: value}) as Partial<Shape>)
  const changeArb = fc.oneof(
    {weight: 3, arbitrary: one('parent')},
    {weight: 5, arbitrary: one('deleted')},
    {weight: 3, arbitrary: one('references')},
    {weight: 3, arbitrary: one('types')},
    {weight: 1, arbitrary: one('status')},
    {weight: 1, arbitrary: one('threadTarget')},
    {weight: 1, arbitrary: one('content')},
    {weight: 1, arbitrary: one('isField')},
    {weight: 1, arbitrary: one('elsewhere')},
  )
  return fc.record({
    shapes: fc.tuple(...IDS.map(() => fc.record({...arbs, deleted: fc.constant(false)}))),
    arrived: fc.tuple(...IDS.map(() => fc.oneof({weight: 2, arbitrary: fc.constant(true)}, {weight: 1, arbitrary: fc.constant(false)}))),
    arrivals: fc.array(
      fc.array(fc.record({block: blockArb, change: changeArb}), {minLength: 1, maxLength: 2}),
      {minLength: 1, maxLength: 24, size: 'max'},
    ),
  })
}
type Case = ReturnType<typeof caseArb> extends fc.Arbitrary<infer T> ? T : never

const rowOf = (block: number, shape: Shape, updatedAt: number): BlockRow => ({
  id: IDS[block]!,
  workspace_id: shape.elsewhere ? OTHER_WS : WS,
  parent_id: shape.parent === null ? null : IDS[shape.parent]!,
  order_key: `a${block}`,
  content: `text ${shape.content}`,
  properties_json: JSON.stringify({
    [typesProp.name]: shape.types,
    [annotationStatusProp.name]: shape.status,
    [annotationTargetProp.name]: IDS[shape.threadTarget],
  }),
  references_json: JSON.stringify(shape.references.map(({to, field}) => ({
    id: IDS[to], alias: IDS[to], ...(field ? {sourceField: field} : {}),
  }))),
  created_at: 1_000 + block,
  updated_at: updatedAt,
  user_updated_at: 1_000,
  created_by: 'peer',
  updated_by: 'peer',
  deleted: shape.deleted ? 1 : 0,
  reference_target_id: null,
  is_field_form: shape.isField ? 1 : null,
})

const UPSERT_SQL = `
  INSERT INTO blocks (${BLOCKS_TABLE_COLUMN_NAMES.join(', ')})
  VALUES (${BLOCKS_TABLE_COLUMN_NAMES.map(() => '?').join(', ')})
  ON CONFLICT (id) DO UPDATE SET ${BLOCKS_TABLE_COLUMN_NAMES.map(column => `${column} = excluded.${column}`).join(', ')}`

const extensions = [
  backlinksDataExtension,
  invalidationRulesFacet.of(referencesInvalidationRule, {source: 'references'}),
  groupedBacklinksDataExtension,
  annotationsDataExtension,
]

describe.each(VIEWS)('fuzz: $name', view => {
  let sharedDb: TestDb
  const guard = statefulFuzzGuard()
  beforeAll(async () => { sharedDb = await createTestDb() })
  afterAll(async () => { await sharedDb.cleanup() })

  /** Answers that changed on an arrival touching no block that links the
   *  watched one, counted over the run. */
  const reached = {
    byContext: 0,
    /** …and only bringing blocks that were deleted or missing. */
    byReturn: 0,
  }

  const watched = IDS.slice(0, view.watched)
  const answers = (repo: Repo): MountedView[] => watched.map(id => view.mount(repo, id))

  const runCase = async ({shapes, arrived, arrivals}: Case): Promise<void> => {
    const {db} = sharedDb
    await resetTestDb(db)
    const repos: Repo[] = []
    const unsubscribes: (() => void)[] = []
    const openRepo = () => {
      const made = createTestRepo({db, extensions})
      repos.push(made.repo)
      return made
    }
    const world = new Map<number, Shape>()
    const isLive = (block: number): boolean => world.get(block)?.deleted === false && !world.get(block)!.elsewhere
    /** Whether `block` may go under `parent`: a parent chain stays a tree. */
    const isBelow = (block: number | null, ancestor: number): boolean =>
      block !== null && (block === ancestor || isBelow(world.get(block)?.parent ?? null, ancestor))
    let clock = 1_000
    const arrive = async (edits: readonly Edit[]) => {
      const before = new Map<number, BlockRow | null>()
      const after = new Map<number, BlockRow>()
      for (const {block, change} of edits) {
        const current = world.get(block)
        if (!before.has(block)) before.set(block, current ? rowOf(block, current, clock) : null)
        const next = {...(current ?? shapes[block]!), ...change}
        if (isBelow(next.parent, block)) next.parent = current?.parent ?? null
        if (isBelow(next.parent, block)) next.parent = null
        world.set(block, next)
      }
      clock++
      for (const block of before.keys()) after.set(block, rowOf(block, world.get(block)!, clock))
      await db.writeTransaction(async tx => {
        for (const row of after.values()) await tx.execute(UPSERT_SQL, BLOCKS_TABLE_COLUMN_NAMES.map(name => row[name]))
      })
      return new Map([...after].map(([block, row]) => {
        const old = before.get(block)!
        return [row.id, {before: old && parseBlockRow(old), after: parseBlockRow(row)}]
      }))
    }

    try {
      await arrive(shapes.flatMap((_, block) => arrived[block] ? [{block, change: {}}] : []))
      const {repo, cache} = openRepo()
      const mounted = answers(repo)
      for (const handle of mounted) unsubscribes.push(handle.subscribe(() => {}))
      let previous = await Promise.all(mounted.map(handle => handle.load()))
      const rules = repo.facetRuntime!.read(invalidationRulesFacet)

      for (const edits of arrivals) {
        const blocks = edits.map(edit => edit.block)
        const links = (target: number) => blocks.some(block =>
          block === target || world.get(block)?.references.some(({to}) => to === target))
        const linkedBefore = watched.map((_, i) => links(i))
        const wereAbsent = blocks.every(block => !isLive(block))
        applySyncInvalidation(cache, repo.handleStore, await arrive(edits), rules)

        // Waits for a run the arrival started; a handle it did not wake keeps
        // its value.
        await Promise.all(mounted.map(handle => handle.load()))
        const live = mounted.map(handle => handle.peek())
        const cold = await Promise.all(answers(openRepo().repo).map(handle => handle.load()))
        expect(live).toEqual(cold)

        for (const i of watched.keys()) {
          if (JSON.stringify(cold[i]) === JSON.stringify(previous[i]) || linkedBefore[i] || links(i)) continue
          reached.byContext++
          if (wereAbsent) reached.byReturn++
        }
        previous = cold
      }
    } finally {
      for (const unsubscribe of unsubscribes) unsubscribe()
      await releaseTestRepos(repos)
    }
  }

  it('shows what a cold read does, after every arrival', async () => {
    await fc.assert(fc.asyncProperty(caseArb(view), world => guard.run(null, () => runCase(world))), fuzzParams(40))
    if (isSmokeTier()) expect(Object.entries(reached).filter(([, times]) => times === 0)).toEqual([])
  }, fuzzTestTimeout())
})

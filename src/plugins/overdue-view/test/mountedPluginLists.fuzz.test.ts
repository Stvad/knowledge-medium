// @vitest-environment node
/**
 * Fuzz: the plugin lists that stay on screen, which are the overdue list,
 * schedulable backlinks, a block's and a scope's threads, the backlink badge,
 * map pins, a table row's notes, the character counter's outline and
 * contributor profiles. `mountedContextViews.fuzz.test.ts` covers grouped
 * backlinks and the comments pill. See `src/test/fuzz.ts` for tiers and
 * `docs/fuzzing.md` for conventions.
 *
 * After every change, each subscribed handle holds what a new Repo over the same
 * database reads. The two share the statements, so this says nothing about
 * whether an answer is right: it finds something a query read without declaring
 * a dependency, or a change the invalidation rules do not announce.
 *
 * A change arrives either as sync applies it (written to `blocks`, then
 * announced by `applySyncInvalidation`) or as a local transaction on the
 * mounted Repo, without content processors.
 *
 * Two changes the lists accept not following are kept out of the generator:
 *  - recency, which only orders equal-sized groups: rows that arrive all have
 *    one `user_updated_at`, and local writes skip metadata where they can;
 *  - a linking block that gains or loses the thread type, which hides its
 *    content links (`edgeExclusions.ts`): a block is a thread for good.
 */
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ChangeScope, type Handle } from '@/data/api'
import { BLOCKS_TABLE_COLUMN_NAMES, parseBlockRow, type BlockRow } from '@/data/blockSchema'
import { invalidationRulesFacet } from '@/data/facets'
import { applySyncInvalidation } from '@/data/internals/syncObserver/invalidate'
import { typesProp } from '@/data/properties'
import type { Repo } from '@/data/repo'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { releaseTestRepos } from '@/data/test/testRepoScope'
import { THREADS_IN_SCOPE_QUERY } from '@/plugins/annotations/scopeThreads'
import { THREADS_FOR_BLOCK_QUERY } from '@/plugins/annotations/summaries'
import { annotationsDataExtension } from '@/plugins/annotations/dataExtension'
import { annotationStatusProp, annotationTargetProp, THREAD_TYPE } from '@/plugins/annotations/schema'
import { backlinksDataExtension } from '@/plugins/backlinks/dataExtension'
import { BACKLINKS_COUNT_FOR_BLOCK_QUERY } from '@/plugins/backlinks/inline-counts/countQuery'
import { characterCounterDataExtension } from '@/plugins/character-counter/dataExtension'
import { COUNTER_SUBTREE_QUERY } from '@/plugins/character-counter/subtree'
import { contributorsDataExtension } from '@/plugins/contributors/dataExtension'
import { CONTRIBUTOR_PROFILES_BY_IDS_QUERY } from '@/plugins/contributors/queries'
import { attributionCreatorsProp, contributorKindProp, CONTRIBUTOR_TYPE } from '@/plugins/contributors/schema'
import { blockDateAdapterFacet } from '@/plugins/daily-notes/blockDateAdapter'
import { dailyNotesDataExtension } from '@/plugins/daily-notes/dataExtension'
import { SCHEDULABLE_BACKLINKS_QUERY } from '@/plugins/daily-notes/datedItemsQuery'
import { DAILY_NOTE_TYPE } from '@/plugins/daily-notes/schema'
import { PLACE_TYPE } from '@/plugins/geo/blockTypes'
import { geoDataExtension } from '@/plugins/geo/dataExtension'
import { locationProp, placeLatProp, placeLngProp } from '@/plugins/geo/properties'
import { PLACES_UNDER_BLOCK_QUERY } from '@/plugins/geo/query'
import { groupedBacklinksDataExtension } from '@/plugins/grouped-backlinks/dataExtension'
import { referencesInvalidationRule } from '@/plugins/references/invalidation'
import { srsReschedulingDataExtension } from '@/plugins/srs-rescheduling/dataExtension'
import { SRS_SM25_TYPE, srsNextReviewDateProp } from '@/plugins/srs-rescheduling/schema'
import { srsBlockDateAdapter } from '@/plugins/srs-rescheduling/srsBlockDateAdapter'
import { tablesDataExtension } from '@/plugins/tables/dataExtension'
import { fuzzParams, fuzzTestTimeout, isSmokeTier, statefulFuzzGuard } from '@/test/fuzz'
import { overdueViewDataExtension } from '../dataExtension.ts'
import { OVERDUE_ITEMS_QUERY } from '../query.ts'

const WS = 'ws-mounted-lists'
const OTHER_WS = 'ws-elsewhere'
const IDS = Array.from({length: 10}, (_, i) => `b${i}`)
/** The days the dated lists look at; other blocks link them. */
const DAYS = [IDS[0]!, IDS[1]!]
/** Threads from the start and for good. */
const THREADS = new Set([4, 5])
const EVENT = 'event'

const VIEWS: Record<string, {query: string; args: object}> = {
  overdue: {query: OVERDUE_ITEMS_QUERY, args: {
    workspaceId: WS, dayIds: DAYS, kinds: ['card', 'date', 'reminder', 'mention'],
    eventTypes: [EVENT], ownBacklogTypes: ['page'], filter: {exclude: [{types: ['kind']}]},
  }},
  overdueCards: {query: OVERDUE_ITEMS_QUERY, args: {
    workspaceId: WS, dayIds: DAYS, kinds: ['card', 'reminder'], eventTypes: [], ownBacklogTypes: [],
  }},
  schedulable: {query: SCHEDULABLE_BACKLINKS_QUERY, args: {workspaceId: WS, targetIds: DAYS, eventTypes: [EVENT]}},
  schedulableOneDay: {query: SCHEDULABLE_BACKLINKS_QUERY, args: {workspaceId: WS, targetIds: DAYS.slice(0, 1), eventTypes: []}},
  threads: {query: THREADS_FOR_BLOCK_QUERY, args: {workspaceId: WS, id: IDS[2]}},
  scopeThreads: {query: THREADS_IN_SCOPE_QUERY, args: {workspaceId: WS, scopeId: IDS[2]}},
  badge: {query: BACKLINKS_COUNT_FOR_BLOCK_QUERY, args: {workspaceId: WS, id: IDS[2]}},
  places: {query: PLACES_UNDER_BLOCK_QUERY, args: {rootBlockId: IDS[2]}},
  rowNotes: {query: 'tables.rowNotes', args: {id: IDS[2], rows: [IDS[3], IDS[6]]}},
  counter: {query: COUNTER_SUBTREE_QUERY, args: {id: IDS[2], exclude: {workspaceId: WS, types: ['todo']}}},
  profiles: {query: CONTRIBUTOR_PROFILES_BY_IDS_QUERY, args: {workspaceId: WS, ids: [IDS[6], IDS[7]]}},
}

// ─── worlds and changes ──────────────────────────────────────────────

/** Properties whose value names a block, so carries a reference edge too. */
const REF_PROPS = {
  due: srsNextReviewDateProp.name,
  target: annotationTargetProp.name,
  location: locationProp.name,
  creator: attributionCreatorsProp.name,
}

interface Shape {
  parent: number | null
  /** Text links. */
  links: number[]
  due: number | null
  target: number | null
  location: number | null
  creator: number | null
  types: string[]
  status: string
  kind: string
  lat: number | null
  content: number
  isField: boolean
  elsewhere: boolean
  deleted: boolean
}
/** What a local transaction can write; the rest only arrives by sync. */
const LOCAL_KEYS = ['parent', 'deleted', 'links', 'due', 'target', 'location', 'creator', 'types', 'status', 'kind', 'lat', 'content']
interface Edit { block: number; change: Partial<Shape> }
interface Arrival { local: boolean; edits: Edit[] }

const CONTENTS = ['[[2026-12-10]]', 'do it [[2026-12-10]]', 'log', '[[log]]:', '', 'plain', '[[2026-12-10]] to [[2026-12-11]]']

const blockArb = fc.nat(IDS.length - 1)
/** Leans on the watched blocks: a list of a block nothing links stays empty. */
const linkedArb = fc.oneof({weight: 3, arbitrary: fc.nat(2)}, {weight: 1, arbitrary: blockArb})
const refArb = <T extends number>(arb: fc.Arbitrary<T>) => fc.option(arb, {nil: null, freq: 2})

const shapeArbs = {
  // Mostly under the two blocks whose subtrees are watched.
  parent: fc.option(fc.oneof(fc.constantFrom(2, 3), blockArb), {nil: null, freq: 4}),
  links: fc.uniqueArray(linkedArb, {maxLength: 3}),
  due: refArb(linkedArb),
  target: fc.oneof({weight: 3, arbitrary: fc.constantFrom(2, 3, 6)}, {weight: 1, arbitrary: blockArb}),
  location: refArb(blockArb),
  creator: refArb(fc.constantFrom(6, 7)),
  types: fc.uniqueArray(fc.constantFrom('page', DAILY_NOTE_TYPE, SRS_SM25_TYPE, EVENT, CONTRIBUTOR_TYPE, PLACE_TYPE, PLACE_TYPE, 'todo', 'kind'), {maxLength: 2}),
  status: fc.constantFrom('open', 'open', 'resolved'),
  kind: fc.constantFrom('human', 'agent'),
  lat: fc.constantFrom<(number | null)[]>(1, 1, 2, null),
  content: fc.nat(CONTENTS.length - 1),
  isField: fc.oneof({weight: 14, arbitrary: fc.constant(false)}, {weight: 1, arbitrary: fc.constant(true)}),
  elsewhere: fc.oneof({weight: 19, arbitrary: fc.constant(false)}, {weight: 1, arbitrary: fc.constant(true)}),
  deleted: fc.boolean(),
} satisfies {[K in keyof Shape]: fc.Arbitrary<Shape[K]>}

const one = <K extends keyof Shape>(key: K) =>
  (shapeArbs[key] as fc.Arbitrary<Shape[K]>).map(value => ({[key]: value}) as Partial<Shape>)
const changeArb = fc.oneof(
  {weight: 4, arbitrary: one('parent')},
  {weight: 5, arbitrary: one('deleted')},
  {weight: 3, arbitrary: one('types')},
  {weight: 2, arbitrary: one('links')},
  {weight: 2, arbitrary: one('content')},
  {weight: 2, arbitrary: one('lat')},
  {weight: 2, arbitrary: one('target')},
  {weight: 2, arbitrary: one('location')},
  ...(['due', 'creator', 'status', 'kind', 'isField', 'elsewhere'] as const)
    .map(key => ({weight: 1, arbitrary: one(key)})),
)

const PLAIN: Shape = {
  parent: null, links: [], due: null, target: null, location: null, creator: null, types: [],
  status: 'open', kind: 'human', lat: 1, content: CONTENTS.indexOf('plain'), isField: false, elsewhere: false, deleted: false,
}

/** A world in which every list has something to show, by block. */
const BASE: Partial<Shape>[] = [
  {types: [DAILY_NOTE_TYPE]},
  {types: [DAILY_NOTE_TYPE]},
  // The watched block: a thread target, a map root, a row and a counter root.
  {},
  {parent: 2, types: [PLACE_TYPE]},
  {target: 2},
  {target: 3},
  {parent: 2, types: [CONTRIBUTOR_TYPE], kind: 'agent'},
  {parent: 4, links: [2]},
  {parent: 2, links: [0], content: CONTENTS.indexOf('[[2026-12-10]]')},
  // Due the second day and naming the first: a card seen from any page that
  // is not a day, and only mentioned on the first.
  {parent: 3, types: [SRS_SM25_TYPE], due: 1, links: [0], location: 3, creator: 6},
]

/** `BASE`, with a field here and there drawn at random. */
const initialArb = (block: number): fc.Arbitrary<Shape> => {
  const base: Shape = {...PLAIN, ...BASE[block]}
  const field = <K extends keyof Shape>(key: K) => fc.oneof(
    {weight: 7, arbitrary: fc.constant(base[key])},
    {weight: 1, arbitrary: shapeArbs[key] as fc.Arbitrary<Shape[K]>},
  )
  return fc.record({
    parent: field('parent'), links: field('links'), due: field('due'), target: field('target'),
    location: field('location'), creator: field('creator'), types: field('types'), status: field('status'),
    kind: field('kind'), lat: field('lat'), content: field('content'),
    isField: fc.constant(false), elsewhere: fc.constant(false), deleted: fc.constant(false),
  })
}

const caseArb = fc.record({
  shapes: fc.tuple(...IDS.map((_, block) => initialArb(block))),
  arrived: fc.tuple(...IDS.map(() => fc.oneof({weight: 6, arbitrary: fc.constant(true)}, {weight: 1, arbitrary: fc.constant(false)}))),
  arrivals: fc.array(
    fc.record({
      local: fc.boolean(),
      edits: fc.array(fc.record({block: blockArb, change: changeArb}), {minLength: 1, maxLength: 2}),
    }),
    {minLength: 6, maxLength: 16, size: 'max'},
  ),
})
type Case = typeof caseArb extends fc.Arbitrary<infer T> ? T : never

const rowOf = (block: number, shape: Shape, updatedAt: number): BlockRow => {
  const isThread = THREADS.has(block)
  const refs: Partial<Record<keyof typeof REF_PROPS, number>> = {}
  if (shape.due !== null) refs.due = shape.due
  if (isThread && shape.target !== null) refs.target = shape.target
  if (shape.location !== null) refs.location = shape.location
  if (shape.creator !== null) refs.creator = shape.creator
  const properties: Record<string, unknown> = {
    [typesProp.name]: isThread ? [...shape.types, THREAD_TYPE] : shape.types,
    [annotationStatusProp.name]: shape.status,
    [contributorKindProp.name]: shape.kind,
    [placeLngProp.name]: 5,
    ...(shape.lat !== null && {[placeLatProp.name]: shape.lat}),
  }
  for (const [key, to] of Object.entries(refs)) {
    const name = REF_PROPS[key as keyof typeof REF_PROPS]
    properties[name] = key === 'creator' ? [IDS[to]] : IDS[to]
  }
  return {
    id: IDS[block]!,
    workspace_id: shape.elsewhere ? OTHER_WS : WS,
    parent_id: shape.parent === null ? null : IDS[shape.parent]!,
    order_key: `a${block}`,
    content: CONTENTS[shape.content]!,
    properties_json: JSON.stringify(properties),
    references_json: JSON.stringify([
      ...shape.links.map(to => ({id: IDS[to], alias: IDS[to]})),
      ...Object.entries(refs).map(([key, to]) => ({id: IDS[to], alias: IDS[to], sourceField: REF_PROPS[key as keyof typeof REF_PROPS]})),
    ]),
    created_at: 1_700_000_000_000 + block,
    updated_at: updatedAt,
    user_updated_at: 1_000,
    created_by: 'peer',
    updated_by: 'peer',
    deleted: shape.deleted ? 1 : 0,
    reference_target_id: null,
    is_field_form: shape.isField ? 1 : null,
  }
}

const UPSERT_SQL = `
  INSERT INTO blocks (${BLOCKS_TABLE_COLUMN_NAMES.join(', ')})
  VALUES (${BLOCKS_TABLE_COLUMN_NAMES.map(() => '?').join(', ')})
  ON CONFLICT (id) DO UPDATE SET ${BLOCKS_TABLE_COLUMN_NAMES.map(column => `${column} = excluded.${column}`).join(', ')}`

const extensions = [
  backlinksDataExtension,
  invalidationRulesFacet.of(referencesInvalidationRule, {source: 'references'}),
  groupedBacklinksDataExtension, annotationsDataExtension, contributorsDataExtension, dailyNotesDataExtension,
  srsReschedulingDataExtension, overdueViewDataExtension, geoDataExtension, tablesDataExtension,
  characterCounterDataExtension,
  blockDateAdapterFacet.of(srsBlockDateAdapter, {source: 'test'}),
]

/** Run ahead of the generated cases, by each route: a target stops and starts
 *  being a day, which random changes seldom do with a card that notices, and
 *  the watched block's thread is resolved. */
const SCRIPTED: Case = {
  shapes: IDS.map((_, block): Shape => ({...PLAIN, ...BASE[block]})) as Case['shapes'],
  arrived: IDS.map(() => true) as Case['arrived'],
  arrivals: [false, true].flatMap(local => ([
    [0, {types: []}], [0, {types: [DAILY_NOTE_TYPE]}], [0, {deleted: true}], [0, {deleted: false}],
    [4, {status: local ? 'open' : 'resolved'}],
  ] as const).map(([block, change]) => ({local, edits: [{block, change: change as Partial<Shape>}]}))),
}

describe('fuzz: mounted plugin lists', () => {
  let sharedDb: TestDb
  const guard = statefulFuzzGuard()
  beforeAll(async () => { sharedDb = await createTestDb() })
  afterAll(async () => { await sharedDb.cleanup() })

  /** How often each list's answer changed, by the route that changed it. */
  const changed = {
    sync: new Set<string>(),
    local: new Set<string>(),
    /** A target day stopped or started being a daily note. */
    dayness: 0,
  }

  const answers = (repo: Repo): [string, Handle<unknown>][] => Object.entries(VIEWS).map(([name, {query, args}]) =>
    [name, (repo.query as unknown as Record<string, (args: object) => Handle<unknown>>)[query]!(args)])

  const runCase = async ({shapes, arrived, arrivals}: Case): Promise<void> => {
    const {db} = sharedDb
    await resetTestDb(db)
    const repos: Repo[] = []
    const unsubscribes: (() => void)[] = []
    let clock = 1_000
    const openRepo = () => {
      const made = createTestRepo({db, extensions, now: () => clock})
      repos.push(made.repo)
      return made
    }
    const world = new Map<number, Shape>()
    /** `block`'s shape after `change`, its parent chain still a tree. */
    const next = (block: number, change: Partial<Shape>): Shape => {
      const current = world.get(block)
      const shape = {...(current ?? shapes[block]!), ...change}
      const isBelow = (at: number | null): boolean =>
        at !== null && (at === block || isBelow(world.get(at)?.parent ?? null))
      if (isBelow(shape.parent)) shape.parent = current?.parent ?? null
      if (isBelow(shape.parent)) shape.parent = null
      return shape
    }
    const rowsIn = async (ids: string[]) => new Map((await db.getAll<BlockRow>(
      'SELECT * FROM blocks WHERE id IN (SELECT value FROM json_each(?))', [JSON.stringify(ids)],
    )).map(row => [row.id, parseBlockRow(row)]))

    const sync = async (edits: readonly Edit[]) => {
      clock++
      const before = await rowsIn(edits.map(edit => IDS[edit.block]!))
      const written = new Map<string, BlockRow>()
      for (const {block, change} of edits) {
        world.set(block, next(block, change))
        written.set(IDS[block]!, rowOf(block, world.get(block)!, clock))
      }
      await db.writeTransaction(async tx => {
        for (const row of written.values()) await tx.execute(UPSERT_SQL, BLOCKS_TABLE_COLUMN_NAMES.map(name => row[name]))
      })
      return new Map([...written].map(([id, row]) => [id, {before: before.get(id) ?? null, after: parseBlockRow(row)}]))
    }

    /** One transaction an edit, so a refused one changes nothing. */
    const writeLocally = async (repo: Repo, edits: readonly Edit[]) => {
      for (const {block, change} of edits) {
        const id = IDS[block]!
        const current = world.get(block)
        const [key] = Object.keys(change)
        // A block that has not arrived, or is in another workspace, is sync's.
        if (!current || current.elsewhere || !LOCAL_KEYS.includes(key!)) continue
        const shape = next(block, change)
        const row = parseBlockRow(rowOf(block, shape, clock))
        clock++
        try {
          await repo.tx(async tx => {
            const opts = {skipMetadata: true}
            if (key === 'deleted') {
              if (shape.deleted === current.deleted) return
              if (shape.deleted) await tx.delete(id)
              else await tx.restore(id, undefined, opts)
            } else if (key === 'parent') await tx.move(id, {parentId: row.parentId, orderKey: row.orderKey}, opts)
            else await tx.update(id, {content: row.content, properties: row.properties, references: row.references}, opts)
          }, {scope: ChangeScope.BlockDefault})
          world.set(block, shape)
        } catch (error) {
          // The tx refuses what only sync can make: a write under a deleted or
          // missing parent.
          if (!/Parent|Deleted|NotFound/.test((error as Error).name)) throw error
        }
      }
      await repo.awaitProcessors()
    }

    try {
      // One at a time, so `next` sees the parents already there and refuses a cycle.
      for (const [block] of shapes.entries()) if (arrived[block]) await sync([{block, change: {}}])
      const {repo, cache} = openRepo()
      const mounted = answers(repo)
      for (const [, handle] of mounted) unsubscribes.push(handle.subscribe(() => {}))
      const previous = await Promise.all(mounted.map(async ([, handle]) => JSON.stringify(await handle.load())))
      const rules = repo.facetRuntime!.read(invalidationRulesFacet)
      const isDay = (block: number) => {
        const shape = world.get(block)
        return shape !== undefined && !shape.deleted && shape.types.includes(DAILY_NOTE_TYPE)
      }
      const daysSeen = () => DAYS.map((_, block) => isDay(block)).join()

      for (const {local, edits} of arrivals as Arrival[]) {
        const days = daysSeen()
        if (local) await writeLocally(repo, edits)
        else applySyncInvalidation(cache, repo.handleStore, await sync(edits), rules)
        if (daysSeen() !== days) changed.dayness++

        // Waits for a run the change started; a handle it did not wake keeps
        // its value.
        await Promise.all(mounted.map(([, handle]) => handle.load()))
        const cold = await Promise.all(answers(openRepo().repo).map(([, handle]) => handle.load()))
        for (const [i, [name, handle]] of mounted.entries()) {
          expect(handle.peek(), `${name} after ${local ? 'a local write' : 'sync'} ${JSON.stringify(edits)}`).toEqual(cold[i])
          const answer = JSON.stringify(cold[i])
          if (answer !== previous[i]) changed[local ? 'local' : 'sync'].add(name)
          previous[i] = answer
        }
      }
    } finally {
      for (const unsubscribe of unsubscribes) unsubscribe()
      await releaseTestRepos(repos)
    }
  }

  it('shows what a cold read does, after every change', async () => {
    await fc.assert(fc.asyncProperty(caseArb, world => guard.run(null, () => runCase(world))),
      {...fuzzParams(5), examples: [[SCRIPTED]]})
    if (isSmokeTier()) {
      const names = Object.keys(VIEWS)
      expect({sync: names.filter(n => !changed.sync.has(n)), local: names.filter(n => !changed.local.has(n))})
        .toEqual({sync: [], local: []})
      expect(changed.dayness).toBeGreaterThan(0)
    }
  }, fuzzTestTimeout())
})

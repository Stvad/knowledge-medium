// @vitest-environment node
/**
 * Fuzz: mounted backlink lists and badges in a workspace that stores
 * properties as child blocks. See `src/test/fuzz.ts` for tiers and
 * `docs/fuzzing.md` for conventions.
 *
 * After every edit, for two targets:
 *
 *  1. The subscribed `backlinks.forBlock` and `backlinks.countForBlock` settle
 *     to what a fresh `BacklinkSourceBatcher` reads. It has no handle cache and
 *     no invalidation, so a dependency `resolveSources` fails to declare, or a
 *     change `presentationInvalidation.ts` skips, shows up as a stale handle.
 *  2. That fresh read equals `expectedSources`, the hiding rule written out over
 *     the raw rows. The two sides of property 1 share one SQL statement, so it
 *     says nothing about the statement.
 *
 * Edits are the ones that move a block between "a property's value" and "a
 * mention of its own": property writes, respelling content between `((id))`,
 * `[[alias]]`, `::((definition))` and prose, moves in and out of field rows,
 * deletes, undo and redo.
 */
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { ChangeScope, seedProperty } from '@/data/api'
import { materializePropertySeeds, propertyDefinitionBlockId } from '@/data/definitionSeeds'
import { definitionSeedsFacet } from '@/data/facets'
import { aliasesProp } from '@/data/properties'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { releaseTestRepos } from '@/data/test/testRepoScope'
import { referencesDataExtension } from '@/plugins/references/dataExtension.ts'
import { fuzzParams, fuzzTestTimeout, statefulFuzzGuard, isSmokeTier } from '@/test/fuzz'
import { backlinksDataExtension } from '../dataExtension.ts'
import { backlinkEdgeExclusionsFacet, edgePredicate } from '../edgeExclusions.ts'
import { BacklinkSourceBatcher } from '../sourceBatch.ts'

const WS = 'ws-mounted-backlinks'
const USER = {id: 'test-user'}
const OWNER = '11111111-1111-4111-8111-111111111111'
const TARGETS = ['22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333'] as const
const ALIASES = ['First target', 'Second target'] as const
const scope = {scope: ChangeScope.BlockDefault}

const seed = (key: string, preset: 'ref' | 'refList' | 'optional-ref', config?: {targetTypes: string[]}) => seedProperty({
  seedKey: `test:mounted-backlinks/property/${key}`, revision: 1, name: `mounted-backlinks-test:${key}`,
  preset, ...(config ? {config} : {}), changeScope: ChangeScope.BlockDefault,
})
const onlyDays = {targetTypes: ['daily-note']}

/** `day`: a whole wikilink is also a canonical spelling of the value.
 *  `excluded`: another surface owns the property's edges. */
const PROPERTIES = [
  {seed: seed('related', 'optional-ref'), list: false, day: false, excluded: false},
  {seed: seed('members', 'refList'), list: true, day: false, excluded: false},
  {seed: seed('day', 'optional-ref', onlyDays), list: false, day: true, excluded: false},
  {seed: seed('watches', 'refList'), list: true, day: false, excluded: true},
  {seed: seed('watched-day', 'optional-ref', onlyDays), list: false, day: true, excluded: true},
]
const SEEDS = PROPERTIES.map(property => property.seed)
const DEFINITIONS = SEEDS.map(({seedKey}) => propertyDefinitionBlockId(WS, seedKey))
const byDefinition = new Map(PROPERTIES.map((property, i) => [DEFINITIONS[i]!, property]))

const CONTENTS = [
  ...TARGETS.flatMap((id, i) => [`((${id}))`, `[[${ALIASES[i]}]]`, `See ((${id}))`]),
  'plain',
  ...DEFINITIONS.map(id => `::((${id}))`),
  `((${DEFINITIONS[0]}))`,
]

// ─── ops ──────────────────────────────────────────────────────────────

/** Which block an op edits: any block of the outline, a field row, or a child
 *  of one. The last two are where a source changes between hidden and shown. */
interface Pick { from: 'any' | 'field' | 'value'; index: number }

type Op =
  | {kind: 'set'; block: Pick | {from: 'target'; index: number}; property: number; targets: number[]}
  | {kind: 'create'; under: Pick; content: number}
  | {kind: 'edit'; block: Pick; content: number}
  /** Turn a property value from a block reference into a wikilink, or a field
   *  row into a plain reference to its definition. Or back. */
  | {kind: 'respell'; block: Pick}
  /** Give a property a second field row with a value of its own, as two devices
   *  that both set it do. Moving or unmarking that row leaves the owner's edge. */
  | {kind: 'twin'; index: number; target: number}
  | {kind: 'move'; block: Pick; under: Pick | null}
  | {kind: 'delete'; block: Pick}
  | {kind: 'undo'} | {kind: 'redo'}

const pickArb: fc.Arbitrary<Pick> = fc.record({
  from: fc.constantFrom('any' as const, 'field' as const, 'value' as const, 'value' as const), index: fc.nat(20),
})
const contentArb = fc.nat(CONTENTS.length - 1)
const setArb = (minLength: number) => fc.record({
  kind: fc.constant('set' as const),
  block: minLength > 0 ? pickArb
    : fc.oneof({weight: 4, arbitrary: pickArb}, {weight: 1, arbitrary: fc.record({
      from: fc.constant('target' as const), index: fc.nat(TARGETS.length - 1),
    })}),
  property: fc.nat(PROPERTIES.length - 1),
  targets: fc.array(fc.nat(TARGETS.length - 1), {minLength, maxLength: 3}),
})
const opArb: fc.Arbitrary<Op> = fc.oneof(
  {weight: 2, arbitrary: setArb(0)},
  {weight: 2, arbitrary: fc.record({kind: fc.constant('create' as const), under: pickArb, content: contentArb})},
  {weight: 4, arbitrary: fc.record({kind: fc.constant('edit' as const), block: pickArb, content: contentArb})},
  {weight: 3, arbitrary: fc.record({kind: fc.constant('respell' as const), block: pickArb})},
  {weight: 2, arbitrary: fc.record({
    kind: fc.constant('twin' as const), index: fc.nat(20), target: fc.nat(TARGETS.length - 1),
  })},
  {weight: 3, arbitrary: fc.record({
    kind: fc.constant('move' as const), block: pickArb, under: fc.option(pickArb, {freq: 4}),
  })},
  {weight: 1, arbitrary: fc.record({kind: fc.constant('delete' as const), block: pickArb})},
  {weight: 1, arbitrary: fc.constantFrom({kind: 'undo' as const}, {kind: 'redo' as const})},
)
const caseArb = fc.tuple(setArb(1), fc.array(opArb, {minLength: 1, maxLength: 12}))
  .map(([first, ops]): Op[] => [first, ...ops])

// ─── the hiding rule, over raw rows ───────────────────────────────────

interface Row {
  id: string
  parent_id: string | null
  content: string
  reference_target_id: string | null
  is_field_form: number
  created_at: number
}
interface Edge { source_id: string; target_id: string; source_field: string }

/** A block is a source of `target` by any edge that is neither excluded nor
 *  the repeat of its property's own edge: a value row, spelled canonically,
 *  whose field's owner points at `target` through that same property. */
const expectedSources = (rows: ReadonlyMap<string, Row>, edges: readonly Edge[], target: string): string[] => {
  const incoming = edges.filter(edge => edge.target_id === target && edge.source_id !== target && rows.has(edge.source_id))
  const excludedFields = new Set(PROPERTIES.filter(property => property.excluded).map(property => property.seed.name))
  const alias = ALIASES[TARGETS.indexOf(target as typeof TARGETS[number])]
  const repeatsOwner = (source: Row): boolean => {
    const field = source.parent_id === null ? undefined : rows.get(source.parent_id)
    const property = field?.is_field_form ? byDefinition.get(field.reference_target_id ?? '') : undefined
    if (!property) return false
    const canonical = source.content === `((${target}))` || (property.day && source.content === `[[${alias}]]`)
    return canonical && incoming.some(edge => edge.source_id === field!.parent_id && edge.source_field === property.seed.name)
  }
  const sources = new Set(incoming
    .filter(edge => edge.source_field === '' ? !repeatsOwner(rows.get(edge.source_id)!) : !excludedFields.has(edge.source_field))
    .map(edge => edge.source_id))
  return [...sources].toSorted((a, b) =>
    rows.get(b)!.created_at - rows.get(a)!.created_at || (a < b ? -1 : 1))
}

/** Shapes the properties depend on reaching, counted over the run. */
const reached = {
  /** A value row spelled as a wikilink was hidden. */
  hiddenWikilink: 0,
  /** An op changed a target's sources without adding or removing an edge. */
  presentationOnly: 0,
}

describe('fuzz: mounted backlinks', () => {
  let sharedDb: TestDb
  const guard = statefulFuzzGuard()
  beforeAll(async () => { sharedDb = await createTestDb() })
  afterAll(async () => { await sharedDb.cleanup() })

  const runCase = async (ops: Op[]): Promise<void> => {
    const {db} = sharedDb
    await resetTestDb(db)
    await db.execute(
      `INSERT INTO workspaces (id, name, owner_user_id, create_time, update_time, encryption_mode, properties_migration)
       VALUES (?, 'test ws', ?, 1, 1, 'none', 'children')`, [WS, USER.id])
    let ids = 0
    const newId = () => `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`
    const {repo} = createTestRepo({
      db, user: USER, newId,
      extensions: [
        referencesDataExtension, backlinksDataExtension,
        SEEDS.map(property => definitionSeedsFacet.of(property, {source: 'test'})),
        PROPERTIES.filter(property => property.excluded).map(property =>
          backlinkEdgeExclusionsFacet.of({kind: 'field', field: property.seed.name}, {source: 'test'})),
      ],
    })
    const unsubscribes: (() => void)[] = []
    try {
      repo.setActiveWorkspaceId(WS)
      await vi.waitFor(() => expect(repo.propertySchemas.has(SEEDS.at(-1)!.name)).toBe(true))
      await materializePropertySeeds(repo, WS, SEEDS)
      await repo.tx(tx => tx.createMany([
        {id: OWNER, workspaceId: WS, parentId: null, orderKey: 'a0', content: 'Owner'},
        ...TARGETS.map((id, i) => ({
          id, workspaceId: WS, parentId: null, orderKey: `a${i + 1}`, content: ALIASES[i]!,
          properties: {[aliasesProp.name]: [ALIASES[i]!]},
        })),
      ]), scope)
      await repo.awaitProcessors()
      repo.undoManager.clear()

      const read = async () => ({
        rows: new Map((await db.getAll<Row>('SELECT * FROM blocks WHERE deleted = 0 AND workspace_id = ?', [WS]))
          .map(row => [row.id, row])),
        edges: await db.getAll<Edge>(
          'SELECT source_id, target_id, source_field FROM block_references ORDER BY source_id, target_id, source_field'),
      })
      /** The blocks ops may edit: OWNER's outline and what was moved to the
       *  root, never the targets or the property definitions. */
      const editable = (rows: ReadonlyMap<string, Row>): Row[] => {
        const fixed = new Set<string>([...TARGETS, ...DEFINITIONS])
        const isOurs = (row: Row): boolean => {
          if (fixed.has(row.id)) return false
          if (row.parent_id === null) return row.id === OWNER || row.id.startsWith('00000000-')
          return isOurs(rows.get(row.parent_id)!)
        }
        return [...rows.values()].filter(isOurs).toSorted((a, b) => a.id < b.id ? -1 : 1)
      }

      const mounted = TARGETS.map(id => ({
        id,
        list: repo.query['backlinks.forBlock']({workspaceId: WS, id}),
        count: repo.query['backlinks.countForBlock']({workspaceId: WS, id}),
      }))
      for (const {list, count} of mounted) unsubscribes.push(list.subscribe(() => {}), count.subscribe(() => {}))
      await Promise.all(mounted.flatMap(({list, count}) => [list.load(), count.load()]))
      const edgesRead = edgePredicate(repo, 'mentions')
      let previous = {edges: '', sources: ''}

      for (const op of ops) {
        const {rows} = await read()
        const blocks = editable(rows)
        const choose = ({from, index}: Pick): string => {
          const pool = blocks.filter(row => from === 'any'
            || (from === 'field' ? row.is_field_form : row.parent_id !== null && rows.get(row.parent_id)!.is_field_form))
          return (pool.length > 0 ? pool : [rows.get(OWNER)!])[index % (pool.length || 1)]!.id
        }
        const isBelow = (id: string | null, ancestor: string): boolean =>
          id !== null && (id === ancestor || isBelow(rows.get(id)!.parent_id, ancestor))
        switch (op.kind) {
          case 'set': {
            const property = PROPERTIES[op.property]!
            const targets = op.targets.map(i => TARGETS[i]!)
            await repo.tx(tx => tx.setProperty(
              op.block.from === 'target' ? TARGETS[op.block.index]! : choose(op.block),
              property.seed as never, (property.list ? targets : targets[0]) as never,
            ), scope)
            break
          }
          case 'create':
            await repo.tx(tx => tx.create({
              id: newId(), workspaceId: WS, parentId: choose(op.under), orderKey: `m${ids}`, content: CONTENTS[op.content]!,
            }), scope)
            break
          case 'edit':
            await repo.tx(tx => tx.update(choose(op.block), {content: CONTENTS[op.content]!}), scope)
            break
          case 'respell': {
            const id = choose(op.block)
            const spellings = [
              ...TARGETS.map((target, i) => [`((${target}))`, `[[${ALIASES[i]}]]`]),
              ...DEFINITIONS.map(definition => [`::((${definition}))`, `((${definition}))`]),
            ]
            const {content} = rows.get(id)!
            const other = spellings.find(pair => pair.includes(content))?.find(spelling => spelling !== content)
            if (!other) continue
            await repo.tx(tx => tx.update(id, {content: other}), scope)
            break
          }
          case 'twin': {
            const field = rows.get(choose({from: 'field', index: op.index}))!
            if (!field.is_field_form) continue
            const twin = newId()
            await repo.tx(tx => tx.createMany([
              {id: twin, workspaceId: WS, parentId: field.parent_id, orderKey: `m${ids}`, content: field.content},
              {id: newId(), workspaceId: WS, parentId: twin, orderKey: 'a0', content: `((${TARGETS[op.target]}))`},
            ]), scope)
            break
          }
          case 'move': {
            const id = choose(op.block)
            const parentId = op.under && choose(op.under)
            if (id === OWNER || isBelow(parentId, id)) continue
            await repo.tx(tx => tx.move(id, {parentId, orderKey: `m${++ids}`}), scope)
            break
          }
          case 'delete': {
            const id = choose(op.block)
            if (id === OWNER) continue
            await repo.mutate.delete({id})
            break
          }
          case 'undo':
            await repo.undo()
            break
          case 'redo':
            await repo.redo()
            break
        }
        await repo.awaitProcessors()
        await repo.awaitReprojections()

        const now = await read()
        const batcher = new BacklinkSourceBatcher(db)
        const fresh = await Promise.all(TARGETS.map(async id => ({
          id,
          list: (await batcher.request(WS, id, 'ids', edgesRead)).answer,
          count: (await batcher.request(WS, id, 'count', edgesRead)).answer,
        })))
        expect(fresh).toEqual(TARGETS.map(id => {
          const list = expectedSources(now.rows, now.edges, id)
          return {id, list, count: list.length}
        }))
        await vi.waitFor(() => {
          expect(mounted.map(({id, list, count}) => ({id, list: list.peek(), count: count.peek()}))).toEqual(fresh)
        }, {timeout: 2_000, interval: 2})

        const current = {edges: JSON.stringify(now.edges), sources: JSON.stringify(fresh)}
        if (current.edges === previous.edges && current.sources !== previous.sources) reached.presentationOnly++
        previous = current
        for (const [i, id] of TARGETS.entries()) {
          if ([...now.rows.values()].some(row => row.content === `[[${ALIASES[i]}]]` && !fresh[i]!.list.includes(row.id)
            && now.edges.some(edge => edge.source_id === row.id && edge.target_id === id))) reached.hiddenWikilink++
        }
      }
    } finally {
      for (const unsubscribe of unsubscribes) unsubscribe()
      await releaseTestRepos([repo])
    }
  }

  it('settle to a fresh read, which follows the hiding rule', async () => {
    await fc.assert(
      fc.asyncProperty(caseArb, fc.integer({min: 1, max: 2 ** 31 - 2}), (ops, seed) =>
        guard.run(seed, () => runCase(ops))),
      fuzzParams(16),
    )
    if (isSmokeTier()) expect(Object.entries(reached).filter(([, times]) => times === 0)).toEqual([])
  }, fuzzTestTimeout())
})

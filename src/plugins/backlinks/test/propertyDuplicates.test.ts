// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChangeScope, seedProperty } from '@/data/api'
import { materializePropertySeeds, propertyDefinitionBlockId } from '@/data/definitionSeeds'
import { definitionSeedsFacet } from '@/data/facets'
import { BLOCKS_SYNCED_RAW_TABLE, blockToSyncedRowParams } from '@/data/blockSchema'
import { keysBetween } from '@/data/orderKey'
import { aliasesProp } from '@/data/properties'
import type { Repo } from '@/data/repo'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { groupedBacklinksDataExtension } from '@/plugins/grouped-backlinks/dataExtension.ts'
import { referencesDataExtension } from '@/plugins/references/dataExtension.ts'
import { backlinksDataExtension } from '../dataExtension.ts'
import { backlinkEdgeExclusionsFacet, edgePredicate } from '../edgeExclusions.ts'
import { BacklinkSourceBatcher } from '../sourceBatch.ts'

const WS = 'ws-backlink-properties'
const USER = {id: 'test-user'}
const OWNER = 'owner'
const TARGET = '22222222-2222-4222-8222-222222222222'
const OTHER_TARGET = '33333333-3333-4333-8333-333333333333'
const targetRef = `((${TARGET}))`

const related = seedProperty({
  seedKey: 'test:backlinks/property/related', revision: 1, name: 'backlinks-test:related',
  preset: 'ref', changeScope: ChangeScope.BlockDefault,
})
const members = seedProperty({
  seedKey: 'test:backlinks/property/members', revision: 1, name: 'backlinks-test:members',
  preset: 'refList', changeScope: ChangeScope.BlockDefault,
})
const description = seedProperty({
  seedKey: 'test:backlinks/property/description', revision: 1, name: 'backlinks-test:description',
  preset: 'string', changeScope: ChangeScope.BlockDefault,
})
const day = seedProperty({
  seedKey: 'test:backlinks/property/day', revision: 1, name: 'backlinks-test:day',
  preset: 'optional-ref', config: {targetTypes: ['daily-note']}, changeScope: ChangeScope.BlockDefault,
})
/** A property whose edges another surface owns, declared through the facet. */
const watches = seedProperty({
  seedKey: 'test:backlinks/property/watches', revision: 1, name: 'backlinks-test:watches',
  preset: 'refList', changeScope: ChangeScope.BlockDefault,
})
const watchedDay = seedProperty({
  seedKey: 'test:backlinks/property/watched-day', revision: 1, name: 'backlinks-test:watched-day',
  preset: 'optional-ref', config: {targetTypes: ['daily-note']}, changeScope: ChangeScope.BlockDefault,
})
const excluded = [watches, watchedDay]
const seeds = [related, members, description, day, ...excluded]

const scope = {scope: ChangeScope.BlockDefault}
const args = {workspaceId: WS, id: TARGET}
let sharedDb: TestDb
let repo: Repo
beforeAll(async () => { sharedDb = await createTestDb() })
afterAll(async () => { await sharedDb.cleanup() })
beforeEach(async () => {
  await resetTestDb(sharedDb.db)
  await sharedDb.db.execute(
    `INSERT INTO workspaces (id, name, owner_user_id, create_time, update_time,
       encryption_mode, wk_canary, properties_migration)
     VALUES (?, 'test ws', ?, 1, 1, 'none', NULL, 'children')`, [WS, USER.id])
  repo = createTestRepo({
    db: sharedDb.db,
    user: USER,
    extensions: [
      referencesDataExtension, backlinksDataExtension, groupedBacklinksDataExtension,
      seeds.map(seed => definitionSeedsFacet.of(seed, {source: 'test'})),
      excluded.map(({name}) => backlinkEdgeExclusionsFacet.of({kind: 'field', field: name}, {source: 'test'})),
    ],
  }).repo
  repo.setActiveWorkspaceId(WS)
  await vi.waitFor(() => expect(repo.propertySchemas.has(description.name)).toBe(true))
  await materializePropertySeeds(repo, WS, seeds)
  await repo.tx(tx => tx.createMany([
    {id: OWNER, workspaceId: WS, parentId: null, orderKey: 'a0', content: 'Owner'},
    {id: TARGET, workspaceId: WS, parentId: null, orderKey: 'a1', content: 'Target'},
    {id: OTHER_TARGET, workspaceId: WS, parentId: null, orderKey: 'a2', content: 'Other target'},
  ]), scope)
})

const fieldFor = async (seedKey: string): Promise<string> => {
  const children = await repo.query.children({id: OWNER, propertyChildren: 'all'}).load()
  const field = children.find(row => row.referenceTargetId === propertyDefinitionBlockId(WS, seedKey))
  expect(field?.isFieldForm).toBe(true)
  return field!.id
}

/** Raw read: a mounted children handle would count in the invalidation counter. */
const rawFieldOf = (parentId: string) => sharedDb.db.getOptional<{id: string; deleted: number}>(
  'SELECT id, deleted FROM blocks WHERE parent_id = ? AND is_field_form = 1', [parentId])
const childIds = (id: string) => repo.query.childIds({id, propertyChildren: 'all'}).load()
const mentions = (id = TARGET) => repo.query['backlinks.forBlock']({workspaceId: WS, id}).load()
const rawMentions = () => repo.query['backlinks.forBlock']({...args, rawSources: true}).load()
const targetEdges = () => sharedDb.db.getAll<{source_id: string; source_field: string}>(
  `SELECT source_id, source_field FROM block_references
   WHERE workspace_id = ? AND target_id = ? ORDER BY source_id, source_field`,
  [WS, TARGET],
)

describe('property value backlinks', () => {
  it('shows the owner’s scalar reference in flat and grouped backlinks while keeping the raw value edge', async () => {
    await repo.tx(tx => tx.setProperty(OWNER, related, TARGET), scope)
    await repo.awaitProcessors()
    const field = await fieldFor(related.seedKey)
    const [value] = await childIds(field)

    expect(await rawMentions()).toEqual([value, OWNER])
    expect(await targetEdges()).toEqual([
      {source_id: value, source_field: ''},
      {source_id: OWNER, source_field: related.name},
    ])
    expect(await mentions(propertyDefinitionBlockId(WS, related.seedKey))).toEqual([field])

    expect(await mentions()).toEqual([OWNER])
    expect(await repo.query['backlinks.countForBlock'](args).load()).toBe(1)
    expect(await repo.query['backlinks.forBlock']({
      ...args, filter: {include: [{scope: 'ancestor', id: OWNER}]},
    }).load()).toEqual([OWNER])
    const grouped = await repo.query['groupedBacklinks.forBlock'](args).load()
    expect(grouped.total).toBe(1)
    expect(grouped.groups).toMatchObject([{groupId: `field:${related.name}`, sourceIds: [OWNER]}])
  })

  it('keeps prose, named links and notes nested beneath a duplicate value', async () => {
    await repo.tx(async tx => {
      await tx.setProperty(TARGET, aliasesProp, ['Sample target'])
      await tx.setProperty(OWNER, related, TARGET)
      await tx.setProperty(OWNER, description, `See ${targetRef}`)
    }, scope)
    const field = await fieldFor(related.seedKey)
    const [value] = await childIds(field)
    const [textValue] = await childIds(await fieldFor(description.seedKey))
    await repo.tx(tx => tx.createMany([
      {id: 'nested', workspaceId: WS, parentId: value!, orderKey: 'a0', content: targetRef},
      {id: 'prose', workspaceId: WS, parentId: field, orderKey: 'z1', content: `See ${targetRef}`},
      {id: 'alias', workspaceId: WS, parentId: field, orderKey: 'z2', content: '[[Sample target]]'},
    ]), scope)
    await repo.awaitProcessors()

    expect((await repo.load('alias'))?.referenceTargetId).toBe(TARGET)
    const visible = ['alias', textValue!, 'nested', OWNER, 'prose'].sort()
    expect((await rawMentions()).toSorted()).toEqual([...visible, value!].sort())
    expect((await mentions()).toSorted()).toEqual(visible)
    expect(await repo.query['backlinks.countForBlock'](args).load()).toBe(visible.length)
  })

  it('keeps a scalar peer for a target the owner projects from another field', async () => {
    await repo.tx(async tx => {
      await tx.setProperty(OWNER, related, OTHER_TARGET)
      await tx.setProperty(OWNER, members, [TARGET])
      await tx.create({id: 'peer', workspaceId: WS, parentId: null, orderKey: 'a4', content: targetRef})
    }, scope)
    await repo.awaitProcessors()
    const relatedField = await fieldFor(related.seedKey)
    const [member] = await childIds(await fieldFor(members.seedKey))

    // A second scalar value can arrive before the owner is reprojected.
    await sharedDb.db.writeTransaction(async tx => {
      await tx.execute('UPDATE blocks SET parent_id = ?, order_key = ? WHERE id = ?',
        [relatedField, 'zz', 'peer'])
    })

    expect((await rawMentions()).toSorted()).toEqual([member!, OWNER, 'peer'].sort())
    const [current, other] = await Promise.all([mentions(), mentions(OTHER_TARGET)])
    expect(current.toSorted()).toEqual([OWNER, 'peer'])
    expect(other).toEqual([OWNER])
  })

  it('keeps the value row when it has its own property reference to the target', async () => {
    await repo.tx(tx => tx.setProperty(OWNER, related, TARGET), scope)
    const [value] = await childIds(await fieldFor(related.seedKey))
    await repo.tx(tx => tx.setProperty(value!, members, [TARGET]), scope)
    await repo.awaitProcessors()

    expect(await targetEdges()).toEqual(expect.arrayContaining([
      {source_id: value, source_field: ''},
      {source_id: value, source_field: members.name},
    ]))
    expect((await mentions()).toSorted()).toEqual([value!, OWNER].sort())
    expect(await repo.query['backlinks.countForBlock'](args).load()).toBe(2)
  })

  it('updates mounted flat backlinks and badge count when a list member moves out', async () => {
    await repo.tx(tx => tx.setProperty(OWNER, members, [TARGET, TARGET]), scope)
    await repo.awaitProcessors()
    const [kept, moved] = await childIds(await fieldFor(members.seedKey))
    expect(kept).toBeDefined()
    expect(moved).toBeDefined()
    const before = await targetEdges()
    expect(before).toHaveLength(3)

    const list = repo.query['backlinks.forBlock'](args)
    const count = repo.query['backlinks.countForBlock'](args)
    const unsubscribeList = list.subscribe(() => {})
    const unsubscribeCount = count.subscribe(() => {})
    try {
      await vi.waitFor(() => {
        expect(list.peek()).toEqual([OWNER])
        expect(count.peek()).toBe(1)
      })
      await repo.tx(tx => tx.move(moved!, {parentId: null, orderKey: 'a4'}), scope)
      await repo.awaitProcessors()
      expect(await targetEdges()).toEqual(before)
      await vi.waitFor(() => {
        expect(list.peek()).toEqual([moved, OWNER])
        expect(count.peek()).toBe(2)
      })
    } finally {
      unsubscribeList()
      unsubscribeCount()
    }
  })

  it('deduplicates a day wikilink until the value is moved out of its field', async () => {
    await repo.tx(async tx => {
      await tx.setProperty(TARGET, aliasesProp, ['Sample target'])
      await tx.setProperty(OWNER, day, TARGET)
    }, scope)
    const field = await fieldFor(day.seedKey)
    const [legacyValue] = await childIds(field)
    await repo.tx(tx => tx.create({
      id: 'named-day', workspaceId: WS, parentId: field, orderKey: 'z1', content: '[[Sample target]]',
    }), scope)
    await repo.awaitProcessors()
    expect((await repo.load('named-day'))?.referenceTargetId).toBe(TARGET)
    expect((await rawMentions()).toSorted()).toEqual([legacyValue!, 'named-day', OWNER].sort())
    const before = await targetEdges()

    const list = repo.query['backlinks.forBlock'](args)
    const count = repo.query['backlinks.countForBlock'](args)
    const unsubscribeList = list.subscribe(() => {})
    const unsubscribeCount = count.subscribe(() => {})
    try {
      await vi.waitFor(() => {
        expect(list.peek()).toEqual([OWNER])
        expect(count.peek()).toBe(1)
      })
      await repo.tx(tx => tx.move('named-day', {parentId: null, orderKey: 'a4'}), scope)
      await repo.awaitProcessors()
      expect(await targetEdges()).toEqual(before)
      await vi.waitFor(() => {
        expect(list.peek()).toEqual(['named-day', OWNER])
        expect(count.peek()).toBe(2)
      })
    } finally {
      unsubscribeList()
      unsubscribeCount()
    }
  })

  it.each([
    {field: 'a day field', property: day, expected: 1},
    {field: 'an excluded day field', property: watchedDay, expected: 0},
  ])('keeps a mounted badge right when a value of $field is respelled as a wikilink', async ({property, expected}) => {
    await repo.tx(async tx => {
      await tx.setProperty(TARGET, aliasesProp, ['Sample target'])
      await tx.setProperty(OWNER, property, TARGET)
    }, scope)
    await repo.awaitProcessors()
    const [value] = await childIds(await fieldFor(property.seedKey))
    const count = repo.query['backlinks.countForBlock'](args)
    const unsubscribe = count.subscribe(() => {})
    try {
      await vi.waitFor(() => expect(count.peek()).toBe(expected))
      await repo.tx(tx => tx.update(value!, {content: '[[Sample target]]'}), scope)
      await repo.awaitProcessors()
      expect((await repo.load(value!))?.references).toEqual([{id: TARGET, alias: 'Sample target'}])
      await vi.waitFor(() => expect(count.peek()).toBe(expected))
    } finally {
      unsubscribe()
    }
  })

  it.each(['moves to the root', 'becomes an ordinary block', 'is deleted'] as const)(
    'shows the former value when its field %s', async edit => {
      await repo.tx(tx => tx.setProperty(OWNER, related, TARGET), scope)
      const definition = propertyDefinitionBlockId(WS, related.seedKey)
      await repo.tx(tx => tx.createMany([
        {id: 'second-field', workspaceId: WS, parentId: OWNER, orderKey: 'zz', content: `::((${definition}))`},
        {id: 'second-value', workspaceId: WS, parentId: 'second-field', orderKey: 'a0', content: targetRef},
      ]), scope)
      await repo.awaitProcessors()
      const before = await targetEdges()
      expect(before).toHaveLength(3)

      const list = repo.query['backlinks.forBlock'](args)
      const unsubscribe = list.subscribe(() => {})
      try {
        await vi.waitFor(() => expect(list.peek()).toEqual([OWNER]))
        await repo.tx(tx => edit === 'moves to the root'
          ? tx.move('second-field', {parentId: null, orderKey: 'a4'})
          : edit === 'is deleted'
            ? tx.delete('second-field')
            : tx.update('second-field', {content: `((${definition}))`}), scope)
        await repo.awaitProcessors()

        expect(await targetEdges()).toEqual(before)
        await vi.waitFor(() => expect(list.peek()).toEqual(['second-value', OWNER]))
      } finally {
        unsubscribe()
      }
    },
  )
})

describe('values of a property excluded from backlinks', () => {
  /** The list and the badge, which must agree. */
  const expectMentions = async (expected: string[]) => {
    expect((await mentions()).toSorted()).toEqual(expected.toSorted())
    expect(await repo.query['backlinks.countForBlock'](args).load()).toBe(expected.length)
  }

  it('leaves out the owner and its values, keeping both edges in the index', async () => {
    await repo.tx(tx => tx.setProperty(OWNER, watches, [TARGET, OTHER_TARGET]), scope)
    await repo.awaitProcessors()
    const [value] = await childIds(await fieldFor(watches.seedKey))
    expect(await targetEdges()).toEqual([
      {source_id: value, source_field: ''},
      {source_id: OWNER, source_field: watches.name},
    ])

    await expectMentions([])
    expect(await mentions(OTHER_TARGET)).toEqual([])
    expect((await repo.query['groupedBacklinks.forBlock'](args).load()).total).toBe(0)
    expect((await rawMentions()).toSorted()).toEqual([value!, OWNER].sort())
  })

  it('leaves out a day value spelled as a wikilink', async () => {
    await repo.tx(async tx => {
      await tx.setProperty(TARGET, aliasesProp, ['Sample target'])
      await tx.setProperty(OWNER, watchedDay, TARGET)
    }, scope)
    const field = await fieldFor(watchedDay.seedKey)
    await repo.tx(tx => tx.create({
      id: 'named-day', workspaceId: WS, parentId: field, orderKey: 'z1', content: '[[Sample target]]',
    }), scope)
    await repo.awaitProcessors()
    expect((await repo.load('named-day'))?.referenceTargetId).toBe(TARGET)
    await expectMentions([])
  })

  it('keeps notes below a value, and the same block’s other references', async () => {
    await repo.tx(async tx => {
      await tx.setProperty(OWNER, watches, [TARGET])
      await tx.setProperty(OWNER, related, TARGET)
    }, scope)
    const field = await fieldFor(watches.seedKey)
    const [value] = await childIds(field)
    await repo.tx(tx => tx.createMany([
      {id: 'nested', workspaceId: WS, parentId: value!, orderKey: 'a0', content: targetRef},
      {id: 'prose', workspaceId: WS, parentId: field, orderKey: 'z1', content: `See ${targetRef}`},
    ]), scope)
    await repo.awaitProcessors()
    await expectMentions(['nested', OWNER, 'prose'])
  })

  it('shows a former value to mounted backlinks once it is moved out of the property', async () => {
    await repo.tx(tx => tx.setProperty(OWNER, watches, [TARGET]), scope)
    await repo.awaitProcessors()
    const [value] = await childIds(await fieldFor(watches.seedKey))
    const list = repo.query['backlinks.forBlock'](args)
    const count = repo.query['backlinks.countForBlock'](args)
    const unsubscribes = [list.subscribe(() => {}), count.subscribe(() => {})]
    try {
      await vi.waitFor(() => {
        expect(list.peek()).toEqual([])
        expect(count.peek()).toBe(0)
      })
      await repo.tx(tx => tx.move(value!, {parentId: null, orderKey: 'a4'}), scope)
      await vi.waitFor(() => {
        expect(list.peek()).toEqual([value])
        expect(count.peek()).toBe(1)
      })
    } finally {
      unsubscribes.forEach(unsubscribe => unsubscribe())
    }
  })
})

// 0.06-0.45s per test measured at load average 16; the 101-owner test is the slowest.
describe('presentation invalidation', {timeout: 20_000}, () => {
  it('hides a value once its parent becomes a field', async () => {
    await repo.tx(tx => tx.setProperty(OWNER, related, TARGET), scope)
    const definition = propertyDefinitionBlockId(WS, related.seedKey)
    await repo.tx(tx => tx.createMany([
      {id: 'plain', workspaceId: WS, parentId: OWNER, orderKey: 'zz', content: 'notes'},
      {id: 'plain-value', workspaceId: WS, parentId: 'plain', orderKey: 'a0', content: targetRef},
    ]), scope)
    await repo.awaitProcessors()
    const before = await targetEdges()

    const list = repo.query['backlinks.forBlock'](args)
    const unsubscribe = list.subscribe(() => {})
    try {
      await vi.waitFor(() => expect(list.peek()?.toSorted()).toEqual(['plain-value', OWNER].sort()))
      await repo.tx(tx => tx.update('plain', {content: `::((${definition}))`}), scope)
      await repo.awaitProcessors()
      expect((await repo.load('plain'))?.isFieldForm).toBe(true)

      expect(await targetEdges()).toEqual(before)
      await vi.waitFor(() => expect(list.peek()).toEqual([OWNER]))
    } finally {
      unsubscribe()
    }
  })

  it('shows a hidden value once its definition is deleted', async () => {
    await repo.tx(tx => tx.setProperty(OWNER, related, TARGET), scope)
    await repo.awaitProcessors()
    const [value] = await childIds(await fieldFor(related.seedKey))
    const definition = (await repo.load(propertyDefinitionBlockId(WS, related.seedKey)))!
    await sharedDb.db.execute('DELETE FROM ps_crud')
    repo.startSyncObserver()

    const list = repo.query['backlinks.forBlock'](args)
    const unsubscribe = list.subscribe(() => {})
    try {
      await vi.waitFor(() => expect(list.peek()).toEqual([OWNER]))
      // A seed definition is code-owned locally; a deletion can still sync in.
      await sharedDb.db.execute(BLOCKS_SYNCED_RAW_TABLE.put.sql,
        blockToSyncedRowParams({...definition, deleted: true, updatedAt: definition.updatedAt + 1}))
      await repo.flushSyncObserver()
      await vi.waitFor(() => expect(list.peek()?.toSorted()).toEqual([value!, OWNER].sort()))
    } finally {
      unsubscribe()
    }
  })

  it('reads value parents only where a value can be hidden', async () => {
    await repo.tx(async tx => {
      await tx.setProperty(OWNER, related, TARGET)
      await tx.create({id: 'notes', workspaceId: WS, parentId: null, orderKey: 'a5', content: 'Notes'})
      await tx.create({id: 'prose', workspaceId: WS, parentId: 'notes', orderKey: 'a0', content: `See ${targetRef}`})
    }, scope)
    await repo.awaitProcessors()
    const field = await fieldFor(related.seedKey)
    const batcher = new BacklinkSourceBatcher(sharedDb.db)
    const [mentionEdges, fieldEdges] = await Promise.all([
      batcher.request(WS, TARGET, 'ids', edgePredicate(repo, 'mentions')),
      batcher.request(WS, TARGET, 'ids', edgePredicate(repo, {field: related.name})),
    ])
    expect(mentionEdges).toEqual({answer: ['prose', OWNER], valueParents: [field]})
    expect(fieldEdges).toEqual({answer: [OWNER], valueParents: []})
  })

  it('reports many value parents past the cap, reading one past it', async () => {
    await repo.tx(async tx => {
      for (const [i, owner] of [OWNER, 'second-owner', 'third-owner'].entries()) {
        if (owner !== OWNER) await tx.create({id: owner, workspaceId: WS, parentId: null, orderKey: `b${i}`, content: owner})
        await tx.setProperty(owner, related, TARGET)
      }
    }, scope)
    await repo.awaitProcessors()
    const rowsRead: number[] = []
    const db = {
      get: sharedDb.db.get.bind(sharedDb.db),
      getOptional: sharedDb.db.getOptional.bind(sharedDb.db),
      getAll: async <T>(sql: string, params?: unknown[]): Promise<T[]> => {
        const rows = await sharedDb.db.getAll<T>(sql, params)
        rowsRead.push(rows.length)
        return rows
      },
    }
    const request = (maxValueParents: number) => new BacklinkSourceBatcher(db, undefined, maxValueParents)
      .request(WS, TARGET, 'count', edgePredicate(repo, 'mentions'))

    expect((await request(3)).valueParents).toHaveLength(3)
    expect(await request(1)).toEqual({answer: 3, valueParents: 'many'})
    // The count row and two of the three parents.
    expect(rowsRead).toEqual([4, 3])
  })

  it('re-resolves a target past the cap when any field row changes', async () => {
    const owners = keysBetween(null, null, 101).map((orderKey, i) => ({id: `owner-${i}`, orderKey}))
    const definition = propertyDefinitionBlockId(WS, related.seedKey)
    await repo.tx(async tx => {
      await tx.setProperty(OWNER, related, TARGET)
      for (const {id, orderKey} of owners) {
        await tx.create({id, workspaceId: WS, parentId: OTHER_TARGET, orderKey, content: id})
        await tx.setProperty(id, related, TARGET)
      }
      await tx.createMany([
        {id: 'second-field', workspaceId: WS, parentId: OWNER, orderKey: 'zz', content: `::((${definition}))`},
        {id: 'second-value', workspaceId: WS, parentId: 'second-field', orderKey: 'a0', content: targetRef},
      ])
    }, scope)
    await repo.awaitProcessors()

    const count = repo.query['backlinks.countForBlock'](args)
    const unsubscribe = count.subscribe(() => {})
    try {
      await vi.waitFor(() => expect(count.peek()).toBe(owners.length + 1))
      await repo.tx(tx => tx.delete('second-field'), scope)
      await vi.waitFor(() => expect(count.peek()).toBe(owners.length + 2))
    } finally {
      unsubscribe()
    }
  })

  it.each(['created', 'deleted'] as const)('leaves a target alone when a field row under another target is %s', async change => {
    await repo.tx(async tx => {
      await tx.setProperty(OWNER, related, TARGET)
      await tx.create({id: 'other-owner', workspaceId: WS, parentId: null, orderKey: 'a5', content: 'Other owner'})
      if (change === 'deleted') await tx.setProperty('other-owner', related, OTHER_TARGET)
    }, scope)
    await repo.awaitProcessors()

    const count = repo.query['backlinks.countForBlock'](args)
    const unsubscribe = count.subscribe(() => {})
    try {
      await vi.waitFor(() => expect(count.peek()).toBe(1))
      // The counter, not a subscriber: a needless re-resolve to the same count
      // is deduped before it reaches one.
      const before = repo.handleStore.metrics.loaderInvalidations
      if (change === 'created') {
        await repo.tx(tx => tx.setProperty('other-owner', related, OTHER_TARGET), scope)
      } else {
        const {id} = (await rawFieldOf('other-owner'))!
        await repo.tx(tx => tx.delete(id), scope)
      }
      await repo.awaitProcessors()
      expect((await rawFieldOf('other-owner'))?.deleted).toBe(change === 'created' ? 0 : 1)
      expect(repo.handleStore.metrics.loaderInvalidations).toBe(before)

      // Liveness: the field row the target's value sits under still reaches it.
      const {id: ownField} = (await rawFieldOf(OWNER))!
      await repo.tx(tx => tx.delete(ownField), scope)
      expect(repo.handleStore.metrics.loaderInvalidations).toBeGreaterThan(before)
    } finally {
      unsubscribe()
    }
  })

  it('re-resolves when a synced field row lands after its value', async () => {
    await repo.tx(tx => tx.setProperty(OWNER, related, TARGET), scope)
    await repo.awaitProcessors()
    const field = (await repo.load(await fieldFor(related.seedKey)))!
    const [value] = await childIds(field.id)
    // A workspace drain applies rows in id order, so the value can land in an
    // earlier window than its field row.
    await sharedDb.db.writeTransaction(async tx => {
      await tx.execute('DELETE FROM blocks WHERE id = ?', [field.id])
      await tx.execute('DELETE FROM ps_crud')
    })
    repo.startSyncObserver()

    const list = repo.query['backlinks.forBlock'](args)
    const unsubscribe = list.subscribe(() => {})
    try {
      await vi.waitFor(() => expect(list.peek()?.toSorted()).toEqual([value!, OWNER].sort()))
      // Newer than the snapshot the raw DELETE left in the block cache, which
      // would otherwise reject the arrival.
      await sharedDb.db.execute(BLOCKS_SYNCED_RAW_TABLE.put.sql,
        blockToSyncedRowParams({...field, updatedAt: field.updatedAt + 1}))
      await repo.flushSyncObserver()
      expect((await repo.load(field.id))?.isFieldForm).toBe(true)
      await vi.waitFor(() => expect(list.peek()).toEqual([OWNER]))
    } finally {
      unsubscribe()
    }
  })
})

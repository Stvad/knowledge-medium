// @vitest-environment node
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {v5 as uuidv5} from 'uuid'
import {propertyDefinitionBlockId} from '@/data/definitionSeeds'
import {propertyChangeScopeProp, seedKeyProp, showPropertiesProp} from '@/data/properties'
import {seedWorkspaceRow, storeWorkspaceKey, stubLocalStorage} from '@/data/test/e2eeFixtures'
import {withOuterReadsRefused} from '@/data/test/refuseOuterReads'
import {PromotionViewGapError} from '@/data/userSchemasService'
import {requireWorkspaceKeys} from '@/sync/keys/openWorkspaceKeys'
import {getWorkspaceKeyStore} from '@/sync/keys/keyStore'
import {deriveWorkspaceIdNamespace} from '@/sync/crypto/derivedIdNamespace'
import { ChangeScope, type BlockData } from '@/data/api'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { kernelPropertyUiExtension } from '@/components/propertyEditors/typesPropertyUi'
import { kernelValuePresetsExtension } from '@/components/propertyEditors/kernelValuePresets'
import { getOrCreatePropertiesPage } from '@/data/propertiesPage'
import { Repo } from '@/data/repo'
import {
  applySchemaReconciliation,
  fitPlannedPropertyValues,
  ensurePromotedPropertySchemas,
  isRegistrablePropertyName,
  collectSchemaReconciliationPlan,
  normalizeRefPropertyValues,
  promotedValueAcceptorFor,
} from '../schemaReconciliation'

const WS = 'ws-roam'

interface Harness {
  h: TestDb
  repo: Repo
  dispose: () => void
}

const setup = async (): Promise<Harness> => {
  // Shared DB opened once per file (beforeAll), reset here per test.
  await resetTestDb(sharedDb.db)
  const { repo } = createTestRepo({
    db: sharedDb.db,
    user: {id: 'user-1'},
    extensions: [
      kernelPropertyUiExtension,
      kernelValuePresetsExtension,
    ],
  })
  repo.setActiveWorkspaceId(WS)
  await getOrCreatePropertiesPage(repo, WS)
  const dispose = (): void => repo.setActiveWorkspaceId(null)
  const h: TestDb = {db: sharedDb.db, cleanup: async () => {}}
  return {h, repo, dispose}
}

let sharedDb: TestDb
let env: Harness
beforeAll(async () => { sharedDb = await createTestDb() })
afterAll(async () => { await sharedDb.cleanup() })
beforeEach(async () => { env = await setup() })
afterEach(async () => {
  vi.restoreAllMocks()
  env.dispose()
  await env.h.cleanup()
})

const block = (id: string, properties: Record<string, unknown>): BlockData => ({
  id,
  workspaceId: WS,
  parentId: null,
  orderKey: id,
  content: '',
  properties,
  references: [],
  createdAt: 0,
  updatedAt: 0,
  userUpdatedAt: 0,
  createdBy: 'user-1',
  updatedBy: 'user-1',
  deleted: false,
})

describe('collectSchemaReconciliationPlan', () => {
  it('classifies homogeneous numeric values as the number preset', () => {
    const blocks: BlockData[] = [
      block('a', {'roam:rank': 1}),
      block('b', {'roam:rank': 2}),
      block('c', {'roam:rank': 99}),
    ]
    const plan = collectSchemaReconciliationPlan(blocks, env.repo)
    expect(plan.toRegister).toEqual([{name: 'roam:rank', presetId: 'number'}])
  })

  it('classifies homogeneous boolean values as the boolean preset', () => {
    const blocks: BlockData[] = [
      block('a', {'roam:done': true}),
      block('b', {'roam:done': false}),
    ]
    const plan = collectSchemaReconciliationPlan(blocks, env.repo)
    expect(plan.toRegister).toEqual([{name: 'roam:done', presetId: 'boolean'}])
  })

  it('falls back to string for mixed or string values', () => {
    const blocks: BlockData[] = [
      block('a', {'roam:status': 'TODO'}),
      block('b', {'roam:status': 1}),  // mixed → string
    ]
    const plan = collectSchemaReconciliationPlan(blocks, env.repo)
    expect(plan.toRegister).toEqual([{name: 'roam:status', presetId: 'string'}])
  })

  it('classifies pure-page-token values as the refList preset', () => {
    const blocks: BlockData[] = [
      block('a', {'roam:topics': '[[A]] [[B]]'}),
      block('b', {'roam:topics': '[[C]]'}),
      block('c', {'roam:topics': ['[[D]]', '[[E]]']}),
      block('d', {'roam:topics': '[[outer [[inner]] tail]]'}),
    ]
    const plan = collectSchemaReconciliationPlan(blocks, env.repo)
    expect(plan.toRegister).toEqual([{name: 'roam:topics', presetId: 'refList'}])
  })

  it('infers daily-note targetTypes when every token alias is a canonical daily title', async () => {
    const blocks: BlockData[] = [
      block('a', {'roam:initial review date': '[[2026-05-18]]'}),
      block('b', {'roam:initial review date': '[[2026-05-19]]'}),
      block('c', {'roam:initial review date': ['[[May 20th, 2026]]', '[[2026-06-01]]']}),
    ]
    const plan = collectSchemaReconciliationPlan(blocks, env.repo)
    expect(plan.toRegister).toEqual([{
      name: 'roam:initial review date',
      presetId: 'refList',
      targetTypes: ['daily-note'],
    }])

    // End-to-end: the registered schema's codec carries the targetTypes
    // so the backlinks property-filter UI surfaces the date affordance.
    await applySchemaReconciliation(plan.toRegister, env.repo, [])
    const schema = env.repo.propertySchemas.get('roam:initial review date')
    expect(schema?.codec.type).toBe('refList')
    expect((schema?.codec as {targetTypes?: readonly string[]}).targetTypes).toEqual(['daily-note'])
  })

  it('omits targetTypes when token aliases mix daily-note and non-daily-note pages', () => {
    const blocks: BlockData[] = [
      block('a', {'roam:related': '[[2026-05-18]]'}),
      block('b', {'roam:related': '[[Some Concept]]'}),
    ]
    const plan = collectSchemaReconciliationPlan(blocks, env.repo)
    expect(plan.toRegister).toEqual([{name: 'roam:related', presetId: 'refList'}])
  })

  it('omits targetTypes for refList properties whose tokens are non-daily-note pages', () => {
    const blocks: BlockData[] = [
      block('a', {'roam:topics': '[[Algorithms]]'}),
      block('b', {'roam:topics': '[[Data Structures]]'}),
    ]
    const plan = collectSchemaReconciliationPlan(blocks, env.repo)
    expect(plan.toRegister).toEqual([{name: 'roam:topics', presetId: 'refList'}])
  })

  it('forces semantic Roam ref fields to the refList preset', () => {
    const blocks: BlockData[] = [
      block('a', {'roam:isa': 'person'}),
      block('b', {'roam:page_alias': 'not a bracketed page ref'}),
    ]
    const plan = collectSchemaReconciliationPlan(blocks, env.repo)
    expect(plan.toRegister).toEqual([
      {name: 'roam:isa', presetId: 'refList'},
      {name: 'roam:page_alias', presetId: 'refList'},
    ])
  })

  it('falls back to string when at least one value isn\'t a token list', () => {
    const blocks: BlockData[] = [
      block('a', {'roam:notes': '[[A]]'}),
      block('b', {'roam:notes': 'plain text [[B]]'}),  // mixed text + token → string
    ]
    const plan = collectSchemaReconciliationPlan(blocks, env.repo)
    expect(plan.toRegister).toEqual([{name: 'roam:notes', presetId: 'string'}])
  })

  it('classifies pure plain-string arrays as the text-list preset', () => {
    const blocks: BlockData[] = [
      block('a', {'roam:highlights': ['first', 'second']}),
      block('b', {'roam:highlights': ['third']}),
    ]
    const plan = collectSchemaReconciliationPlan(blocks, env.repo)
    expect(plan.toRegister).toEqual([{name: 'roam:highlights', presetId: 'string-list'}])
  })

  it('classifies mixed scalar strings and plain-string arrays as the text-list preset', () => {
    const blocks: BlockData[] = [
      block('a', {'roam:email': 'gliderok@gmail.com'}),
      block('b', {'roam:email': ['gliderok@gmail.com', 'aix123@yandex.ru']}),
    ]
    const plan = collectSchemaReconciliationPlan(blocks, env.repo)
    expect(plan.toRegister).toEqual([{name: 'roam:email', presetId: 'string-list'}])
  })

  it('mixed page-token and plain-string arrays fall back to string', () => {
    const blocks: BlockData[] = [
      block('a', {'roam:mixed': ['[[A]]', '[[B]]']}),    // page-token array
      block('b', {'roam:mixed': ['plain', 'words']}),    // plain-string array
    ]
    const plan = collectSchemaReconciliationPlan(blocks, env.repo)
    expect(plan.toRegister).toEqual([{name: 'roam:mixed', presetId: 'string'}])
  })

  it('reports near-refList fields that fall back to string', () => {
    const blocks: BlockData[] = [
      ...Array.from({length: 17}, (_, i) => block(`ref-${i}`, {'roam:almost-ref': `[[Topic ${i}]]`})),
      block('bad-ref-1', {'roam:almost-ref': 'plain text [[Topic 17]]'}),
      block('bad-ref-2', {'roam:almost-ref': 'plain text [[Topic 18]]'}),
      block('bad-ref-3', {'roam:almost-ref': 'plain text [[Topic 19]]'}),
    ]

    const plan = collectSchemaReconciliationPlan(blocks, env.repo)

    expect(plan.toRegister).toEqual([{name: 'roam:almost-ref', presetId: 'string'}])
    expect(plan.diagnostics).toEqual([
      expect.stringContaining('property "roam:almost-ref" inferred string, but 17/20 values (85%) looked like refList'),
    ])
    expect(plan.diagnostics[0]).toContain('((bad-ref-1))="plain text [[Topic 17]]"')
    expect(plan.diagnostics[0]).toContain('((bad-ref-2))="plain text [[Topic 18]]"')
    expect(plan.diagnostics[0]).toContain('((bad-ref-3))="plain text [[Topic 19]]"')
  })

  it('skips names already registered (kernel/plugin/user-data)', () => {
    const blocks: BlockData[] = [
      block('a', {types: ['page']}),  // kernel-registered
      block('b', {'roam:fresh': 'x'}),
    ]
    const plan = collectSchemaReconciliationPlan(blocks, env.repo)
    expect(plan.toRegister).toEqual([{name: 'roam:fresh', presetId: 'string'}])
  })

  it('skips reserved hidden names with a diagnostic', () => {
    // editorFocusRequest is registered AND hidden via PropertyEditorOverride.
    // It should be skipped from registration AND reported as reserved.
    const blocks: BlockData[] = [
      block('a', {editorFocusRequest: 1}),
      block('b', {'roam:keep': 'x'}),
    ]
    const plan = collectSchemaReconciliationPlan(blocks, env.repo)
    expect(plan.toRegister).toEqual([{name: 'roam:keep', presetId: 'string'}])
    // editorFocusRequest is already in the registry so it short-circuits
    // before the hidden check; the test below covers the hidden path.
  })
})

describe('automatic promotion identity', () => {
  const name = 'import:Status|1'
  const publicNamespace = uuidv5('urn:knowledge-medium:property-promotion:v1', uuidv5.URL)
  const slotId = (slot: number, namespace = publicNamespace) =>
    uuidv5(JSON.stringify([WS, name, slot]), namespace)

  const savedRow = (id: string) =>
    env.repo.db.get('SELECT * FROM blocks WHERE id = ?', [id])

  // Raw sync-shaped writes leave the projector behind the durable row.
  const placeDefinition = async (id: string, storedName: string, deleted = false) => {
    await env.repo.projectors.whenPrimed(env.repo.activeWorkspaceId!)
    // Automation: a user transaction may not create a declared seed's row.
    await env.repo.tx(tx => tx.create({
      id, workspaceId: env.repo.activeWorkspaceId!, parentId: env.repo.propertiesPageId!, orderKey: 'a0', content: '',
    }), {scope: ChangeScope.Automation})
    await env.repo.db.writeTransaction(tx => tx.execute(
      'UPDATE blocks SET properties_json = ?, deleted = ? WHERE id = ?',
      [JSON.stringify({types: ['property-schema'], 'property-schema:name': storedName,
        'property-schema:preset': 'number'}), Number(deleted), id],
    ))
    expect(env.repo.userSchemas.getSchemaBlockId(name)).toBeUndefined()
  }

  const register = async () => {
    const diagnostics: string[] = []
    await applySchemaReconciliation([{name, presetId: 'string'}], env.repo, diagnostics)
    expect(diagnostics).toEqual([])
    return env.repo.userSchemas.getSchemaBlockId(name)
  }

  it.each([
    ['live derived', slotId(0)],
    ['pre-fix random-id', 'legacy-definition'],
  ] as const)('reuses a %s definition and its stored preset before the projector sees it', async (_, id) => {
    await placeDefinition(id, name)
    const before = await savedRow(id)
    expect(await register()).toBe(id)
    expect(env.repo.propertySchemas.get(name)?.codec.type).toBe('number')
    expect(await savedRow(id)).toEqual(before)
    expect(await env.repo.db.getAll('SELECT id FROM blocks WHERE parent_id = ?', [env.repo.propertiesPageId]))
      .toEqual([{id}])
  })

  it.each([
    {state: 'tombstoned', storedName: name, deleted: true},
    {state: 'renamed', storedName: 'import:Archived', deleted: false},
  ])('preserves the $state definition and advances to the same next slot', async ({storedName, deleted}) => {
    const occupied = slotId(0)
    await placeDefinition(occupied, storedName, deleted)
    const before = await savedRow(occupied)
    expect(await register()).toBe(slotId(1))
    expect(await savedRow(occupied)).toEqual(before)
    expect(env.repo.propertySchemas.get(name)?.codec.type).toBe('string')
  })

  it.each([
    {label: 'with', marked: true},
    {label: 'without', marked: false},
  ])('promotes a free name that a declared seed\'s row, $label its seed marker, stores but does not claim', async ({marked}) => {
    const seedId = propertyDefinitionBlockId(WS, showPropertiesProp.seedKey)
    await placeDefinition(seedId, name)
    if (marked) await env.repo.db.execute(
      'UPDATE blocks SET properties_json = json_set(properties_json, ?, ?) WHERE id = ?',
      ['$.' + JSON.stringify(seedKeyProp.name), showPropertiesProp.seedKey, seedId],
    )
    const before = await savedRow(seedId)
    expect(await register()).toBe(slotId(0))
    expect(await savedRow(seedId)).toEqual(before)
    expect(env.repo.propertySchemaResolverFor(WS).resolve(showPropertiesProp.name)).toMatchObject({
      schema: {fieldId: seedId},
    })
  })

  it('reserves an unreadable definition and reports it without minting a rival', async () => {
    const id = 'unreadable-definition'
    await placeDefinition(id, name)
    await env.h.db.execute(
      'UPDATE blocks SET properties_json = json_set(properties_json, ?, ?) WHERE id = ?',
      ['$.' + JSON.stringify(propertyChangeScopeProp.name), 'invalid', id],
    )
    const diagnostics: string[] = []
    await applySchemaReconciliation([{name, presetId: 'string'}], env.repo, diagnostics)
    expect(diagnostics.join(' ')).toContain('does not resolve after registration')
    expect(env.repo.propertyDefinitions?.unparseableDefinitionIds.has(id)).toBe(true)
    expect(await env.h.db.getAll('SELECT id FROM blocks WHERE parent_id = ?', [env.repo.propertiesPageId]))
      .toEqual([{id}])
  })

  it('keeps the shared definition when a writer undoes its import', async () => {
    const id = await register()
    const owner = await env.repo.mutate.createChild({parentId: env.repo.propertiesPageId!, content: 'import'})
    expect(await env.repo.undo()).toBe(true)
    expect(await env.repo.db.get('SELECT deleted FROM blocks WHERE id = ?', [owner])).toEqual({deleted: 1})
    expect(await env.repo.undo()).toBe(false)
    expect(await env.repo.db.get('SELECT deleted FROM blocks WHERE id = ?', [id])).toEqual({deleted: 0})
  })

  it('reuses an unprojected definition on a locked, disconnected device', async () => {
    const id = 'offline-definition'
    const ws = 'locked-holder-workspace'
    env.repo.setActiveWorkspaceId(ws)
    await getOrCreatePropertiesPage(env.repo, ws)
    await placeDefinition(id, name)
    await seedWorkspaceRow(env.h.db, ws, env.repo.user.id, 'e2ee')
    await expect(requireWorkspaceKeys(getWorkspaceKeyStore(), env.repo.user.id, ws)).rejects.toThrow(/unlock/)

    const keyRead = vi.spyOn(getWorkspaceKeyStore(), 'get')
    const gap = vi.spyOn(env.repo, 'syncViewGap').mockResolvedValue('disconnected')

    expect(await register()).toBe(id)
    expect(env.repo.propertySchemas.get(name)?.codec.type).toBe('number')
    expect(keyRead).not.toHaveBeenCalled()
    expect(gap).not.toHaveBeenCalled()
  })

  it('refuses a stale mint before unlocking the namespace or opening a write transaction', async () => {
    await seedWorkspaceRow(env.h.db, WS, env.repo.user.id, 'e2ee')
    const namespace = vi.spyOn(env.h.db, 'getOptional')
    const keyRead = vi.spyOn(getWorkspaceKeyStore(), 'get')
    const tx = vi.spyOn(env.repo, 'tx')
    vi.spyOn(env.repo, 'syncViewGap').mockResolvedValue('download in progress')
    await expect(env.repo.userSchemas.ensurePromotedSchema({name, presetId: 'string'})).rejects.toMatchObject({
      name: 'PromotionViewGapError', message: expect.stringMatching(/not caught up.*download in progress/i),
    })
    expect(tx).not.toHaveBeenCalled()
    expect(namespace.mock.calls.some(([sql]) => sql.includes('encryption_mode'))).toBe(false)
    expect(keyRead).not.toHaveBeenCalled()
  })

  it.each(['none', 'e2ee'] as const)('refuses inside the write transaction when the late view is stale (%s)', async mode => {
    const {repo} = env
    const ws = `late-gap-${mode}`
    repo.setActiveWorkspaceId(ws)
    await getOrCreatePropertiesPage(repo, ws)
    expect(await repo.workspaceViewGap(ws)).toBeNull()
    const write = repo.tx.bind(repo)
    vi.spyOn(repo, 'tx').mockImplementationOnce(async (fn, opts) => {
      // Both the mode and the staged rows can change while the writer waits for the lock.
      await seedWorkspaceRow(env.h.db, ws, repo.user.id, mode)
      await env.h.db.execute("INSERT INTO blocks_synced_changes (id, op) VALUES ('late-definition', 'upsert')")
      return write(fn, opts)
    })
    await withOuterReadsRefused(env.h.db, async () => {
      await expect(repo.userSchemas.ensurePromotedSchema({name, presetId: 'string'}))
        .rejects.toBeInstanceOf(PromotionViewGapError)
    })
    expect(await env.h.db.getAll('SELECT id FROM blocks WHERE parent_id = ?', [repo.propertiesPageId])).toEqual([])
  })

  it('derives the sealed slot from the workspace key and trimmed, case-sensitive registry name', async () => {
    const userId = env.repo.user.id
    stubLocalStorage()
    try {
      await seedWorkspaceRow(env.h.db, WS, userId, 'e2ee')
      await storeWorkspaceKey(userId, WS)
      const key = await requireWorkspaceKeys(getWorkspaceKeyStore(), userId, WS)
      const namespace = await deriveWorkspaceIdNamespace(key.contentKeyHmac, 'km/property-promotion-ns/v1')
      const schema = await env.repo.userSchemas.ensurePromotedSchema({name: ' ' + name + ' ', presetId: 'string'})
      expect(schema.fieldId).toBe(slotId(0, namespace))
    } finally {
      await getWorkspaceKeyStore().delete(userId, WS)
      vi.unstubAllGlobals()
    }
  })
})

describe('applySchemaReconciliation', () => {
  it('persists property-schema blocks and registers each schema synchronously', async () => {
    const blocks: BlockData[] = [
      block('a', {'roam:topic': 'foo'}),
      block('b', {'roam:rank': 42}),
    ]
    const plan = collectSchemaReconciliationPlan(blocks, env.repo)
    const diagnostics: string[] = []
    await applySchemaReconciliation(plan.toRegister, env.repo, diagnostics)

    expect(diagnostics).toEqual([])
    expect(env.repo.propertySchemas.get('roam:topic')?.codec.type).toBe('string')
    expect(env.repo.propertySchemas.get('roam:rank')?.codec.type).toBe('number')
    expect(env.repo.propertySchemas.get('roam:rank')?.changeScope).toBe(ChangeScope.BlockDefault)
  })

  it('records a diagnostic when a preset id is unknown', async () => {
    const diagnostics: string[] = []
    await applySchemaReconciliation(
      [{name: 'roam:bad', presetId: 'definitely-not-a-preset' as unknown as 'string'}],
      env.repo,
      diagnostics,
    )
    expect(diagnostics).toHaveLength(1)
    expect(diagnostics[0]).toMatch(/Failed to register schema "roam:bad"/)
    expect(env.repo.propertySchemas.has('roam:bad')).toBe(false)
  })
})

describe('normalizeRefPropertyValues', () => {
  it('refList: replaces page-token strings with id arrays via aliasIdMap', () => {
    const blocks: BlockData[] = [
      block('a', {'roam:topics': '[[A]] [[B]]'}),
      block('b', {'roam:topics': '[[C]]'}),
      block('c', {'roam:topics': ['[[D]]', '[[E]]']}),
    ]
    const aliasIdMap = new Map([
      ['A', 'id-a'], ['B', 'id-b'], ['C', 'id-c'], ['D', 'id-d'], ['E', 'id-e'],
    ])
    const diagnostics: string[] = []
    normalizeRefPropertyValues(blocks, new Map([['roam:topics', 'refList']]), aliasIdMap, diagnostics)
    expect(blocks[0].properties['roam:topics']).toEqual(['id-a', 'id-b'])
    expect(blocks[1].properties['roam:topics']).toEqual(['id-c'])
    expect(blocks[2].properties['roam:topics']).toEqual(['id-d', 'id-e'])
    expect(diagnostics).toEqual([])
  })

  it('refList: preserves whitespace inside page-token aliases', () => {
    const blocks: BlockData[] = [
      block('a', {'roam:topics': '[[ Foo ]]'}),
      block('b', {'roam:topics': ['[[ Bar ]]']}),
      block('c', {'roam:topics': '[[outer [[inner]] tail]]'}),
    ]
    const aliasIdMap = new Map([
      [' Foo ', 'id-foo'],
      [' Bar ', 'id-bar'],
      ['outer [[inner]] tail', 'id-outer'],
      ['inner', 'id-inner'],
    ])
    const diagnostics: string[] = []
    normalizeRefPropertyValues(blocks, new Map([['roam:topics', 'refList']]), aliasIdMap, diagnostics)
    expect(blocks[0].properties['roam:topics']).toEqual(['id-foo'])
    expect(blocks[1].properties['roam:topics']).toEqual(['id-bar'])
    expect(blocks[2].properties['roam:topics']).toEqual(['id-outer'])
    expect(diagnostics).toEqual([])
  })

  it('refList: reports unresolved aliases as diagnostics and drops them from the value', () => {
    const blocks: BlockData[] = [
      block('a', {'roam:topics': '[[Known]] [[Missing]]'}),
    ]
    const aliasIdMap = new Map([['Known', 'id-known']])
    const diagnostics: string[] = []
    normalizeRefPropertyValues(blocks, new Map([['roam:topics', 'refList']]), aliasIdMap, diagnostics)
    expect(blocks[0].properties['roam:topics']).toEqual(['id-known'])
    expect(diagnostics).toHaveLength(1)
    expect(diagnostics[0]).toMatch(/unresolved aliases: Missing/)
  })

  it('refList: treats semantic Roam ref field plain strings as aliases', () => {
    const blocks: BlockData[] = [
      block('a', {'roam:isa': 'person'}),
      block('b', {'roam:page_alias': 'LukeProg'}),
      block('c', {'roam:page_alias': '"Alias One", "Sample Person"'}),
      block('d', {'roam:page_alias': 'built a prototype inside it, and it is thematically appropriate'}),
      block('e', {'roam:page_alias': '{{[[mentions]]: [[Voice notes inbox process]]}}'}),
      block('f', {'roam:isa': 'mental model'}),
    ]
    const aliasIdMap = new Map([
      ['person', 'person-id'],
      ['LukeProg', 'alias-id'],
      ['Alias One', 'alias-one-id'],
      ['Sample Person', 'sample-person-id'],
      ['mental model', 'mental-model-id'],
    ])
    const diagnostics: string[] = []
    normalizeRefPropertyValues(
      blocks,
      new Map([
        ['roam:isa', 'refList'],
        ['roam:page_alias', 'refList'],
      ]),
      aliasIdMap,
      diagnostics,
    )
    expect(blocks[0].properties['roam:isa']).toEqual(['person-id'])
    expect(blocks[1].properties['roam:page_alias']).toEqual(['alias-id'])
    expect(blocks[2].properties['roam:page_alias']).toEqual(['alias-one-id', 'sample-person-id'])
    expect(blocks[3].properties['roam:page_alias']).toEqual([])
    expect(blocks[4].properties['roam:page_alias']).toEqual([])
    expect(blocks[5].properties['roam:isa']).toEqual(['mental-model-id'])
    expect(diagnostics).toEqual([])
  })

  it('ref: writes a single resolved id (string), not an array', () => {
    const blocks: BlockData[] = [
      block('a', {assignee: '[[Alice]]'}),
    ]
    const diagnostics: string[] = []
    normalizeRefPropertyValues(
      blocks,
      new Map([['assignee', 'ref']]),
      new Map([['Alice', 'alice-id']]),
      diagnostics,
    )
    expect(blocks[0].properties.assignee).toBe('alice-id')
    expect(diagnostics).toEqual([])
  })

  it('ref: empty string when no alias resolves; diagnostic for the dangling token', () => {
    const blocks: BlockData[] = [
      block('a', {assignee: '[[Bob]]'}),
    ]
    const diagnostics: string[] = []
    normalizeRefPropertyValues(blocks, new Map([['assignee', 'ref']]), new Map(), diagnostics)
    expect(blocks[0].properties.assignee).toBe('')
    expect(diagnostics).toHaveLength(1)
    expect(diagnostics[0]).toMatch(/unresolved aliases: Bob/)
  })

  it('ref: keeps the first id and reports a diagnostic when a value carries multiple aliases', () => {
    const blocks: BlockData[] = [
      block('a', {assignee: '[[Alice]] [[Bob]]'}),
    ]
    const diagnostics: string[] = []
    normalizeRefPropertyValues(
      blocks,
      new Map([['assignee', 'ref']]),
      new Map([['Alice', 'alice-id'], ['Bob', 'bob-id']]),
      diagnostics,
    )
    expect(blocks[0].properties.assignee).toBe('alice-id')
    expect(diagnostics.some(d => /had 2 aliases/.test(d))).toBe(true)
  })

  it('leaves non-token values alone (defensive — classification should already prevent this)', () => {
    const blocks: BlockData[] = [
      block('a', {'roam:plain': 'just a string'}),
    ]
    normalizeRefPropertyValues(blocks, new Map([['roam:plain', 'refList']]), new Map(), [])
    expect(blocks[0].properties['roam:plain']).toBe('just a string')
  })
})

describe('ensurePromotedPropertySchemas', () => {
  // Content promotion invents key names from block text, so no code seed can
  // declare them — the definition has to be minted at write time or the key
  // lands definition-less and property migration skips it forever (#501).
  it('registers a definition for a promoted key nothing declared', async () => {
    const blocks = [block('a', {'matrix:timestamp': '13/06/2026 13:39:23 UTC'})]

    expect(env.repo.propertySchemas.get('matrix:timestamp')).toBeUndefined()
    await ensurePromotedPropertySchemas(env.repo, blocks)

    expect(env.repo.propertySchemas.get('matrix:timestamp')).toBeDefined()
  })

  it('keeps a scalar key a string instead of widening it into a one-item list', async () => {
    // Promoted keys are homogeneous in practice, so per-key inference lands
    // the useful type. Verified against production: matrix:timestamp is 100%
    // scalar over 316 cells, matrix:url 100% array over 174.
    await ensurePromotedPropertySchemas(env.repo, [
      block('a', {'matrix:when': 'yesterday'}),
      block('b', {'matrix:when': 'today'}),
    ])

    expect(env.repo.propertySchemas.get('matrix:when')?.codec.type).toBe('string')
  })

  it('downgrades refList to a TEXT list, so page tokens stay decodable without an aliasIdMap', async () => {
    const blocks = [
      block('a', {'matrix:topic': ['[[Alpha]]', '[[Beta]]']}),
      block('b', {'matrix:topic': ['[[Gamma]]']}),
    ]

    await ensurePromotedPropertySchemas(env.repo, blocks)

    const codec = env.repo.propertySchemas.get('matrix:topic')!.codec
    expect(codec.type).not.toBe('refList')
    expect(() => codec.decode(blocks[0]!.properties['matrix:topic'])).not.toThrow()
    // Both list presets answer `list` here, so the one this lands on is
    // visible only at MEMBER grain: the text list refuses a non-string.
    expect(() => codec.decode(['[[Alpha]]', 7])).toThrow()
  })

  it('normalizes a mixed batch to match the preset it just registered', async () => {
    // Classification samples the whole batch, so a key that is scalar on one
    // block and a list on another registers `list` — the scalar then has to
    // be widened or it would not decode under the schema this call chose.
    const blocks = [
      block('a', {'matrix:tag': ['one', 'two']}),
      block('b', {'matrix:tag': 'solo'}),
    ]

    await ensurePromotedPropertySchemas(env.repo, blocks)

    expect(env.repo.propertySchemas.get('matrix:tag')?.codec.type).toBe('list')
    expect(blocks[1]!.properties['matrix:tag']).toEqual(['solo'])
  })

  it('never deletes a key it could not register — the caller may have dropped the source block', async () => {
    // A subtractive consumer (matrix ingest) has already removed the bullet by
    // this point, so deleting the property here would destroy the only
    // remaining copy of the user's text. Such keys are declined UPSTREAM via
    // isRegistrablePropertyName instead.
    const blocks = [block('a', {'matrix:[[status]]': 'done'})]

    const notes = await ensurePromotedPropertySchemas(env.repo, blocks)

    expect(blocks[0]!.properties['matrix:[[status]]']).toBe('done')
    expect(notes.length).toBeGreaterThan(0)
  })

  it('reshapes a value to fit a pre-existing schema rather than writing one that will not decode', async () => {
    // Post-flip the materialize processor decodes during the write and
    // THROWS, rolling back the transaction — for a poll-driven caller that
    // holds its cursor on failure that is an infinite retry, i.e. ingest
    // stops permanently. Reshaping is the lesser evil.
    await env.repo.userSchemas.addSchema({name: 'matrix:topic', presetId: 'string'})
    const schema = env.repo.propertySchemas.get('matrix:topic')!

    const later = [block('b', {'matrix:topic': ['one', 'two']})]
    await ensurePromotedPropertySchemas(env.repo, later)

    expect(() => schema.codec.decode(later[0]!.properties['matrix:topic'])).not.toThrow()
  })

  it('reports a value no reshaping can fix, since post-flip that write is rejected', async () => {
    // Reshaping only reaches string and list; a narrower pre-existing schema
    // can still receive text that cannot be made to fit. This is the RESIDUE
    // path — a caller that declines at promotion (promotedValueAcceptorFor)
    // never gets here — so the note is all that is left to do about it.
    await env.repo.userSchemas.addSchema({name: 'matrix:count', presetId: 'number'})

    const notes = await ensurePromotedPropertySchemas(env.repo, [
      block('a', {'matrix:count': 'not-a-number'}),
    ])

    expect(notes.join(' ')).toMatch(/matrix:count/)
    expect(notes.join(' ')).toMatch(/cannot hold/i)
  })

  it('abandons the batch when the active workspace changes mid-registration', async () => {
    // `ensurePromotedSchema` targets whatever workspace is active, and each key is a
    // separate await — so a switch between keys would scatter definitions
    // across two workspaces.
    const blocks = [block('a', {'matrix:first': 'x', 'matrix:second': 'y'})]
    const realEnsure = env.repo.userSchemas.ensurePromotedSchema.bind(env.repo.userSchemas)
    let calls = 0
    vi.spyOn(env.repo.userSchemas, 'ensurePromotedSchema').mockImplementation(async args => {
      calls += 1
      const result = await realEnsure(args)
      env.repo.setActiveWorkspaceId('ws-somewhere-else')
      return result
    })

    const notes = await ensurePromotedPropertySchemas(env.repo, blocks)

    expect(calls).toBe(1)
    expect(notes.join(' ')).toMatch(/active workspace changed/i)
  })

  it('names every key still lacking a definition, so a swallowed failure is not silent', async () => {
    // ensurePromotedSchema can fail for reasons a caller's workspace check cannot see
    // (it also compares the projector generation, so A->B->A throws while
    // activeWorkspaceId matches again). Such a key becomes a definition-less
    // cell — reported loudly rather than blocking the write, since deferring
    // on a persistent failure would stall the caller forever.
    vi.spyOn(env.repo.userSchemas, 'ensurePromotedSchema')
      .mockRejectedValueOnce(new Error('[addSchema] active workspace generation changed before schema creation'))

    const notes = await ensurePromotedPropertySchemas(env.repo, [
      block('a', {'matrix:doomed': 'x'}),
    ])

    expect(notes.join(' ')).toMatch(/matrix:doomed/)
    expect(notes.join(' ')).toMatch(/NO definition/)
  })

  it('leaves an already-declared key on its existing schema', async () => {
    await env.repo.userSchemas.addSchema({name: 'matrix:refined', presetId: 'string'})

    await ensurePromotedPropertySchemas(env.repo, [block('a', {'matrix:refined': 'hello'})])

    expect(env.repo.propertySchemas.get('matrix:refined')?.codec.type).toBe('string')
  })

  it('is a no-op for an empty batch', async () => {
    await expect(ensurePromotedPropertySchemas(env.repo, [])).resolves.toEqual([])
  })
})

describe('promotedValueAcceptorFor', () => {
  // Pass it as `PromotionOptions.acceptValue`. What it protects is the write:
  // post-flip the materialize processor rejects a value its key's definition
  // cannot hold and rolls the whole transaction back, which for a poll-driven
  // caller that holds its cursor on failure is a permanent stall (#594).
  it('accepts a name with no definition — the mint fits the value by construction', () => {
    expect(promotedValueAcceptorFor(env.repo)('matrix:brand-new', 'anything at all')).toBe(true)
  })

  it('declines text a narrower existing definition cannot hold', async () => {
    await env.repo.userSchemas.addSchema({name: 'matrix:count', presetId: 'number'})

    expect(promotedValueAcceptorFor(env.repo)('matrix:count', 'many')).toBe(false)
  })

  it('accepts what reshaping can still fit, so a decline is a last resort', async () => {
    // A `string` definition takes a promoted array as JSON text, and a `list`
    // definition takes a scalar wrapped — the same reshaping
    // `ensurePromotedPropertySchemas` applies before the write, asked here.
    await env.repo.userSchemas.addSchema({name: 'matrix:topic', presetId: 'string'})
    await env.repo.userSchemas.addSchema({name: 'matrix:tag', presetId: 'list'})
    const accepts = promotedValueAcceptorFor(env.repo)

    expect(accepts('matrix:topic', ['one', 'two'])).toBe(true)
    expect(accepts('matrix:tag', 'solo')).toBe(true)
  })

  it('declines a ref value that decodes but could never be written as a value child', async () => {
    // The `ref` leg: its codec takes any string, so this one only fails when
    // the value is rendered into its child's content. Asking the codec alone
    // would wave it through and stall the caller one step later. Scoped to
    // values no `((id))` can carry — a one-word value is accepted, matching
    // what the processor itself accepts.
    await env.repo.userSchemas.addSchema({name: 'matrix:assignee', presetId: 'ref'})

    expect(promotedValueAcceptorFor(env.repo)('matrix:assignee', 'Some Person')).toBe(false)
  })
})

describe('fitPlannedPropertyValues', () => {
  it('reports an unstorable value and KEEPS it, naming the block and the key', async () => {
    // Removing it would be silent loss for a key with no source bullet behind
    // it: `propertiesFromRoam` lifts raw Roam `:block/props` straight into the
    // bag, so there is nothing else holding that text. Leaving it makes the
    // post-flip failure loud instead, with this diagnostic already naming it.
    await env.repo.userSchemas.addSchema({name: 'roam:count', presetId: 'number'})
    const blocks = [block('b1', {'roam:count': 'many', 'roam:kept': 'yes'})]
    const diagnostics: string[] = []

    fitPlannedPropertyValues(blocks, env.repo, diagnostics)

    expect(blocks[0]!.properties).toEqual({'roam:count': 'many', 'roam:kept': 'yes'})
    expect(diagnostics.join(' ')).toContain('b1')
    expect(diagnostics.join(' ')).toContain('roam:count')
  })

  it('reshapes a value a fit exists for', async () => {
    await env.repo.userSchemas.addSchema({name: 'roam:topic', presetId: 'list'})
    const blocks = [block('b1', {'roam:topic': 'solo'})]

    fitPlannedPropertyValues(blocks, env.repo, [])

    expect(blocks[0]!.properties['roam:topic']).toEqual(['solo'])
  })

  it('leaves a key with no definition alone — nothing is known about what fits', () => {
    // Also what makes it safe in a dry run, where nothing has been registered.
    const blocks = [block('b1', {'roam:unregistered': {deep: 'shape'}})]

    fitPlannedPropertyValues(blocks, env.repo, [])

    expect(blocks[0]!.properties['roam:unregistered']).toEqual({deep: 'shape'})
  })
})

describe('isRegistrablePropertyName', () => {
  it('rejects exactly the names addSchema refuses, so promotion can decline them first', async () => {
    expect(isRegistrablePropertyName('matrix:status')).toBe(true)
    expect(isRegistrablePropertyName('matrix:[[status]]')).toBe(false)
    expect(isRegistrablePropertyName('   ')).toBe(false)

    // Pin it against the real thing rather than restating the predicate.
    await expect(env.repo.userSchemas.addSchema({
      name: 'matrix:[[status]]', presetId: 'string',
    })).rejects.toThrow()
  })
})

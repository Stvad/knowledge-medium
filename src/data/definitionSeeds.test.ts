// @vitest-environment node
import {v5 as uuidv5} from 'uuid'
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest'
import {ChangeScope, seedProperty, SeededDefinitionWriteError} from '@/data/api'
import {
  canonicalPropertySeedProperties,
  canonicalTypeSeedProperties,
  awaitPropertySeedMaterializationAccess,
  DEFINITION_SEED_NS,
  isValidSeededDefinition,
  materializePropertySeeds,
  materializeTypeSeeds,
  propertyDefinitionBlockId,
  typeDefinitionBlockId,
} from '@/data/definitionSeeds'
import {
  aliasesProp,
  blockTypeColorProp,
  blockTypeDescriptionProp,
  blockTypeHideFromBlockDisplayProp,
  blockTypeHideFromCompletionProp,
  blockTypeLabelProp,
  blockTypePropertiesProp,
  blockTypeTypeIdProp,
  getAliases,
  getBlockTypes,
  propertyDefaultProp,
  propertyHiddenProp,
  propertyHideInOutlineProp,
  propertyNameProp,
  seedKeyProp,
  seedRevisionProp,
  typesProp,
} from '@/data/properties'
import {propertiesPageBlockId} from '@/data/propertiesPage'
import {typesPageBlockId} from '@/data/typesPage'
import {isTypeSeedDeclaration, seedType, type TypeSeedDeclaration} from '@/data/typeSeeds'
import {isPropertySeedDeclaration} from '@/data/propertySeeds'
import {buildTypeDefinitionRegistry} from '@/data/typeDefinitionRegistry'
import {typeSeedsFacet} from '@/data/facets'
import {BLOCK_TYPE_TYPE, PAGE_TYPE} from '@/data/blockTypes'
import {createTestDb, resetTestDb, type TestDb} from '@/data/test/createTestDb'
import {createTestRepo} from '@/data/test/createTestRepo'
import {waitFor} from '@/test/waitFor'
import type {Repo} from '@/data/repo'
import type {PendingIdleJobs} from '@/data/internals/idleMarkerJobs'

const WS = 'ws-seeds'
const OTHER_WS = 'ws-other'
const seed = seedProperty({
  seedKey: 'system:test/property/title',
  revision: 2,
  name: 'test:title',
  preset: 'string',
  defaultValue: 'untitled',
  changeScope: ChangeScope.UserPrefs,
  hidden: true,
})
const seedWithoutDefault = seedProperty({
  seedKey: 'system:test/property/count',
  revision: 1,
  name: 'test:count',
  preset: 'number',
  changeScope: ChangeScope.BlockDefault,
})
const typeSeed = seedType({
  seedKey: 'system:test/type/widget',
  revision: 1,
  id: 'test-widget',
  label: 'Widget',
  description: 'a test widget type',
  color: 'tomato',
  hideFromCompletion: true,
  // hideFromBlockDisplay deliberately omitted
})
const seedWithExplicitAbsence = seedProperty({
  seedKey: 'system:test/property/subtitle',
  revision: 1,
  name: 'test:subtitle',
  preset: 'optional-string',
  defaultValue: undefined,
  changeScope: ChangeScope.BlockDefault,
})

let sharedDb: TestDb
let repo: Repo

beforeAll(async () => { sharedDb = await createTestDb() })
afterAll(async () => { await sharedDb.cleanup() })
/** Release a Repo the suite is done with. Every test here leaves a seed pass
 *  queued and nothing disposes the Repo, so it fires during a LATER test with
 *  the database reset under it — and its writes are not merely redundant: tx
 *  ids come from a per-Repo `createTestRepo` counter, so two live Repos over
 *  one database collide.
 *
 *  Unpin THEN drain. Unpinning alone leaves a pass already past the access gate
 *  mid-write across the reset — defence in depth, since that window is
 *  load-dependent and no test fails without the drain. Draining first hangs: a
 *  still-pinned pass parks on a membership wait for a row the reset removed. */
const releaseRepo = async (target: Repo | undefined): Promise<void> => {
  target?.setActiveWorkspaceId(null)
  await target?.awaitSeedMaterialization()
}

afterEach(async () => {
  await releaseRepo(repo)
  vi.restoreAllMocks()
})
beforeEach(async () => {
  // Pins the `afterEach` call above — without it every test after the first
  // fails here, rather than the leak going quiet until CI notices it.
  expect(repo?.activeWorkspaceId ?? null).toBeNull()
  await resetTestDb(sharedDb.db)
  repo = createTestRepo({db: sharedDb.db}).repo
  repo.setActiveWorkspaceId(WS)
  await repo.ensureSystemPages(WS)
})
/** Edit a definition row's stored bag the way sync delivers one: no processor
 *  runs and no write guard sees it. */
const damageRow = async (
  id: string, edit: (bag: Record<string, unknown>) => void, deleted = 0,
): Promise<void> => {
  const row = await sharedDb.db.get<{properties_json: string}>(
    'SELECT properties_json FROM blocks WHERE id = ?', [id],
  )
  const bag = JSON.parse(row.properties_json) as Record<string, unknown>
  edit(bag)
  await sharedDb.db.writeTransaction(tx => tx.execute(
    'UPDATE blocks SET properties_json = ?, deleted = ? WHERE id = ?', [JSON.stringify(bag), deleted, id],
  ))
}

/** Seed-materialization passes `repo` still has scheduled or in flight. */
const outstandingSeedPasses = (): number => (repo as unknown as {
  pendingSeedMaterializationWorkspaces: Set<string>
}).pendingSeedMaterializationWorkspaces.size

describe('seed name hygiene — a seed name/label is mirrored into block content (§7)', () => {
  const UUID = '0f7b3c1a-9d2e-4f60-8a1b-2c3d4e5f6a7b'

  // `materializePropertySeeds`/`materializeTypeSeeds` write the seed's
  // name/label as its backing block's `content`. A reference-shaped one mints
  // a block that reads as a span rather than a definition — and a `::`-marked
  // one is a recognized property field row of the Properties/Types page,
  // hidden from the outline and keyed onto that page's cell. Seeds are
  // code-owned, so this has to fail at declaration, not at materialization.
  it.each([
    ['a marked exact ref', `::((${UUID}))`],
    ['a bare exact ref', `((${UUID}))`],
    ['a wikilink', '[[status]]'],
  ])('seedProperty rejects %s as a name', (_label, name) => {
    expect(() => seedProperty({
      seedKey: 'system:test/property/bad', revision: 1, name,
      preset: 'string', changeScope: ChangeScope.BlockDefault,
    })).toThrow(/reads as a block reference/)
  })

  it.each([
    ['a marked exact ref', `::((${UUID}))`],
    ['a bare exact ref', `((${UUID}))`],
    ['a wikilink', '[[Widget]]'],
  ])('seedType rejects %s as a label', (_label, label) => {
    expect(() => seedType({
      seedKey: 'system:test/type/bad', revision: 1, id: 'bad', label,
    })).toThrow(/reads as a block reference/)
  })

  // The runtime boundary drops rather than throws: one malformed dynamic
  // contribution must not abort the shared materialization pass.
  it('the declaration guards drop a reference-shaped dynamic contribution', () => {
    expect(isTypeSeedDeclaration({
      ...typeSeed, label: `::((${UUID}))`,
    })).toBe(false)
    expect(isPropertySeedDeclaration({
      ...seed, name: `::((${UUID}))`,
    })).toBe(false)
    // Control: the same objects unmodified still pass, so the assertions
    // above fail on the label/name and not on some unrelated field.
    expect(isTypeSeedDeclaration(typeSeed)).toBe(true)
    expect(isPropertySeedDeclaration(seed)).toBe(true)
  })

  it('leaves an ordinary name that merely contains grammar characters alone', () => {
    expect(() => seedType({
      seedKey: 'system:test/type/ok', revision: 1, id: 'ok', label: 'Status:: notes',
    })).not.toThrow()
  })
})

describe('property definition identity and payload', () => {
  it('derives stable workspace-scoped ids and validates seed provenance by equation', () => {
    const id = propertyDefinitionBlockId(WS, seed.seedKey)
    expect(propertyDefinitionBlockId(WS, seed.seedKey)).toBe(id)
    expect(propertyDefinitionBlockId(OTHER_WS, seed.seedKey)).not.toBe(id)
    expect(isValidSeededDefinition({
      id,
      workspaceId: WS,
      properties: {[seedKeyProp.name]: seed.seedKey},
    })).toBe(true)
    expect(isValidSeededDefinition({
      id: 'wrong-id',
      workspaceId: WS,
      properties: {[seedKeyProp.name]: seed.seedKey},
    })).toBe(false)
    // A row whose id DOES satisfy the deterministic formula for its stored key,
    // yet the key isn't valid seed grammar — must still be rejected on the
    // grammar gate, not the id-equation. `propertyDefinitionBlockId` now throws
    // on a non-`/property/` key, so compute the formula id directly to stand in
    // for such a row arriving via sync/corruption.
    expect(isValidSeededDefinition({
      id: uuidv5(`${WS}:malformed-key`, DEFINITION_SEED_NS),
      workspaceId: WS,
      properties: {[seedKeyProp.name]: 'malformed-key'},
    })).toBe(false)
  })

  it('validates a /type/-grammar seed row by the same equation, and rejects one at the wrong id', () => {
    const typeSeedKey = 'system:kernel-data/type/page'
    const id = typeDefinitionBlockId(WS, typeSeedKey)
    expect(isValidSeededDefinition({
      id,
      workspaceId: WS,
      properties: {[seedKeyProp.name]: typeSeedKey},
    })).toBe(true)
    expect(isValidSeededDefinition({
      id: 'wrong-id',
      workspaceId: WS,
      properties: {[seedKeyProp.name]: typeSeedKey},
    })).toBe(false)
  })

  it('throws on a non-property seed key (grammar invariant enforced at the call site)', () => {
    // The formula is shared with typeDefinitionBlockId under one namespace; the
    // guard makes a wrong-kind key fail loud instead of silently minting a
    // colliding id.
    expect(() => propertyDefinitionBlockId(WS, 'system:kernel-data/type/page'))
      .toThrow(/not a property seed key/)
    expect(() => propertyDefinitionBlockId(WS, 'malformed-key')).toThrow(/not a property seed key/)
  })

  it('canonically includes explicit defaults and omits absent defaults', () => {
    const explicit = canonicalPropertySeedProperties(seed)
    const omitted = canonicalPropertySeedProperties(seedWithoutDefault)
    const explicitAbsence = canonicalPropertySeedProperties(seedWithExplicitAbsence)

    expect(explicit[propertyNameProp.name]).toBe('test:title')
    expect(explicit[propertyDefaultProp.name]).toBe('untitled')
    expect(explicit[propertyHiddenProp.name]).toBe(true)
    expect(explicit[seedKeyProp.name]).toBe(seed.seedKey)
    expect(explicit[seedRevisionProp.name]).toBe(2)
    expect(propertyDefaultProp.name in omitted).toBe(false)
    expect(explicitAbsence[propertyDefaultProp.name]).toBeNull()
    const rawDefault = propertyDefaultProp.codec.decode(explicitAbsence[propertyDefaultProp.name])
    expect(rawDefault).toBeNull()
    expect(seedWithExplicitAbsence.codec.decode(rawDefault)).toBeUndefined()
  })
})

describe('materializePropertySeeds', () => {
  it('creates missing definitions under Properties and a second pass writes nothing', async () => {
    const getAll = vi.spyOn(repo.db, 'getAll')
    const first = await materializePropertySeeds(repo, WS, [seed, seedWithoutDefault])
    expect(first).toEqual({created: 2, restored: 0, skippedReadOnly: false})
    expect(getAll.mock.calls.filter(([sql]) => String(sql).includes('WHERE id IN (?'))).toHaveLength(1)

    const id = propertyDefinitionBlockId(WS, seed.seedKey)
    const row = await sharedDb.db.get<{parent_id: string; properties_json: string; updated_at: number}>(
      'SELECT parent_id, properties_json, updated_at FROM blocks WHERE id = ?', [id],
    )
    expect(row.parent_id).toBe(propertiesPageBlockId(WS))
    expect(JSON.parse(row.properties_json)).toMatchObject(canonicalPropertySeedProperties(seed))
    expect(row.updated_at).toBe(0)
    const commands = await sharedDb.db.getAll<{scope: string}>(
      'SELECT scope FROM command_events WHERE description = ?',['materialize property definitions'],
    )
    expect(commands).toEqual([{scope: ChangeScope.Automation}])

    const commandsBefore = await sharedDb.db.get<{count: number}>('SELECT COUNT(*) AS count FROM command_events')
    const second = await materializePropertySeeds(repo, WS, [seed, seedWithoutDefault])
    const commandsAfter = await sharedDb.db.get<{count: number}>('SELECT COUNT(*) AS count FROM command_events')
    expect(second).toEqual({created: 0, restored: 0, skippedReadOnly: false})
    expect(commandsAfter.count).toBe(commandsBefore.count)
  })

  it('restores a tombstone without repairing its stale or tampered bag', async () => {
    await materializePropertySeeds(repo, WS, [seed])
    const id = propertyDefinitionBlockId(WS, seed.seedKey)
    const tampered = {
      ...canonicalPropertySeedProperties(seed),
      [propertyNameProp.name]: 'tampered',
      [seedRevisionProp.name]: 1,
    }
    // A tampered/tombstoned seed row can only originate from sync or a legacy
    // client — the tx guard blocks user (BlockDefault) seed-bag edits/deletes —
    // so simulate that non-user origin with the Automation scope it's allowed
    // under.
    await repo.tx(async tx => {
      await tx.update(id, {properties: tampered})
      await tx.delete(id)
    }, {scope: ChangeScope.Automation})

    const result = await materializePropertySeeds(repo, WS, [seed])
    const row = await sharedDb.db.get<{deleted: number; properties_json: string}>(
      'SELECT deleted, properties_json FROM blocks WHERE id = ?', [id],
    )
    expect(result).toEqual({created: 0, restored: 1, skippedReadOnly: false})
    expect(row.deleted).toBe(0)
    expect(JSON.parse(row.properties_json)).toEqual(tampered)
  })

  it('only diagnoses stale live rows and does not patch them', async () => {
    await materializePropertySeeds(repo, WS, [seed])
    const id = propertyDefinitionBlockId(WS, seed.seedKey)
    // A stale synced/legacy row (revision 1 while code is at 2), written under
    // Automation — not a (guarded) user edit. update() writes the whole bag the
    // way materialization does, avoiding the per-property BlockDefault
    // scope-consistency check that setProperty enforces.
    await repo.tx(tx => tx.update(id, {
      properties: {
        ...canonicalPropertySeedProperties(seed),
        [seedRevisionProp.name]: seedRevisionProp.codec.encode(1),
      },
    }), {scope: ChangeScope.Automation})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const before = await sharedDb.db.get<{properties_json: string}>('SELECT properties_json FROM blocks WHERE id = ?', [id])

    await materializePropertySeeds(repo, WS, [seed])

    const after = await sharedDb.db.get<{properties_json: string}>('SELECT properties_json FROM blocks WHERE id = ?', [id])
    expect(after.properties_json).toBe(before.properties_json)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('revision 1 trails code revision 2'))
    warn.mockRestore()
  })

  it('skips read-only repos explicitly', async () => {
    repo.setReadOnly(true)
    expect(await materializePropertySeeds(repo, WS, [seed])).toEqual({
      created: 0,
      restored: 0,
      skippedReadOnly: true,
    })
    expect(await sharedDb.db.getOptional('SELECT id FROM blocks WHERE id = ?', [propertyDefinitionBlockId(WS, seed.seedKey)]))
      .toBeNull()
  })

  it('rejects a live deterministic-id occupant from another workspace', async () => {
    const id = propertyDefinitionBlockId(WS, seed.seedKey)
    await repo.tx(tx => tx.create({
      id,
      workspaceId: OTHER_WS,
      parentId: null,
      orderKey: 'a0',
      content: 'foreign live row',
    }), {scope: ChangeScope.BlockDefault, allowUnloadedWorkspace: true})

    await expect(materializePropertySeeds(repo, WS, [seed])).rejects.toThrow(
      `seed id ${id} belongs to workspace ${OTHER_WS}`,
    )
    expect((await repo.db.get<{workspace_id: string; deleted: number}>(
      'SELECT workspace_id, deleted FROM blocks WHERE id = ?', [id],
    ))).toEqual({workspace_id: OTHER_WS, deleted: 0})
  })

  it('never restores a tombstoned deterministic-id occupant from another workspace', async () => {
    const id = propertyDefinitionBlockId(WS, seed.seedKey)
    await repo.tx(async tx => {
      await tx.create({
        id,
        workspaceId: OTHER_WS,
        parentId: null,
        orderKey: 'a0',
        content: 'foreign tombstone',
      })
      await tx.delete(id)
    }, {scope: ChangeScope.BlockDefault, allowUnloadedWorkspace: true})

    await expect(materializePropertySeeds(repo, WS, [seed])).rejects.toThrow(
      `seed id ${id} belongs to workspace ${OTHER_WS}`,
    )
    expect((await repo.db.get<{workspace_id: string; deleted: number}>(
      'SELECT workspace_id, deleted FROM blocks WHERE id = ?', [id],
    ))).toEqual({workspace_id: OTHER_WS, deleted: 1})
  })

  it.each([
    {label: 'live', deleted: 0},
    {label: 'tombstoned', deleted: 1},
  ])('leaves a $label row that lost its seed marker as found, and materializes the rest', async ({deleted}) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const damagedId = propertyDefinitionBlockId(WS, seed.seedKey)
    await materializePropertySeeds(repo, WS, [seed])
    await damageRow(damagedId, bag => { delete bag[seedKeyProp.name] }, deleted)
    const before = await sharedDb.db.get('SELECT * FROM blocks WHERE id = ?', [damagedId])

    expect(await materializePropertySeeds(repo, WS, [seed, seedWithoutDefault]))
      .toEqual({created: 1, restored: 0, skippedReadOnly: false})

    expect(await sharedDb.db.get('SELECT * FROM blocks WHERE id = ?', [damagedId])).toEqual(before)
    expect(await sharedDb.db.getOptional('SELECT id FROM blocks WHERE id = ?',
      [propertyDefinitionBlockId(WS, seedWithoutDefault.seedKey)])).not.toBeNull()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(seed.seedKey))
  })

  it.each([{label: 'live', deleted: 0}, {label: 'tombstoned', deleted: 1}])(
    'leaves a $label row without the seed marker alone when it arrives after the probe, and writes the rest of its batch',
    async ({deleted}) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const racedId = propertyDefinitionBlockId(WS, seed.seedKey)
      const originalGetAll = repo.db.getAll.bind(repo.db)
      vi.spyOn(repo.db, 'getAll').mockImplementationOnce(async (sql, params) => {
        const rows = await originalGetAll(sql, params)
        await materializePropertySeeds(repo, WS, [seed])
        await damageRow(racedId, bag => { bag[seedKeyProp.name] = 'system:test/property/raced' }, deleted)
        return rows
      })

      expect(await materializePropertySeeds(repo, WS, [seed, seedWithoutDefault]))
        .toEqual({created: 1, restored: 0, skippedReadOnly: false})
      expect(await sharedDb.db.get('SELECT deleted FROM blocks WHERE id = ?', [racedId])).toEqual({deleted})
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(seed.seedKey))
    },
  )

  it('leaves a seed alone when its valid row arrives after the probe', async () => {
    const originalGetAll = repo.db.getAll.bind(repo.db)
    vi.spyOn(repo.db, 'getAll').mockImplementationOnce(async (sql, params) => {
      const rows = await originalGetAll(sql, params)
      await materializePropertySeeds(repo, WS, [seed])
      return rows
    })

    expect(await materializePropertySeeds(repo, WS, [seed, seedWithoutDefault]))
      .toEqual({created: 1, restored: 0, skippedReadOnly: false})
  })

  describe('a pass over many seeds', () => {
    const seeds = Array.from({length: 24}, (_, index) => seedProperty({
      seedKey: `system:test/property/bulk-${index}`,
      revision: 1,
      name: `test:bulk-${index}`,
      preset: 'string',
      changeScope: ChangeScope.BlockDefault,
    }))
    const seedRowCount = async (read: Pick<TestDb['db'], 'get'>): Promise<number> =>
      (await read.get<{count: number}>(
        `SELECT COUNT(*) AS count FROM blocks WHERE id IN (${seeds.map(() => '?').join(', ')})`,
        seeds.map(({seedKey}) => propertyDefinitionBlockId(WS, seedKey)),
      )).count
    const seedTxCount = async (): Promise<number> =>
      (await sharedDb.db.get<{count: number}>(
        'SELECT COUNT(*) AS count FROM command_events WHERE description = ?',
        ['materialize property definitions'],
      )).count
    /** Run `during` once, inside the pass's first write transaction: before the
     *  pass's own work in it, or after. */
    const onFirstSeedTx = (when: 'before' | 'after', during: () => void): void => {
      const realTx = repo.tx.bind(repo)
      let fired = false
      vi.spyOn(repo, 'tx').mockImplementation(((fn, opts) => realTx(async tx => {
        const fires = !fired && opts.description === 'materialize property definitions'
        if (fires) fired = true
        if (fires && when === 'before') during()
        const result = await fn(tx)
        if (fires && when === 'after') during()
        return result
      }, opts)) as typeof repo.tx)
    }

    it('lets a write queued behind it land before it finishes', async () => {
      let queuedWrite: Promise<number> | undefined
      onFirstSeedTx('after', () => { queuedWrite = sharedDb.db.writeTransaction(seedRowCount) })

      expect((await materializePropertySeeds(repo, WS, seeds)).created).toBe(seeds.length)
      const materializedWhenItLanded = await queuedWrite!
      expect(materializedWhenItLanded).toBeGreaterThan(0)
      expect(materializedWhenItLanded).toBeLessThan(seeds.length)
      expect(await seedRowCount(sharedDb.db)).toBe(seeds.length)
    })

    it('stops when aborted part-way, and the next pass creates the rest', async () => {
      const controller = new AbortController()
      onFirstSeedTx('after', () => controller.abort())

      const {created} = await materializePropertySeeds(repo, WS, seeds, controller.signal)
      expect(created).toBeGreaterThan(0)
      expect(created).toBeLessThan(seeds.length)
      expect(await seedRowCount(sharedDb.db)).toBe(created)
      expect(await seedTxCount()).toBe(1)

      expect((await materializePropertySeeds(repo, WS, seeds)).created).toBe(seeds.length - created)
      expect(await seedRowCount(sharedDb.db)).toBe(seeds.length)
    })

    it('opens no further transactions once demoted to viewer part-way', async () => {
      onFirstSeedTx('after', () => repo.setReadOnly(true))
      const {created} = await materializePropertySeeds(repo, WS, seeds)
      expect(await seedRowCount(sharedDb.db)).toBe(created)
      expect(await seedTxCount()).toBe(1)
    })

    it.each(['abort', 'demotion to viewer'] as const)(
      'writes nothing when the %s lands inside the write transaction',
      async event => {
        const controller = new AbortController()
        onFirstSeedTx('before', () => {
          if (event === 'abort') controller.abort()
          else repo.setReadOnly(true)
        })
        expect((await materializePropertySeeds(repo, WS, seeds, controller.signal)).created).toBe(0)
        expect(await seedRowCount(sharedDb.db)).toBe(0)
      },
    )
  })

  it('rejects duplicate seed keys before probing or writing', async () => {
    const getAll = vi.spyOn(repo.db, 'getAll')
    await expect(materializePropertySeeds(repo, WS, [seed, seed])).rejects.toThrow('duplicate seed key')
    expect(getAll).not.toHaveBeenCalled()
  })

  it('ensures its own Properties page when it does not exist yet (self-sufficient before bootstrap)', async () => {
    // Mirrors the analogous TYPE-seed test below (added when that ordering fix
    // landed — "C3d") but was missing on the property side.
    // A `setActiveWorkspaceId`-driven reschedule (or any caller that races ahead
    // of bootstrap's `ensureSystemPages`) can fire the property pass before the
    // Properties page exists; without the pass ensuring its own parent,
    // `tx.create` throws ParentNotFoundError ("parent block <id> does not
    // exist"). `ensureParent` (definitionSeeds.ts) already guards this — this
    // test pins that guarantee for the property kind with the parent's absence
    // as a fixed starting condition, not a timing window.
    //
    // NOTE re #455: this direct-call, single-shot scenario is NOT itself the
    // mechanism behind the CI flake — `ensureParent` already existed before
    // #455 was filed. The flake's two symptoms have separate, verified causes:
    // `awaitSeedMaterialization()` can resolve before a freshly (re)scheduled
    // pass has even entered its pending set (see the fixed test below), and the
    // `parent block ... does not exist` stderr traces to `ensureParent` and the
    // seed's own `tx.create` being two separate write transactions — a window
    // in which this test file's shared-db `resetTestDb()` (run by every test's
    // `beforeEach`) can collide with a PRIOR test's still-in-flight, unawaited
    // `PendingIdleJobs`-scheduled pass (nothing aborts/drains a test's dangling
    // seed-materialization job when that test ends and a new `Repo` is built for
    // the next one — `seedMaterializationGeneration` is a per-instance
    // AbortController, so a later test's `Repo` cannot reach into and cancel an
    // earlier one's). See the PR description for the reproduction of both.
    const freshWs = 'ws-no-pages-property'
    repo.setActiveWorkspaceId(freshWs)
    expect(await sharedDb.db.getOptional('SELECT id FROM blocks WHERE id = ?',
      [propertiesPageBlockId(freshWs)])).toBeNull()

    expect(await materializePropertySeeds(repo, freshWs, [seed]))
      .toEqual({created: 1, restored: 0, skippedReadOnly: false})

    // The parent Properties page was materialized by the pass itself...
    expect(await sharedDb.db.getOptional('SELECT id FROM blocks WHERE id = ?',
      [propertiesPageBlockId(freshWs)])).not.toBeNull()
    // ...and the backing block is parented under it.
    const row = await sharedDb.db.get<{parent_id: string}>(
      'SELECT parent_id FROM blocks WHERE id = ?',
      [propertyDefinitionBlockId(freshWs, seed.seedKey)])
    expect(row.parent_id).toBe(propertiesPageBlockId(freshWs))
  })
})

describe('property seed materialization access', () => {
  const insertMembership = async (role: 'owner' | 'editor' | 'viewer'): Promise<void> => {
    await repo.db.execute(
      `INSERT INTO workspace_members (id, workspace_id, user_id, role, create_time)
       VALUES (?, ?, ?, ?, ?)`,
      [`member-${role}`, WS, repo.user.id, role, 1],
    )
  }

  it('allows a fresh writable workspace without waiting for membership', async () => {
    await expect(awaitPropertySeedMaterializationAccess(repo, WS, {freshlyCreated: true}))
      .resolves.toEqual({allowed: true})
  })

  it('never authorizes an aborted trigger generation on a fast or ready path', async () => {
    const fresh = new AbortController()
    fresh.abort()
    await expect(awaitPropertySeedMaterializationAccess(repo, WS, {
      freshlyCreated: true,
      signal: fresh.signal,
    })).rejects.toMatchObject({name: 'AbortError'})

    await insertMembership('editor')
    const ready = new AbortController()
    const waiting = awaitPropertySeedMaterializationAccess(repo, WS, {
      freshlyCreated: false,
      signal: ready.signal,
    })
    ready.abort()
    await expect(waiting).rejects.toMatchObject({name: 'AbortError'})
  })

  it('awaits existing-workspace membership and distinguishes editor from viewer', async () => {
    await insertMembership('editor')
    await expect(awaitPropertySeedMaterializationAccess(repo, WS, {freshlyCreated: false}))
      .resolves.toEqual({allowed: true})

    await repo.db.execute('DELETE FROM workspace_members WHERE workspace_id = ?', [WS])
    await insertMembership('viewer')
    await expect(awaitPropertySeedMaterializationAccess(repo, WS, {freshlyCreated: false}))
      .resolves.toEqual({allowed: false, reason: 'viewer'})
  })

  it('skips immediately when read-only or no longer on the captured workspace', async () => {
    repo.setReadOnly(true)
    await expect(awaitPropertySeedMaterializationAccess(repo, WS, {freshlyCreated: false}))
      .resolves.toEqual({allowed: false, reason: 'read-only'})

    repo.setReadOnly(false)
    repo.setActiveWorkspaceId(OTHER_WS)
    await expect(awaitPropertySeedMaterializationAccess(repo, WS, {freshlyCreated: false}))
      .resolves.toEqual({allowed: false, reason: 'inactive-workspace'})

    // No workspace at all is the `releaseRepo` case — what stops a Repo the
    // suite has finished with from writing through the shared database.
    repo.setActiveWorkspaceId(null)
    await expect(awaitPropertySeedMaterializationAccess(repo, WS, {freshlyCreated: false}))
      .resolves.toEqual({allowed: false, reason: 'inactive-workspace'})
  })

  it('rechecks the workspace after a parked membership wait releases', async () => {
    const waiting = awaitPropertySeedMaterializationAccess(repo, WS, {freshlyCreated: false})
    repo.setActiveWorkspaceId(OTHER_WS)
    await insertMembership('editor')

    await expect(waiting).resolves.toEqual({allowed: false, reason: 'inactive-workspace'})
  })
})

// Every test here drives a DEFERRED pass end to end — membership insert,
// registry priming, one or more drains, and SQL reads against the shared DB —
// which is real work, not waiting. Measured against the full suite these are
// the slowest tests in the file (the deferred-pass test below was the single
// worst load-sensitivity case in the suite: 0.5s solo, 3.3s with the machine
// oversubscribed), so the 5s default leaves no room for CPU contention.
describe('scheduled seed materialization (Repo wiring, §4.3)', {timeout: 30_000}, () => {
  /** Poll for a deferred materialization outcome, retrying the drain.
   *  `awaitSeedMaterialization` only awaits passes whose deferral timer has
   *  ALREADY fired, so a single drain can legitimately return before the pass
   *  even exists — retrying is the point. The explicit budget replaces
   *  `vi.waitFor`'s 1000ms default, which under load allowed barely one
   *  attempt (a drain plus a SQL read alone measured multiple seconds there)
   *  and produced "Timed out in waitFor!" on perfectly healthy code. Kept
   *  strictly below the describe's own timeout so a real failure surfaces as
   *  this poll expiring — carrying the last assertion error — rather than as
   *  an opaque test timeout. */
  const waitForMaterialization = (check: () => Promise<void>): Promise<void> =>
    waitFor(check, {timeout: 15_000})

  type WithRun = {runWorkspaceSeedMaterialization: (...a: unknown[]) => Promise<void>}

  /** Run `schedule()` and return only once the pass it queued has finished.
   *
   *  `awaitSeedMaterialization()` alone can't do this: it drains
   *  `PendingIdleJobs`, which only tracks jobs whose idle deferral has ALREADY
   *  fired, and a job lands there when its deferred callback runs — not when it
   *  was scheduled. Awaiting it right after a schedule is therefore a no-op that
   *  resolves before the pass starts. Whatever is asserted next then reads
   *  whatever an earlier pass left behind (an absence assertion passes for the
   *  wrong reason), and the pass lands after the test body, writing through the
   *  old `Repo` while the next test's `beforeEach` resets the shared database —
   *  the cross-test race behind #455's `parent block … does not exist` stderr.
   *
   *  So fence on the pass itself: count completions under a spy, wait for one to
   *  land at-or-after the schedule, then drain the job's tail. Passes coalesce
   *  per workspace, so after `schedule()` there is exactly one job for it —
   *  either freshly queued, or the pending one re-run via its dirty bit. */
  const withSeedPassSettled = async (schedule: () => void): Promise<void> => {
    const target = repo as unknown as WithRun
    const original = target.runWorkspaceSeedMaterialization.bind(repo)
    let completed = 0
    const spy = vi.spyOn(target, 'runWorkspaceSeedMaterialization')
      .mockImplementation(async (...args: unknown[]) => { await original(...args); completed += 1 })
    try {
      schedule()
      // Same budget as the outcome polls: waiting on a real deferred pass, so
      // `vi.waitFor`'s 1000ms default is the load-sensitivity trap b674052 fixed.
      await waitForMaterialization(async () => expect(completed).toBeGreaterThanOrEqual(1))
      // The pass above may have been one iteration of a job still looping on its
      // dirty bit; its timer has fired, so the drain now genuinely covers it.
      await repo.awaitSeedMaterialization()
    } finally {
      spy.mockRestore()
    }
  }

  const insertEditorMembership = async (): Promise<void> => {
    await repo.db.execute(
      `INSERT INTO workspace_members (id, workspace_id, user_id, role, create_time)
       VALUES (?, ?, ?, ?, ?)`,
      ['member-editor', WS, repo.user.id, 'editor', 1],
    )
  }

  it('materializes the active workspace registry seeds through the deferred pass', async () => {
    // A writable membership so the (non-fresh) access gate resolves rather than
    // parking on the membership row — otherwise the drain below would hang.
    await insertEditorMembership()
    // Priming the registry is itself a seedKey-set change (null → the kernel
    // seeds), so the applyTypesAndSchemas trigger schedules the pass; the
    // explicit call mirrors the bootstrap trigger. Both drain to the same
    // idempotent create.
    await repo.whenPropertyDefinitionsReady(WS)
    const seedKeys = [...(repo.propertyDefinitions?.seedsByKey.keys() ?? [])]
    expect(seedKeys.length).toBeGreaterThan(0)

    // #455: fence on the pass THIS schedule queued, not on rows an earlier pass
    // left behind — polling the rows alone is satisfied by the registry-priming
    // pass's output while ours is still queued, and it then writes into the next
    // test's freshly reset database. getOptional (not get) so a still-missing row
    // is a legible assertion failure rather than an opaque adapter throw.
    await withSeedPassSettled(() => repo.scheduleWorkspaceSeedMaterialization(WS, false))

    // Every registry seed now has a live definition block under Properties.
    for (const seedKey of seedKeys) {
      const id = propertyDefinitionBlockId(WS, seedKey)
      const row = await sharedDb.db.getOptional<{parent_id: string; deleted: number}>(
        'SELECT parent_id, deleted FROM blocks WHERE id = ?', [id],
      )
      expect(row?.parent_id).toBe(propertiesPageBlockId(WS))
      expect(row?.deleted).toBe(0)
    }
  })

  it('a scheduled pass cannot outlive the test that scheduled it', async () => {
    await insertEditorMembership()
    await repo.whenPropertyDefinitionsReady(WS)

    // Pins `withSeedPassSettled`. The one precondition that makes the leak
    // deterministic rather than timing-dependent: let the registry-priming pass
    // finish, so the schedule below queues a FRESH job instead of coalescing
    // onto a pending one. Coalescing is what makes a bare drain look
    // sufficient — it awaits the already-fired job it rode in on, dirty bit and
    // all. Against a fresh job the deferral has not fired, so a bare drain has
    // nothing in `PendingIdleJobs` to await and returns having run nothing.
    await waitForMaterialization(async () => {
      await repo.awaitSeedMaterialization()
      expect(outstandingSeedPasses()).toBe(0)
    })

    await withSeedPassSettled(() => repo.scheduleWorkspaceSeedMaterialization(WS, false))

    // Swap the fence for a bare `awaitSeedMaterialization()` and this is 1 — no
    // wall-clock needed to expose it, since the schedule populates the pending
    // set synchronously. The pass would be left queued, free to write through
    // this now-abandoned `Repo` while the next test's `beforeEach` resets the
    // shared database.
    expect(outstandingSeedPasses()).toBe(0)
  })

  it('re-runs once when a seed-set change coalesces mid-flight (dirty re-run)', async () => {
    await insertEditorMembership()
    await repo.whenPropertyDefinitionsReady(WS)
    const [firstSeedKey] = [...(repo.propertyDefinitions?.seedsByKey.keys() ?? [])]
    expect(firstSeedKey).toBeTruthy()
    // Settle the registry-priming auto-schedule (drain does NOT advance the idle
    // timer, so poll until its pass has actually materialized) — the spy below
    // then only counts our scenario's passes.
    await waitForMaterialization(async () => {
      await repo.awaitSeedMaterialization()
      const row = await sharedDb.db.get('SELECT id FROM blocks WHERE id = ?',
        [propertyDefinitionBlockId(WS, firstSeedKey!)])
      expect(row).toBeTruthy()
    })

    type WithRun = {runWorkspaceSeedMaterialization: (...a: unknown[]) => Promise<void>}
    const original = (repo as unknown as WithRun).runWorkspaceSeedMaterialization.bind(repo)
    let calls = 0
    vi.spyOn(repo as unknown as WithRun, 'runWorkspaceSeedMaterialization')
      .mockImplementation(async (...args: unknown[]) => {
        calls += 1
        // A seed-set change (e.g. a newly enabled extension) lands while THIS first
        // pass is in flight: it coalesces onto the running pass, which has already
        // snapshotted its seeds. Only a dirty re-run picks it up — a plain coalesce
        // drops it, leaving the new seed unmaterialized until the next change.
        if (calls === 1) repo.scheduleWorkspaceSeedMaterialization(WS, false)
        await original(...args)
      })

    repo.scheduleWorkspaceSeedMaterialization(WS, false)
    await waitFor(() => expect(calls).toBeGreaterThanOrEqual(2))
    await repo.awaitSeedMaterialization()
    // Exactly one dirty re-run (2 total): the mid-flight change is honored and the
    // loop terminates once no further change is pending — no unbounded re-running.
    expect(calls).toBe(2)
  })

  it('materializes registry TYPE seeds through the same deferred pass', async () => {
    await insertEditorMembership()
    await repo.whenPropertyDefinitionsReady(WS)
    // A dynamic type seed (a `seedType` contribution that appears post-bootstrap).
    repo.setRuntimeContributions(typeSeedsFacet, 'test-type-seed', [typeSeed])
    await waitFor(() => {
      expect(repo.typeDefinitions?.seedsByKey.has(typeSeed.seedKey)).toBe(true)
    })

    // Drive ONLY the wiring path (no direct materializeTypeSeeds call): the one
    // deferred pass must now materialize type seeds alongside property seeds.
    repo.scheduleWorkspaceSeedMaterialization(WS, false)
    await waitForMaterialization(async () => {
      await repo.awaitSeedMaterialization()
      const row = await sharedDb.db.getOptional<{parent_id: string; deleted: number}>(
        'SELECT parent_id, deleted FROM blocks WHERE id = ?', [typeDefinitionBlockId(WS, typeSeed.seedKey)],
      )
      expect(row?.parent_id).toBe(typesPageBlockId(WS))
      expect(row?.deleted).toBe(0)
    })
  })

  it('materializes type seeds even when the property pass throws (kinds are isolated)', async () => {
    await insertEditorMembership()
    await repo.whenPropertyDefinitionsReady(WS)
    // Poison the property pass: park a foreign-workspace live row on a property
    // seed's deterministic id, so materializePropertySeeds throws its
    // cross-workspace guard for the whole batch. The independent type pass must
    // still run — a bad property seed can't strand valid type seed backing blocks.
    // (Safe against the registry-priming auto-schedule: that pass is deep-idle
    // deferred ~10-30s and can't fire before this synchronous poison write, so
    // the id is never materialized first — no DuplicateId collision.)
    const [propSeedKey] = [...(repo.propertyDefinitions?.seedsByKey.keys() ?? [])]
    expect(propSeedKey).toBeTruthy()
    await repo.tx(tx => tx.create({
      id: propertyDefinitionBlockId(WS, propSeedKey!),
      workspaceId: OTHER_WS,
      parentId: null,
      orderKey: 'a0',
      content: 'foreign occupant',
    }), {scope: ChangeScope.BlockDefault, allowUnloadedWorkspace: true})

    repo.setRuntimeContributions(typeSeedsFacet, 'test-type-seed', [typeSeed])
    await waitFor(() => {
      expect(repo.typeDefinitions?.seedsByKey.has(typeSeed.seedKey)).toBe(true)
    })

    repo.scheduleWorkspaceSeedMaterialization(WS, false)
    await waitForMaterialization(async () => {
      await repo.awaitSeedMaterialization()
      const row = await sharedDb.db.getOptional<{deleted: number}>(
        'SELECT deleted FROM blocks WHERE id = ?', [typeDefinitionBlockId(WS, typeSeed.seedKey)],
      )
      expect(row?.deleted).toBe(0)
    })
  })

  it('reschedules when a type seed id de-collides, even with the key set unchanged', async () => {
    await insertEditorMembership()
    await repo.whenPropertyDefinitionsReady(WS)

    // Two type seeds sharing a membership id but with distinct keys: winner-resolved
    // to the lowest key (seedA), so seedA backs and the id-loser seedB does not.
    const seedA = seedType({seedKey: 'system:test/type/a', revision: 1, id: 'dup', label: 'A'})
    const seedBContested = seedType({seedKey: 'system:test/type/b', revision: 1, id: 'dup', label: 'B'})
    repo.setRuntimeContributions(typeSeedsFacet, 'contested', [seedA, seedBContested])
    // Gate on the test seeds' own keys, not a total count: post-C4a the registry
    // also carries the kernel type seeds (`system:kernel-data/type/*`), so an
    // absolute `seedsByKey.size` would double-count them.
    await waitFor(() => {
      expect(repo.typeDefinitions?.seedsByKey.get('system:test/type/a')).toBe(seedA)
      expect(repo.typeDefinitions?.seedsByKey.get('system:test/type/b')).toBe(seedBContested)
    })
    // The winner (seedA) is backed via the auto-reschedule; the id-loser (seedB) is not.
    await waitForMaterialization(async () => {
      await repo.awaitSeedMaterialization()
      const rowA = await sharedDb.db.getOptional<{deleted: number}>(
        'SELECT deleted FROM blocks WHERE id = ?', [typeDefinitionBlockId(WS, seedA.seedKey)])
      expect(rowA?.deleted).toBe(0)
    })
    expect(await sharedDb.db.getOptional('SELECT id FROM blocks WHERE id = ?',
      [typeDefinitionBlockId(WS, seedBContested.seedKey)])).toBeNull()

    // De-collide B's id WITHOUT changing the key set. Materializability changed
    // (seedB becomes its own winner), so the reschedule trigger must fire on the id
    // change alone — a key-set-only diff would miss it and leave seedB unbacked.
    // NOTE: no explicit schedule here — this relies on the applyTypesAndSchemas
    // auto-reschedule, which is the mechanism under test.
    const seedBFixed = seedType({seedKey: 'system:test/type/b', revision: 1, id: 'dup-b', label: 'B'})
    repo.setRuntimeContributions(typeSeedsFacet, 'contested', [seedA, seedBFixed])

    await waitForMaterialization(async () => {
      await repo.awaitSeedMaterialization()
      const rowA = await sharedDb.db.getOptional<{deleted: number}>(
        'SELECT deleted FROM blocks WHERE id = ?', [typeDefinitionBlockId(WS, seedA.seedKey)])
      const rowB = await sharedDb.db.getOptional<{deleted: number}>(
        'SELECT deleted FROM blocks WHERE id = ?', [typeDefinitionBlockId(WS, seedBFixed.seedKey)])
      expect(rowA?.deleted).toBe(0)
      expect(rowB?.deleted).toBe(0)
    })
  })

  it('withholds a contested-KEY seed from materialization, then backs it once the key de-collides', async () => {
    await insertEditorMembership()
    await repo.whenPropertyDefinitionsReady(WS)

    // Two contributions sharing a seed KEY (distinct ids). `indexSeedsByKey` keeps
    // the first and flags the key contested; the registry collapses them, so the
    // materializer's own `assertUniqueSeedKeys` never sees the duplicate. The
    // scheduled pass must still withhold the order-dependent backing row.
    const DUP_KEY = 'system:test/type/dup'
    const first = seedType({seedKey: DUP_KEY, revision: 1, id: 'dup-first', label: 'First'})
    const second = seedType({seedKey: DUP_KEY, revision: 1, id: 'dup-second', label: 'Second'})
    const backingId = typeDefinitionBlockId(WS, DUP_KEY)
    repo.setRuntimeContributions(typeSeedsFacet, 'contested-key', [first, second])
    // The two same-key contributions collapse to one (keep-first); assert that
    // survivor directly rather than a total `seedsByKey.size`, which post-C4a also
    // counts the kernel type seeds (`system:kernel-data/type/*`).
    await waitFor(() => {
      expect(repo.typeDefinitions?.seedsByKey.get(DUP_KEY)).toBe(first)
      expect(repo.typeDefinitions?.contestedSeedKeys.has(DUP_KEY)).toBe(true)
    })

    // Force a pass while contested: nothing is written (the keep-first winner is
    // withheld, not persisted), even though `seedsByKey` holds it. The absence
    // below is only evidence if the pass actually RAN first — a bare drain here
    // returns before it starts, making this assertion vacuous.
    await withSeedPassSettled(() => repo.scheduleWorkspaceSeedMaterialization(WS, false))
    expect(await sharedDb.db.getOptional('SELECT id FROM blocks WHERE id = ?', [backingId])).toBeNull()

    // De-collide by dropping the duplicate. `seedsByKey` is byte-identical (the
    // survivor WAS the kept first), so only the contested-set diff can fire the
    // reschedule — no explicit schedule here, this rides the applyTypesAndSchemas
    // auto-reschedule under test.
    repo.setRuntimeContributions(typeSeedsFacet, 'contested-key', [first])
    await waitFor(() => expect(repo.typeDefinitions?.contestedSeedKeys.has(DUP_KEY)).toBe(false))
    await waitForMaterialization(async () => {
      await repo.awaitSeedMaterialization()
      const row = await sharedDb.db.getOptional<{deleted: number}>(
        'SELECT deleted FROM blocks WHERE id = ?', [backingId])
      expect(row?.deleted).toBe(0)
    })
  })

  it('withholds all backing when the id-winner’s own key is contested', async () => {
    await insertEditorMembership()
    await repo.whenPropertyDefinitionsReady(WS)

    // A & B share KEY k1 (→ k1 key-contested, A kept first); A & C share membership id
    // 'x'. id 'x' winner-resolves to A (lowest key, k1 < k2) — but A's key is
    // contested, so `materializingTypeSeeds` withholds it. C (the id-'x' loser) never
    // materializes either. Nothing gets a backing row until the mess is resolved —
    // materializing the loser C would orphan a block the winner's id doesn't reference.
    const K1 = 'system:test/type/k1'
    const K2 = 'system:test/type/k2'
    const seedA = seedType({seedKey: K1, revision: 1, id: 'x', label: 'A'})
    const seedB = seedType({seedKey: K1, revision: 1, id: 'y', label: 'B'})
    const seedC = seedType({seedKey: K2, revision: 1, id: 'x', label: 'C'})
    repo.setRuntimeContributions(typeSeedsFacet, 'triple', [seedA, seedB, seedC])
    await waitFor(() => {
      expect(repo.typeDefinitions?.contestedSeedKeys.has(K1)).toBe(true)
      // id 'x' resolves to A's key (k1), the winner — but that key is contested.
      expect(repo.typeDefinitions?.seedKeyById.get('x')).toBe(K1)
    })

    // Same as above: fence on the pass having run, or the absences below prove
    // nothing — and the pass outlives this test, which is the last one to
    // schedule, leaving it to write into the next test's reset database.
    await withSeedPassSettled(() => repo.scheduleWorkspaceSeedMaterialization(WS, false))
    // Neither the contested-key winner (K1) nor the id-loser (K2) gets a backing row.
    expect(await sharedDb.db.getOptional('SELECT id FROM blocks WHERE id = ?',
      [typeDefinitionBlockId(WS, K1)])).toBeNull()
    expect(await sharedDb.db.getOptional('SELECT id FROM blocks WHERE id = ?',
      [typeDefinitionBlockId(WS, K2)])).toBeNull()
  })

  it('auto-contributes and materializes a type’s inline own-owned property (never seeded separately)', async () => {
    await insertEditorMembership()
    await repo.whenPropertyDefinitionsReady(WS)

    const inlineProp = seedProperty({
      seedKey: 'system:demo/property/color',
      revision: 1,
      name: 'demo:color',
      preset: 'optional-string',
      defaultValue: undefined,
      changeScope: ChangeScope.BlockDefault,
    })
    const demoType = seedType({
      seedKey: 'system:demo/type/widget', revision: 1, id: 'demo-widget', label: 'Widget',
      properties: [inlineProp],
    })
    // Only the TYPE is contributed — the property is embedded in `properties` but is
    // NOT separately contributed to `definitionSeedsFacet`. The harvest closes that gap.
    repo.setRuntimeContributions(typeSeedsFacet, 'demo', [demoType])

    // The embedded property was harvested into the property registry (so its schema
    // resolves for anything typed with it)...
    await waitFor(() => {
      expect(repo.propertyDefinitions?.seedsByKey.has('system:demo/property/color')).toBe(true)
    })
    // ...and it materializes a backing block by the same path as any property seed, so
    // the type's block-type:properties ref resolves instead of dangling.
    await waitForMaterialization(async () => {
      await repo.awaitSeedMaterialization()
      const propRow = await sharedDb.db.getOptional<{deleted: number}>(
        'SELECT deleted FROM blocks WHERE id = ?',
        [propertyDefinitionBlockId(WS, 'system:demo/property/color')])
      const typeRow = await sharedDb.db.getOptional<{deleted: number}>(
        'SELECT deleted FROM blocks WHERE id = ?',
        [typeDefinitionBlockId(WS, 'system:demo/type/widget')])
      expect(propRow?.deleted).toBe(0)
      expect(typeRow?.deleted).toBe(0)
    })
  })

  /** The pass's own `PendingIdleJobs` instance, for the two drain tests below —
   *  they assert on WHY a drain returned, which the public helpers don't say. */
  const seedJobs = (): PendingIdleJobs => (repo as unknown as {
    seedMaterializationJobs: PendingIdleJobs
  }).seedMaterializationJobs

  /** Get a pass into the pending set with NO membership row, so it reaches the
   *  subscription wait for a row only sync could deliver — which in a fixture is
   *  never. `size > 0` rather than `parkedSize`: the drain under test must cover
   *  the job whether it is already parked or still reading the membership table
   *  on its way there. */
  const startParkedPass = async (): Promise<void> => {
    await repo.whenPropertyDefinitionsReady(WS)
    repo.scheduleWorkspaceSeedMaterialization(WS, false)
    await waitForMaterialization(async () => expect(seedJobs().size).toBeGreaterThan(0))
  }

  /** A drain resolves the test's flag; the poll is what fails when it doesn't.
   *  Awaiting the drain directly would report the hang as this file's timeout,
   *  which is the unreadable failure #1015 is about. */
  const expectDrainReturns = async (drain: () => Promise<void>): Promise<void> => {
    let done = false
    const draining = drain().then(() => { done = true })
    await waitForMaterialization(async () => expect(done).toBe(true))
    await draining
    // It returned because the pass is PARKED, not because the job had finished:
    // delete the park accounting and the drain hangs again rather than passing.
    expect(seedJobs().parkedSize).toBeGreaterThan(0)
  }

  // #1015 — both drains below would otherwise hang on this workspace's
  // membership wait.
  it('drains while the pass is parked on a membership row that never arrives', async () => {
    await startParkedPass()
    await expectDrainReturns(() => repo.awaitSeedMaterialization())
  })

  it('drains deferred work as a whole while the pass is parked', async () => {
    await startParkedPass()
    await expectDrainReturns(() => repo.awaitDeferredWork())
  })
})

describe('seed definition write guard (tx layer)', () => {
  it('allows outline preference edits, undo, and returning to the code default', async () => {
    await materializePropertySeeds(repo, WS, [seed])
    const id = propertyDefinitionBlockId(WS, seed.seedKey)
    const canonical = canonicalPropertySeedProperties(seed)
    await repo.tx(tx => tx.setProperty(id, propertyHideInOutlineProp, true), {scope: ChangeScope.BlockDefault})
    expect((await repo.load(id))!.properties).toEqual({...canonical, [propertyHideInOutlineProp.name]: true})
    await repo.undo()
    expect((await repo.load(id))!.properties).toEqual(canonical)
    await repo.redo()
    expect((await repo.load(id))!.properties).toEqual({...canonical, [propertyHideInOutlineProp.name]: true})
    await repo.tx(tx => tx.setProperty(id, propertyHideInOutlineProp, false), {scope: ChangeScope.BlockDefault})
    await materializePropertySeeds(repo, WS, [seed])
    expect((await repo.load(id))!.properties).toEqual({...canonical, [propertyHideInOutlineProp.name]: false})
    await repo.tx(tx => tx.update(id, {properties: canonical}), {scope: ChangeScope.BlockDefault})
    expect((await repo.load(id))!.properties).toEqual(canonical)
  })

  it.each([
    {label: 'another property alongside the preference', extra: {[propertyNameProp.name]: 'hacked', [propertyHideInOutlineProp.name]: true}},
    {label: 'an invalid outline preference', extra: {[propertyHideInOutlineProp.name]: 'invalid'}},
  ])('rejects $label without changing the seed', async ({extra}) => {
    await materializePropertySeeds(repo, WS, [seed])
    const id = propertyDefinitionBlockId(WS, seed.seedKey)
    const canonical = canonicalPropertySeedProperties(seed)
    await expect(repo.tx(tx => tx.update(id, {properties: {...canonical, ...extra}}),
      {scope: ChangeScope.BlockDefault})).rejects.toThrow(SeededDefinitionWriteError)
    expect((await repo.load(id))!.properties).toEqual(canonical)
  })

  it('does not allow the property outline preference on a code-driven type', async () => {
    await materializeTypeSeeds(repo, WS, [typeSeed])
    const id = typeDefinitionBlockId(WS, typeSeed.seedKey)
    await expect(repo.tx(tx => tx.setProperty(id, propertyHideInOutlineProp, true),
      {scope: ChangeScope.BlockDefault})).rejects.toThrow(SeededDefinitionWriteError)
  })

  it('rejects user-scope bag edits and deletes of a materialized seed block', async () => {
    await materializePropertySeeds(repo, WS, [seed])
    const id = propertyDefinitionBlockId(WS, seed.seedKey)

    await expect(repo.tx(
      tx => tx.update(id, {
        properties: {...canonicalPropertySeedProperties(seed), [propertyNameProp.name]: 'hacked'},
      }),
      {scope: ChangeScope.BlockDefault},
    )).rejects.toThrow(SeededDefinitionWriteError)

    await expect(repo.tx(
      tx => tx.setProperty(id, propertyHiddenProp, false),
      {scope: ChangeScope.BlockDefault},
    )).rejects.toThrow(SeededDefinitionWriteError)

    // The outline delete key routes here (core.delete runs under BlockDefault).
    await expect(repo.tx(
      tx => tx.delete(id),
      {scope: ChangeScope.BlockDefault},
    )).rejects.toThrow(SeededDefinitionWriteError)

    const row = await sharedDb.db.get<{deleted: number; properties_json: string}>(
      'SELECT deleted, properties_json FROM blocks WHERE id = ?', [id],
    )
    expect(row.deleted).toBe(0)
    expect(JSON.parse(row.properties_json)).toEqual(canonicalPropertySeedProperties(seed))
  })

  it('rejects a user-scope create that forges a provenance-valid seed row', async () => {
    // The deterministic id is publicly computable (uuidv5 of
    // `workspaceId:seedKey`), so without a create-side guard a user-scope
    // caller could author the row BEFORE materialization runs — and the
    // materialization probe would then trust the forged bag forever (live
    // row → skipped, payloads never repaired). Found by definitionSeeds.fuzz.
    const id = propertyDefinitionBlockId(WS, seed.seedKey)
    await expect(repo.tx(async tx => {
      await tx.create({
        id,
        workspaceId: WS,
        parentId: propertiesPageBlockId(WS),
        orderKey: 'a0',
        content: seed.name,
        properties: canonicalPropertySeedProperties(seed),
      })
    }, {scope: ChangeScope.BlockDefault})).rejects.toThrow(SeededDefinitionWriteError)
    expect(await sharedDb.db.getOptional('SELECT id FROM blocks WHERE id = ?', [id])).toBeNull()
  })

  it('rejects a user-scope update that makes an occupant row provenance-valid', async () => {
    // The third forge direction: create a PLAIN row at the deterministic id
    // (legal — it is just a block), then write the canonical bag onto it.
    // The old per-primitive guards checked only the `before` row and let
    // this through; the commit-time check over the snapshots map rejects a
    // row BECOMING a valid seeded definition under user scope.
    const id = propertyDefinitionBlockId(WS, seed.seedKey)
    await repo.tx(async tx => {
      await tx.create({
        id,
        workspaceId: WS,
        parentId: propertiesPageBlockId(WS),
        orderKey: 'a0',
        content: 'innocent occupant',
        properties: {},
      })
    }, {scope: ChangeScope.BlockDefault})

    await expect(repo.tx(
      tx => tx.update(id, {properties: canonicalPropertySeedProperties(seed)}),
      {scope: ChangeScope.BlockDefault},
    )).rejects.toThrow(SeededDefinitionWriteError)
    const row = await sharedDb.db.get<{properties_json: string}>(
      'SELECT properties_json FROM blocks WHERE id = ?', [id],
    )
    expect(JSON.parse(row.properties_json)).toEqual({})
  })

  it('rejects a user-scope createOrGet insert of a provenance-valid seed row', async () => {
    // createOrGet's insert path builds the same row shape as create — the
    // old per-primitive guard covered only create. The
    // commit-time check sees the insert's snapshot like any other write.
    const id = propertyDefinitionBlockId(WS, seed.seedKey)
    await expect(repo.tx(async tx => {
      await tx.createOrGet({
        id,
        workspaceId: WS,
        parentId: propertiesPageBlockId(WS),
        orderKey: 'a0',
        content: seed.name,
        properties: canonicalPropertySeedProperties(seed),
      })
    }, {scope: ChangeScope.BlockDefault})).rejects.toThrow(SeededDefinitionWriteError)
    expect(await sharedDb.db.getOptional('SELECT id FROM blocks WHERE id = ?', [id])).toBeNull()
  })

  it('rejects a user-scope restore patch that makes a tombstoned occupant provenance-valid', async () => {
    // The dual of restore-tamper: the tombstone is a PLAIN occupant of the
    // deterministic id, and the patch writes the canonical bag in — the
    // resulting row, not the before row, is what forges.
    const id = propertyDefinitionBlockId(WS, seed.seedKey)
    await repo.tx(async tx => {
      await tx.create({
        id,
        workspaceId: WS,
        parentId: propertiesPageBlockId(WS),
        orderKey: 'a0',
        content: 'placeholder',
        properties: {},
      })
      await tx.delete(id)
    }, {scope: ChangeScope.BlockDefault})

    await expect(repo.tx(
      tx => tx.restore(id, {properties: canonicalPropertySeedProperties(seed)}),
      {scope: ChangeScope.BlockDefault},
    )).rejects.toThrow(SeededDefinitionWriteError)
    const row = await sharedDb.db.get<{deleted: number; properties_json: string}>(
      'SELECT deleted, properties_json FROM blocks WHERE id = ?', [id],
    )
    expect(row.deleted).toBe(1)
    expect(JSON.parse(row.properties_json)).toEqual({})
  })

  it('rejects a user-scope restore that rewrites a tombstoned seed bag', async () => {
    // `restore` accepts a properties patch — without a guard it was the one
    // bag-write path a user-scope caller could still reach (tombstone the
    // row via Automation/sync, then resurrect it with a forged bag). A
    // PLAIN restore stays allowed: it keeps the code-owned bag intact.
    // Found by definitionSeeds.fuzz.
    await materializePropertySeeds(repo, WS, [seed])
    const id = propertyDefinitionBlockId(WS, seed.seedKey)
    await repo.tx(tx => tx.delete(id), {scope: ChangeScope.Automation})

    await expect(repo.tx(
      tx => tx.restore(id, {
        properties: {
          ...canonicalPropertySeedProperties(seed),
          [propertyNameProp.name]: 'forged',
        },
      }),
      {scope: ChangeScope.BlockDefault},
    )).rejects.toThrow(SeededDefinitionWriteError)
    const tampered = await sharedDb.db.get<{deleted: number; properties_json: string}>(
      'SELECT deleted, properties_json FROM blocks WHERE id = ?', [id],
    )
    expect(tampered.deleted).toBe(1)
    expect(JSON.parse(tampered.properties_json)).toEqual(canonicalPropertySeedProperties(seed))

    await repo.tx(tx => tx.restore(id), {scope: ChangeScope.BlockDefault})
    const restored = await sharedDb.db.get<{deleted: number; properties_json: string}>(
      'SELECT deleted, properties_json FROM blocks WHERE id = ?', [id],
    )
    expect(restored.deleted).toBe(0)
    expect(JSON.parse(restored.properties_json)).toEqual(canonicalPropertySeedProperties(seed))
  })

  it('allows system (Automation) bag writes so materialization/upgrades work', async () => {
    await materializePropertySeeds(repo, WS, [seed])
    const id = propertyDefinitionBlockId(WS, seed.seedKey)
    await expect(repo.tx(
      tx => tx.update(id, {
        properties: {
          ...canonicalPropertySeedProperties(seed),
          [seedRevisionProp.name]: seedRevisionProp.codec.encode(3),
        },
      }),
      {scope: ChangeScope.Automation},
    )).resolves.toBeUndefined()
  })

  it('does not block user-scope bag writes on a non-seed block', async () => {
    const plainId = await repo.mutate.createChild({parentId: propertiesPageBlockId(WS)})
    await expect(repo.tx(
      tx => tx.update(plainId, {properties: {types: ['note']}}),
      {scope: ChangeScope.BlockDefault},
    )).resolves.toBeUndefined()
  })

  it('an outline subtree-delete of a page containing a seed definition aborts the whole tx atomically', async () => {
    // The guard is primitive-agnostic (assertNoSeedDefinitionWrites runs
    // once over the tx's whole snapshots map), so it also catches a seed
    // row tombstoned TRANSITIVELY by `repo.mutate.delete`'s subtree cascade
    // (`core.delete` → softDeleteSubtree, mutators.ts:222-246) — not just a
    // direct `tx.delete` on the seed's own id. That cascade is exactly the
    // outline delete key's path (txEngine.ts:117's own rationale names it).
    //
    // Deliberately characterized here as correct-but-hostile UX: a user who
    // deletes an ordinary page/section that happens to contain a seeded
    // definition somewhere in its subtree gets the ENTIRE delete rejected
    // and rolled back, with no indication which descendant blocked it.
    // Softening this product-side (e.g. skipping seed rows during subtree
    // delete instead of aborting the whole operation) is a flagged OPEN
    // decision — NOT implemented here.
    await materializePropertySeeds(repo, WS, [seed])
    const id = propertyDefinitionBlockId(WS, seed.seedKey)
    const pageId = await repo.mutate.createChild({parentId: propertiesPageBlockId(WS), content: 'a page'})
    await repo.tx(tx => tx.move(id, {parentId: pageId, orderKey: 'a0'}), {scope: ChangeScope.BlockDefault})

    await expect(repo.mutate.delete({id: pageId})).rejects.toThrow(SeededDefinitionWriteError)

    const pageRow = await sharedDb.db.get<{deleted: number}>('SELECT deleted FROM blocks WHERE id = ?', [pageId])
    expect(pageRow.deleted, 'the page itself rolled back, not just the seed').toBe(0)
    const seedRow = await sharedDb.db.get<{deleted: number; properties_json: string}>(
      'SELECT deleted, properties_json FROM blocks WHERE id = ?', [id],
    )
    expect(seedRow.deleted).toBe(0)
    expect(JSON.parse(seedRow.properties_json)).toEqual(canonicalPropertySeedProperties(seed))
  })

  it('merge of a propertyless sibling into a seed definition succeeds (content-only merge is a legal edit)', async () => {
    // `core.merge` (blockMerge.ts) writes `into`'s content AND properties in
    // one `tx.update`. mergeProperties(into.properties, from.properties)
    // with an EMPTY `from` bag never touches a key the guard would see as
    // changed, so this is legal even though the seed is the merge target —
    // matching the fuzzer's prediction (definitionSeeds.fuzz.test.ts
    // `mergeIntoSeed` with `nonEmptyBag: false`). If a donor with a
    // non-empty bag were merged in instead, mergeProperties would copy its
    // from-only keys into `into` and the guard would reject it — see the
    // `nonEmptyBag: true` fuzzer case for that direction.
    await materializePropertySeeds(repo, WS, [seed])
    const id = propertyDefinitionBlockId(WS, seed.seedKey)
    const siblingId = await repo.mutate.createChild({
      parentId: propertiesPageBlockId(WS), content: ' (extra note)',
    })

    await expect(repo.mutate.merge({intoId: id, fromId: siblingId})).resolves.toBeUndefined()

    const seedRow = await sharedDb.db.get<{content: string; properties_json: string}>(
      'SELECT content, properties_json FROM blocks WHERE id = ?', [id],
    )
    expect(seedRow.content).toBe(`${seed.name} (extra note)`)
    expect(JSON.parse(seedRow.properties_json)).toEqual(canonicalPropertySeedProperties(seed))
    const siblingRow = await sharedDb.db.get<{deleted: number}>(
      'SELECT deleted FROM blocks WHERE id = ?', [siblingId],
    )
    expect(siblingRow.deleted, 'the donor was tombstoned by the merge').toBe(1)
  })
})

describe('a declared seed whose row lost its seed marker', () => {
  /** Damage a materialized row, then reopen the workspace over it. */
  const reopenOver = async (
    id: string, edit: (bag: Record<string, unknown>) => void, typeSeeds: readonly TypeSeedDeclaration[] = [],
  ): Promise<void> => {
    await damageRow(id, edit)
    await releaseRepo(repo)
    repo = createTestRepo({db: sharedDb.db}).repo
    repo.setActiveWorkspaceId(WS)
    if (typeSeeds.length > 0) repo.setRuntimeContributions(typeSeedsFacet, 'test-type-seed', typeSeeds)
    await repo.whenPropertyDefinitionsReady(WS)
  }
  const typesDefinitionId = propertyDefinitionBlockId(WS, typesProp.seedKey)
  const stripMarker = (bag: Record<string, unknown>): void => { delete bag[seedKeyProp.name] }
  const storedRow = (id: string) => sharedDb.db.get<{deleted: number; properties_json: string}>(
    'SELECT deleted, properties_json FROM blocks WHERE id = ?', [id])

  it.each([
    {label: 'stripped', edit: stripMarker},
    {label: 'stripped and renamed', edit: (bag: Record<string, unknown>) => {
      stripMarker(bag)
      bag[propertyNameProp.name] = 'renamed'
    }},
    {label: 'untagged', edit: (bag: Record<string, unknown>) => { bag[typesProp.name] = [PAGE_TYPE] }},
  ])('keeps the built-in property writable: $label', async ({edit}) => {
    await materializePropertySeeds(repo, WS, [typesProp])
    await reopenOver(typesDefinitionId, edit)

    const blockId = await repo.mutate.createChild({parentId: propertiesPageBlockId(WS), content: 'a block'})
    await repo.addType(blockId, PAGE_TYPE)
    expect(getBlockTypes((await repo.load(blockId))!)).toContain(PAGE_TYPE)
  })

  it('refuses user edits and deletes of the row, and still takes its outline preference', async () => {
    await materializePropertySeeds(repo, WS, [typesProp])
    await reopenOver(typesDefinitionId, stripMarker)
    const before = await storedRow(typesDefinitionId)
    const userWrite = (fn: Parameters<Repo['tx']>[0]) => repo.tx(fn, {scope: ChangeScope.BlockDefault})

    await expect(userWrite(tx => tx.setProperty(typesDefinitionId, propertyNameProp, 'hacked')))
      .rejects.toThrow(SeededDefinitionWriteError)
    await expect(userWrite(tx => tx.delete(typesDefinitionId))).rejects.toThrow(SeededDefinitionWriteError)
    expect(await storedRow(typesDefinitionId)).toEqual(before)

    await userWrite(tx => tx.setProperty(typesDefinitionId, propertyHideInOutlineProp, true))
    expect(JSON.parse((await storedRow(typesDefinitionId)).properties_json))
      .toEqual({...JSON.parse(before.properties_json), [propertyHideInOutlineProp.name]: true})
  })

  it('refuses a user write that creates a row at a declared seed id, marker or not', async () => {
    await repo.whenPropertyDefinitionsReady(WS)
    await expect(repo.tx(tx => tx.create({
      id: typesDefinitionId,
      workspaceId: WS,
      parentId: propertiesPageBlockId(WS),
      orderKey: 'a0',
      content: 'no marker',
    }), {scope: ChangeScope.BlockDefault})).rejects.toThrow(SeededDefinitionWriteError)
  })

  it('keeps a type bound to its row, and refuses user edits of it', async () => {
    const id = typeDefinitionBlockId(WS, typeSeed.seedKey)
    await materializeTypeSeeds(repo, WS, [typeSeed])
    await reopenOver(id, stripMarker, [typeSeed])

    await vi.waitFor(() => expect(repo.typeDefinitions?.definitionsByBlockId.has(id)).toBe(true))
    expect(repo.typeDefinitions?.blockIdByTypeId.get(typeSeed.id)).toBe(id)
    expect(repo.types.has(id)).toBe(false)
    await expect(repo.tx(tx => tx.setProperty(id, blockTypeColorProp, 'blue'), {scope: ChangeScope.BlockDefault}))
      .rejects.toThrow(SeededDefinitionWriteError)
  })
})

describe('type definition materialization', () => {
  it('canonicalTypeSeedProperties encodes identity/display facts, is provenance-valid, and carries only block-type membership', () => {
    const id = typeDefinitionBlockId(WS, typeSeed.seedKey)
    const bag = canonicalTypeSeedProperties(typeSeed, WS)

    expect(isValidSeededDefinition({id, workspaceId: WS, properties: bag})).toBe(true)
    expect(blockTypeLabelProp.codec.decode(bag[blockTypeLabelProp.name])).toBe(typeSeed.label)
    expect(blockTypeTypeIdProp.codec.decode(bag[blockTypeTypeIdProp.name])).toBe(typeSeed.id)
    expect(seedKeyProp.codec.decode(bag[seedKeyProp.name])).toBe(typeSeed.seedKey)
    expect(seedRevisionProp.codec.decode(bag[seedRevisionProp.name])).toBe(typeSeed.revision)
    expect(blockTypeDescriptionProp.codec.decode(bag[blockTypeDescriptionProp.name])).toBe(typeSeed.description)
    expect(blockTypeColorProp.codec.decode(bag[blockTypeColorProp.name])).toBe(typeSeed.color)
    expect(blockTypeHideFromCompletionProp.codec.decode(bag[blockTypeHideFromCompletionProp.name])).toBe(true)
    expect(bag).not.toHaveProperty(blockTypeHideFromBlockDisplayProp.name)
    expect(bag).not.toHaveProperty(aliasesProp.name)
    // Membership is BLOCK_TYPE_TYPE only — a code type is not a navigable page.
    expect(getBlockTypes({properties: bag})).toEqual([BLOCK_TYPE_TYPE])
    // No `properties` on this seed → no on-block refs field at all.
    expect(bag).not.toHaveProperty(blockTypePropertiesProp.name)
  })

  it('canonicalTypeSeedProperties encodes block-type:properties as per-property deterministic backing-block refs', () => {
    const propA = seedProperty({seedKey: 'system:test/property/pa', revision: 1, name: 'test:pa', preset: 'optional-string', defaultValue: undefined, changeScope: ChangeScope.BlockDefault})
    const propB = seedProperty({seedKey: 'system:test/property/pb', revision: 1, name: 'test:pb', preset: 'optional-string', defaultValue: undefined, changeScope: ChangeScope.BlockDefault})
    const withProps = seedType({
      seedKey: 'system:test/type/carrier', revision: 1, id: 'carrier', label: 'Carrier',
      properties: [propA, propB],
    })
    // Refs are the properties' backing-block ids, in declaration order.
    expect(blockTypePropertiesProp.codec.decode(canonicalTypeSeedProperties(withProps, WS)[blockTypePropertiesProp.name]))
      .toEqual([propertyDefinitionBlockId(WS, propA.seedKey), propertyDefinitionBlockId(WS, propB.seedKey)])
    // Workspace-scoped: a different workspace derives different backing ids (else
    // every workspace's type block would point at one workspace's property blocks).
    expect(blockTypePropertiesProp.codec.decode(canonicalTypeSeedProperties(withProps, OTHER_WS)[blockTypePropertiesProp.name]))
      .toEqual([propertyDefinitionBlockId(OTHER_WS, propA.seedKey), propertyDefinitionBlockId(OTHER_WS, propB.seedKey)])
  })

  it('materializes block-type:properties refs onto the backing block (workspaceId threaded through the pass)', async () => {
    const prop = seedProperty({seedKey: 'system:test/property/pc', revision: 1, name: 'test:pc', preset: 'optional-string', defaultValue: undefined, changeScope: ChangeScope.BlockDefault})
    const withProps = seedType({
      seedKey: 'system:test/type/holder', revision: 1, id: 'holder', label: 'Holder', properties: [prop],
    })
    await materializeTypeSeeds(repo, WS, [withProps])
    const row = repo.block(typeDefinitionBlockId(WS, withProps.seedKey)).peek()
    expect(blockTypePropertiesProp.codec.decode(row!.properties[blockTypePropertiesProp.name]))
      .toEqual([propertyDefinitionBlockId(WS, prop.seedKey)])
  })

  it('canonicalTypeSeedProperties skips a malformed (non-object) property entry instead of throwing', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const goodProp = seedProperty({seedKey: 'system:test/property/pg', revision: 1, name: 'test:pg', preset: 'optional-string', defaultValue: undefined, changeScope: ChangeScope.BlockDefault})
    // A dynamic contribution can smuggle a primitive past isTypeSeedDeclaration's
    // array-only check; the bag builder must skip it (a `'seedKey' in <primitive>`
    // would throw and abort the whole workspace's materialization pass).
    const malformed = {
      ...seedType({seedKey: 'system:test/type/malformed', revision: 1, id: 'malformed', label: 'Malformed'}),
      properties: ['not-an-object', goodProp],
    } as unknown as TypeSeedDeclaration
    const bag = canonicalTypeSeedProperties(malformed, WS)
    // No throw, and only the well-formed seeded property is referenced.
    expect(blockTypePropertiesProp.codec.decode(bag[blockTypePropertiesProp.name]))
      .toEqual([propertyDefinitionBlockId(WS, goodProp.seedKey)])
  })

  it('canonicalTypeSeedProperties warns without throwing on a skipped record entry with a non-serializable value', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    // A record-shaped entry lacking a /property/ seed key but carrying a bigint —
    // the skip-path warn must not JSON.stringify it (that throws on bigint/circular
    // and would re-abort the pass the guard exists to protect).
    const withBadRecord = {
      ...seedType({seedKey: 'system:test/type/badrec', revision: 1, id: 'badrec', label: 'BadRec'}),
      properties: [{name: 'weird', big: 10n}],
    } as unknown as TypeSeedDeclaration
    expect(() => canonicalTypeSeedProperties(withBadRecord, WS)).not.toThrow()
  })

  it('materializes the backing block under Types, bare (no PAGE_TYPE, no alias), and is idempotent', async () => {
    const id = typeDefinitionBlockId(WS, typeSeed.seedKey)
    expect(await materializeTypeSeeds(repo, WS, [typeSeed]))
      .toEqual({created: 1, restored: 0, skippedReadOnly: false})

    const row = repo.block(id).peek()
    expect(row).toBeTruthy()
    expect(row!.parentId).toBe(typesPageBlockId(WS))
    // Proves the typeify carve-out fired: a plain block-type block would have
    // picked up PAGE_TYPE + an alias (see the control test below).
    expect(getBlockTypes(row!)).toContain(BLOCK_TYPE_TYPE)
    expect(getBlockTypes(row!)).not.toContain(PAGE_TYPE)
    expect(getAliases(row!)).toEqual([])

    expect(await materializeTypeSeeds(repo, WS, [typeSeed]))
      .toEqual({created: 0, restored: 0, skippedReadOnly: false})
  })

  it('restores a tombstoned backing block', async () => {
    await materializeTypeSeeds(repo, WS, [typeSeed])
    const id = typeDefinitionBlockId(WS, typeSeed.seedKey)
    await repo.tx(tx => tx.delete(id), {scope: ChangeScope.Automation})

    expect(await materializeTypeSeeds(repo, WS, [typeSeed]))
      .toEqual({created: 0, restored: 1, skippedReadOnly: false})
    const row = await sharedDb.db.get<{deleted: number}>('SELECT deleted FROM blocks WHERE id = ?', [id])
    expect(row.deleted).toBe(0)
  })

  it('skips read-only repos explicitly', async () => {
    repo.setReadOnly(true)
    expect(await materializeTypeSeeds(repo, WS, [typeSeed]))
      .toEqual({created: 0, restored: 0, skippedReadOnly: true})
    expect(await sharedDb.db.getOptional('SELECT id FROM blocks WHERE id = ?', [typeDefinitionBlockId(WS, typeSeed.seedKey)]))
      .toBeNull()
  })

  it('rejects a live deterministic-id occupant from another workspace (cross-workspace guard is wired)', async () => {
    const id = typeDefinitionBlockId(WS, typeSeed.seedKey)
    await repo.tx(tx => tx.create({
      id,
      workspaceId: OTHER_WS,
      parentId: null,
      orderKey: 'a0',
      content: 'foreign live row',
    }), {scope: ChangeScope.BlockDefault, allowUnloadedWorkspace: true})

    await expect(materializeTypeSeeds(repo, WS, [typeSeed])).rejects.toThrow(
      `seed id ${id} belongs to workspace ${OTHER_WS}`,
    )
  })

  it('writes nothing, the parent page included, when the generation aborts during the probe', async () => {
    // The switch-away window: the abort lands AFTER the caller's pre-probe check,
    // while the seed-id probe is in flight. materializeSeeds must recheck the
    // signal and skip the write — not create a backing block in the workspace the
    // user just left (`repo.tx` pins by row workspace, not the active one).
    const controller = new AbortController()
    // The seed is fresh, so the probe finds no existing rows (empty). Abort the
    // moment it runs, simulating a switch-away in the probe's await window.
    vi.spyOn(repo.db, 'getAll').mockImplementation((async (sql: string) => {
      if (sql.includes('WHERE id IN')) controller.abort()
      return []
    }) as typeof repo.db.getAll)

    const freshWs = 'ws-abort-in-probe'
    repo.setActiveWorkspaceId(freshWs)
    expect(await materializeTypeSeeds(repo, freshWs, [typeSeed], controller.signal))
      .toEqual({created: 0, restored: 0, skippedReadOnly: false})
    for (const id of [typesPageBlockId(freshWs), typeDefinitionBlockId(freshWs, typeSeed.seedKey)]) {
      expect(await sharedDb.db.getOptional('SELECT id FROM blocks WHERE id = ?', [id])).toBeNull()
    }
  })

  it('ensures its own Types page when it does not exist yet (self-sufficient before bootstrap)', async () => {
    // A `setActiveWorkspaceId`-driven reschedule can fire the type pass before
    // bootstrap's `ensureSystemPages` creates the Types page (the type registry has
    // no priming gate). The pass must ensure its parent rather than throw
    // ParentNotFound and leave the seed unmaterialized until the next open/change.
    // This workspace never had `ensureSystemPages` run (beforeEach only ensures WS).
    const freshWs = 'ws-no-pages'
    repo.setActiveWorkspaceId(freshWs)
    expect(await sharedDb.db.getOptional('SELECT id FROM blocks WHERE id = ?',
      [typesPageBlockId(freshWs)])).toBeNull()

    expect(await materializeTypeSeeds(repo, freshWs, [typeSeed]))
      .toEqual({created: 1, restored: 0, skippedReadOnly: false})

    // The parent Types page was materialized by the pass itself...
    expect(await sharedDb.db.getOptional('SELECT id FROM blocks WHERE id = ?',
      [typesPageBlockId(freshWs)])).not.toBeNull()
    // ...and the backing block is parented under it.
    const row = await sharedDb.db.get<{parent_id: string}>(
      'SELECT parent_id FROM blocks WHERE id = ?',
      [typeDefinitionBlockId(freshWs, typeSeed.seedKey)])
    expect(row.parent_id).toBe(typesPageBlockId(freshWs))
  })

  it('skips the seed write when the generation aborts during the parent-page ensure', async () => {
    // Distinct switch-away window from the probe test above: the pre-tx check
    // passes, then `ensureParent` awaits — an abort landing THERE must still skip
    // the seed write. Abort while the parent page is loaded (inside ensureParent);
    // the pass must end before its first batch, even though the page itself gets
    // created (ensureParent ignores the signal).
    const freshWs = 'ws-abort-in-ensure'
    repo.setActiveWorkspaceId(freshWs)
    const controller = new AbortController()
    const realLoad = repo.load.bind(repo)
    vi.spyOn(repo, 'load').mockImplementation((async (
      id: string,
      opts?: {children?: boolean; ancestors?: boolean; descendants?: boolean | number},
    ) => {
      if (id === typesPageBlockId(freshWs)) {
        controller.abort()
        return null
      }
      return realLoad(id, opts)
    }) as typeof repo.load)

    expect(await materializeTypeSeeds(repo, freshWs, [typeSeed], controller.signal))
      .toEqual({created: 0, restored: 0, skippedReadOnly: false})
    // ensureParent still ran (it doesn't observe the signal), so the page exists...
    expect(await sharedDb.db.getOptional('SELECT id FROM blocks WHERE id = ?',
      [typesPageBlockId(freshWs)])).not.toBeNull()
    // ...but the aborted generation wrote no backing block.
    expect(await sharedDb.db.getOptional('SELECT id FROM blocks WHERE id = ?',
      [typeDefinitionBlockId(freshWs, typeSeed.seedKey)])).toBeNull()
  })

  it('skips the seed write when the role demotes to viewer before the first batch', async () => {
    // `ChangeScope.Automation` is permitted in read-only mode, so a demotion that
    // lands after the top-of-fn read-only check + access gate must still end the
    // pass — else a viewer gets backing rows and RLS-rejected writes. WS's Types
    // page already exists (beforeEach), so `ensureParent` is a no-op read; demote
    // during that read, still returning the real page so ensureParent doesn't try a
    // read-only-blocked create.
    const realLoad = repo.load.bind(repo)
    vi.spyOn(repo, 'load').mockImplementation((async (
      id: string,
      opts?: {children?: boolean; ancestors?: boolean; descendants?: boolean | number},
    ) => {
      if (id === typesPageBlockId(WS)) repo.setReadOnly(true)
      return realLoad(id, opts)
    }) as typeof repo.load)

    expect(await materializeTypeSeeds(repo, WS, [typeSeed]))
      .toEqual({created: 0, restored: 0, skippedReadOnly: false})
    expect(await sharedDb.db.getOptional('SELECT id FROM blocks WHERE id = ?',
      [typeDefinitionBlockId(WS, typeSeed.seedKey)])).toBeNull()
  })

  it('with revalidation on, skips a seed the live registry no longer declares (stale-snapshot guard)', async () => {
    // The scheduled path snapshots the seed set, then awaits (probe / ensure / tx
    // setup); a facet change during that window can drop a seed. The write path must
    // recheck the live registry and skip it — create/restore-only can't undo a stale
    // write, so a retired row would be republished later as a phantom block-id type.
    // Simulate the post-await state: the live registry no longer declares typeSeed.
    const emptyRegistry = buildTypeDefinitionRegistry({
      workspaceId: WS, projectedDefinitions: new Map(), seeds: [],
    })
    vi.spyOn(repo, 'typeDefinitions', 'get').mockReturnValue(emptyRegistry)

    // `revalidateAgainstRegistry: true` is what the scheduled path passes; the
    // snapshot argument still lists typeSeed, but the live registry no longer does.
    expect(await materializeTypeSeeds(repo, WS, [typeSeed], undefined, true))
      .toEqual({created: 0, restored: 0, skippedReadOnly: false})
    expect(await sharedDb.db.getOptional('SELECT id FROM blocks WHERE id = ?',
      [typeDefinitionBlockId(WS, typeSeed.seedKey)])).toBeNull()

    // Control: a direct caller (revalidation OFF) trusts its explicit array and still
    // materializes, proving the guard is scoped to the scheduled path.
    expect((await materializeTypeSeeds(repo, WS, [typeSeed])).created).toBe(1)
  })

  it('with revalidation on, skips an id-LOSER the live registry resolved against (stale-snapshot guard)', async () => {
    // A seed that was its id's sole claimant at snapshot time can be demoted to an
    // id-loser during the pass's awaits (a lower-key twin lands, taking the id). The
    // live recheck must withhold the loser — else a redundant backing block gets
    // written for an id whose winner already owns it, and this create/restore-only
    // pass can never delete it. Simulate that post-await registry: `twin` sorts BELOW
    // typeSeed's key, so it wins the shared id and typeSeed is the loser.
    const winnerKey = 'system:test/type/aaa' // sorts before typeSeed.seedKey → the winner
    const contestedRegistry = buildTypeDefinitionRegistry({
      workspaceId: WS,
      projectedDefinitions: new Map(),
      seeds: [
        typeSeed,
        seedType({seedKey: winnerKey, revision: 1, id: typeSeed.id, label: 'Twin'}),
      ],
    })
    // typeSeed lost its membership id to the lower-key twin.
    expect(contestedRegistry.seedKeyById.get(typeSeed.id)).toBe(winnerKey)
    vi.spyOn(repo, 'typeDefinitions', 'get').mockReturnValue(contestedRegistry)

    expect((await materializeTypeSeeds(repo, WS, [typeSeed], undefined, true)).created).toBe(0)
    expect(await sharedDb.db.getOptional('SELECT id FROM blocks WHERE id = ?',
      [typeDefinitionBlockId(WS, typeSeed.seedKey)])).toBeNull()
  })

  it('with revalidation on, materializes the id-WINNER of a live collision', async () => {
    // The mirror of the loser-skip guard: when this seed IS the id-winner (its key
    // sorts below the twin's), the live recheck lets it through so the id still gets
    // its one stable backing block.
    const loserKey = 'system:test/type/zzz' // sorts after typeSeed.seedKey → the loser
    const reg = buildTypeDefinitionRegistry({
      workspaceId: WS,
      projectedDefinitions: new Map(),
      seeds: [typeSeed, seedType({seedKey: loserKey, revision: 1, id: typeSeed.id, label: 'Twin'})],
    })
    expect(reg.seedKeyById.get(typeSeed.id)).toBe(typeSeed.seedKey)
    vi.spyOn(repo, 'typeDefinitions', 'get').mockReturnValue(reg)

    expect((await materializeTypeSeeds(repo, WS, [typeSeed], undefined, true)).created).toBe(1)
    expect(await sharedDb.db.getOptional<{deleted: number}>(
      'SELECT deleted FROM blocks WHERE id = ?', [typeDefinitionBlockId(WS, typeSeed.seedKey)]))
      .toMatchObject({deleted: 0})
  })

  it('with revalidation on, skips when the live declaration for the key has a new membership id', async () => {
    // The snapshot has typeSeed (id=test-widget). The live registry now maps that
    // SAME key to a replacement declaration with a new membership id (revision left
    // unchanged, so this isolates the id identity check). Writing the stale snapshot
    // would put the old id into the deterministic block; create/restore-only never
    // repairs it, so the registry would bind the new id to a row claiming the old
    // one. Skip — the dirty re-run materializes the current declaration.
    const replaced = seedType({seedKey: typeSeed.seedKey, revision: typeSeed.revision, id: 'new-widget', label: 'Renamed'})
    const replacedRegistry = buildTypeDefinitionRegistry({
      workspaceId: WS, projectedDefinitions: new Map(), seeds: [replaced],
    })
    vi.spyOn(repo, 'typeDefinitions', 'get').mockReturnValue(replacedRegistry)

    expect((await materializeTypeSeeds(repo, WS, [typeSeed], undefined, true)).created).toBe(0)
    expect(await sharedDb.db.getOptional('SELECT id FROM blocks WHERE id = ?',
      [typeDefinitionBlockId(WS, typeSeed.seedKey)])).toBeNull()
  })

  it('typeify still completes a NON-seed block-type block into a page + alias (carve-out is narrow)', async () => {
    const id = await repo.mutate.createChild({parentId: repo.typesPageId!})
    await repo.tx(async tx => {
      await repo.addTypeInTx(tx, id, BLOCK_TYPE_TYPE, {})
      await tx.setProperty(id, blockTypeLabelProp, 'Plain Type')
    }, {scope: ChangeScope.BlockDefault})

    const row = repo.block(id).peek()
    expect(getBlockTypes(row!)).toContain(PAGE_TYPE)
    expect(getAliases(row!)).toEqual(['Plain Type'])
  })

  it('flows a materialized seed through the registry to repo.types + getTypeBlockId', async () => {
    repo.setRuntimeContributions(typeSeedsFacet, 'test-type-seed', [typeSeed])
    await materializeTypeSeeds(repo, WS, [typeSeed])

    // The declared-seed contribution publishes into `repo.types` immediately
    // (independent of the block), so wait on the block-bound side of the
    // registry to prove the materialized row was actually projected.
    await waitFor(() => {
      expect(repo.userTypes.getTypeBlockId(typeSeed.id)).toBeDefined()
    }, {timeout: 3000})

    expect(repo.types.get(typeSeed.id)).toMatchObject({
      id: typeSeed.id,
      label: typeSeed.label,
      hideFromCompletion: true,
    })
    const blockId = typeDefinitionBlockId(WS, typeSeed.seedKey)
    expect(repo.userTypes.getTypeBlockId(typeSeed.id)).toBe(blockId)
    expect(repo.typeDefinitions?.blockIdByTypeId.get(typeSeed.id)).toBe(blockId)
  })

  it('winner-resolves a contested membership id (backs the lowest-key winner) and still backs the uncontested ones', async () => {
    // typeSeed + twin share an `id` but carry different keys (→ different
    // deterministic ids, so assertUniqueSeedKeys passes). `winnerTypeSeeds` backs the
    // lowest-key winner (typeSeed; 'widget' sorts before 'widget-twin') and drops the
    // loser (twin) — exactly one stable backing block per id, no order-dependent
    // phantom row on a reorder. A third, uncontested seed materializes as usual.
    const twin = seedType({
      seedKey: 'system:test/type/widget-twin', revision: 1, id: typeSeed.id, label: 'Widget Twin',
    })
    const other = seedType({
      seedKey: 'system:test/type/gadget', revision: 1, id: 'test-gadget', label: 'Gadget',
    })
    expect(await materializeTypeSeeds(repo, WS, [typeSeed, twin, other]))
      .toEqual({created: 2, restored: 0, skippedReadOnly: false})
    // The winner (typeSeed) and the uncontested seed are backed...
    expect(repo.block(typeDefinitionBlockId(WS, typeSeed.seedKey)).peek()).toBeTruthy()
    expect(repo.block(typeDefinitionBlockId(WS, other.seedKey)).peek()).toBeTruthy()
    // ...but the id-loser (twin) is not.
    expect(await sharedDb.db.getOptional(
      'SELECT id FROM blocks WHERE id = ?', [typeDefinitionBlockId(WS, twin.seedKey)],
    )).toBeNull()
  })

  it('rejects a user-scope create that forges a provenance-valid /type/ seed row (tx guard is grammar-agnostic)', async () => {
    // The tx-layer seed-write guard (`assertNoSeedDefinitionWrites`) fires for
    // BlockDefault-scope writes on any row transitioning into a valid seeded
    // definition — property OR type grammar. This closes the loop the existing
    // forge tests only cover for `/property/` keys.
    const id = typeDefinitionBlockId(WS, typeSeed.seedKey)
    await expect(repo.tx(tx => tx.create({
      id,
      workspaceId: WS,
      parentId: repo.typesPageId!,
      orderKey: 'a0',
      content: typeSeed.label,
      properties: canonicalTypeSeedProperties(typeSeed, WS),
    }), {scope: ChangeScope.BlockDefault})).rejects.toThrow(SeededDefinitionWriteError)
  })
})

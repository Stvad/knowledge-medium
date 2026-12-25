// @vitest-environment node
/**
 * End-to-end tests for `importRoam` — the orchestrator that takes a
 * planImport output and writes pages + descendants to a workspace.
 *
 * Coverage:
 *   - Pages + descendants written with planned ids; tree shape
 *     reflects parentId pointers
 *   - Daily pages routed through getOrCreateDailyNote and parented
 *     under the workspace's journal
 *   - `[[alias]]` references resolve to imported page final ids
 *   - Permanent alias blocks created for unmatched `[[alias]]`
 *     references in content
 *   - Dry-run reports counts without writing rows
 *
 * Replaces deleted `src/utils/roamImport/test/import.test.ts` (legacy
 * 3-arg `new Repo(db, undoRedoManager, user)` + stub-DB regex
 * router). The new test runs against `createTestDb` (real PowerSync
 * + tx engine) so the importer's tx writes hit the same triggers as
 * production.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChangeScope, seedProperty } from '@/data/api'
import { BLOCKS_SYNCED_RAW_TABLE, blockToSyncedRowParams } from '@/data/blockSchema'
import { materializePropertySeeds, propertyDefinitionBlockId } from '@/data/definitionSeeds'
import { addBlockTypeToProperties, aliasesProp, isCollapsedProp, typesProp } from '@/data/properties'
import { PAGE_TYPE } from '@/data/blockTypes'
import { getOrCreatePropertiesPage } from '@/data/propertiesPage'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { spyOnOverfullLog } from '@/data/test/overfullWriteAheadLog'
import { Repo } from '../../../data/repo'
import {
  dailyNoteBlockId,
  getOrCreateDailyNote,
  journalBlockId,
  todayIso,
} from '@/plugins/daily-notes/dailyNotes'
import { dailyNotesDataExtension } from '@/plugins/daily-notes/dataExtension'
import { DAILY_NOTE_TYPE, dailyNoteDateProp } from '@/plugins/daily-notes/schema'
import { statusProp, TODO_TYPE } from '@/plugins/todo/schema'
import { todoDataExtension } from '@/plugins/todo/dataExtension'
import { srsReschedulingDataExtension } from '@/plugins/srs-rescheduling/dataExtension'
import { kernelValuePresetsExtension } from '@/components/propertyEditors/kernelValuePresets'
import {
  SRS_SM25_TYPE,
  srsArchivedProp,
  srsFactorProp,
  srsGradeProp,
  srsIntervalProp,
  srsNextReviewDateProp,
  srsReviewCountProp,
  srsSnapshotHistoryProp,
} from '@/plugins/srs-rescheduling/schema'
import { ALIAS_SEAT_PROBE_SLOTS, computeAliasSeatId } from '../../../data/targets'
import { PLAINTEXT_ALIAS_SEATS } from '@/data/test/plaintextAliasSeats'
import { seedWorkspaceRow, storeWorkspaceKey, stubLocalStorage } from '@/data/test/e2eeFixtures'
import { getWorkspaceKeyStore } from '@/sync/keys/keyStore'
import { setModePin } from '@/sync/keys/modePin'
import { importRoam } from '../import'
import { roamBlockId } from '../blockIds'
import { ROAM_ISA_PROP, ROAM_PAGE_ALIAS_PROP } from '../properties'
import type { RoamExport } from '../types'
import { ROAM_TODO_STATE_PROP } from '../todo'

const WORKSPACE = 'ws-1'
const USER_ID = 'user-1'

interface Harness {
  h: TestDb
  repo: Repo
}

const setup = async (): Promise<Harness> => {
  // Shared DB opened once per file (beforeAll), reset here per test; the
  // returned h.cleanup disposes this Repo's observer rather than closing the
  // shared DB, so the existing afterEach stays correct.
  await resetTestDb(sharedDb.db)
  const {repo} = createTestRepo({
    db: sharedDb.db,
    user: {id: USER_ID},
    startSyncObserver: true,
    extensions: [
      kernelValuePresetsExtension,
      dailyNotesDataExtension,
      todoDataExtension,
      srsReschedulingDataExtension,
    ],
    // The importer pre-populates references[] explicitly; running
    // parseReferences on top would re-parse content + clobber. The
    // importer also calls processors itself for alias resolution.
  })
  repo.setActiveWorkspaceId(WORKSPACE)
  await getOrCreatePropertiesPage(repo, WORKSPACE)
  const h: TestDb = {db: sharedDb.db, cleanup: async () => { repo.stopSyncObserver() }}
  return {h, repo}
}

let sharedDb: TestDb
let env: Harness
beforeAll(async () => { sharedDb = await createTestDb() })
afterAll(async () => { await sharedDb.cleanup() })
beforeEach(async () => {
  // Freeze the wall clock (Date only — timers/async stay real) so the
  // import-log tests that place output on "today's" daily note can't race
  // the UTC midnight rollover between writeImportLog()'s todayIso() and
  // the assertion's todayIso(). Block timestamps use the repo's timeCursor,
  // not Date, so this only pins the daily-note lookup.
  vi.useFakeTimers({toFake: ['Date']})
  vi.setSystemTime(new Date('2026-04-28T12:00:00Z'))
  env = await setup()
})
afterEach(async () => {
  await env.h.cleanup()
  vi.useRealTimers()
})

const minimalExport: RoamExport = [
  {
    title: 'wcs/plan',
    uid: 'pageA',
    'create-time': 1700000000000,
    'edit-time': 1700000001000,
    children: [
      {
        string: 'see [[Get really good at dancing]] and ((leafA))',
        uid: 'parentA',
        'create-time': 1700000002000,
        'edit-time': 1700000002000,
        ':block/refs': [{':block/uid': 'leafA'}],
        children: [
          {
            string: 'leaf with [[wcs/plan]]',
            uid: 'leafA',
            'create-time': 1700000003000,
          },
        ],
      },
    ],
  },
  {
    title: 'April 28th, 2026',
    uid: '04-28-2026',
    ':log/id': 1777334400000,
    'create-time': 1777334400000,
    children: [
      {
        string: 'morning notes',
        uid: 'dailyChild',
      },
    ],
  },
]

const srsMarkerExport: RoamExport = [
  {
    title: 'srs',
    uid: 'srsPage',
    children: [
      {
        string: 'parent',
        uid: 'srsParent',
        children: [
          {
            string: '[[[[interval]]:31.1]] [[[[factor]]:2.50]] [[June 6th, 2026]] * * *',
            uid: 'srsMarker',
          },
        ],
      },
    ],
  },
]

const readBlock = (id: string) =>
  env.h.db.getOptional<{
    id: string
    parent_id: string | null
    content: string
    properties_json: string
    references_json: string
    deleted: 0 | 1
  }>('SELECT id, parent_id, content, properties_json, references_json, deleted FROM blocks WHERE id = ?', [id])

const stageUnverifiedDownload = async () => {
  const id = 'unverified-download'
  await env.h.db.writeTransaction(async tx => {
    await tx.execute(BLOCKS_SYNCED_RAW_TABLE.put.sql, blockToSyncedRowParams({
      id,
      workspaceId: WORKSPACE,
      parentId: null,
      orderKey: 'a0',
      content: 'Unverified download',
      properties: {},
      references: [],
      createdAt: 1,
      updatedAt: 1,
      userUpdatedAt: 1,
      createdBy: USER_ID,
      updatedBy: USER_ID,
      deleted: false,
    }))
    await tx.execute('DELETE FROM blocks_synced_changes WHERE id = ?', [id])
  })
  expect(await env.repo.workspaceViewGap(WORKSPACE)).toEqual({
    reason: expect.stringContaining('have not been verified locally'),
    transient: false,
  })
  return id
}

const readChildren = (parentId: string) =>
  env.h.db.getAll<{id: string, content: string}>(
    'SELECT id, content FROM blocks WHERE parent_id = ? AND deleted = 0 ORDER BY order_key, id',
    [parentId],
  )

// The report-building tests here run a whole Roam export through the importer
// against a real repo — the heaviest of them are ~1.1s on an idle machine, so
// the 5s default has under 5x headroom and loses it when the machine is
// oversubscribed. Raised for the describe because every new import test is the
// same shape.
describe('an export that gives a nested block the uid of a daily page', () => {
  it('leaves the live daily note in place, with its title and children', async () => {
    const daily = await getOrCreateDailyNote(env.repo, WORKSPACE, '2026-04-27')
    const title = daily.peek()!.content
    await env.repo.mutate.createChild({id: 'private-child', parentId: daily.id, content: 'private'})
    const before = daily.peek()!.parentId

    await importRoam([
      {title: 'April 27th, 2026', uid: 'd0'},
      {title: 'Recipes', uid: 'recipes', children: [{string: 'buy now', uid: 'd0'}]},
    ], env.repo, {workspaceId: WORKSPACE, currentUserId: USER_ID})

    const after = await env.repo.load(daily.id)
    expect(after).toMatchObject({content: title, parentId: before, deleted: false})
    expect((await env.repo.load('private-child'))?.parentId).toBe(daily.id)
    const imported = await env.h.db.getAll<{id: string; parent_id: string}>(
      `SELECT id, parent_id FROM blocks WHERE content = 'buy now'`)
    expect(imported).toEqual([{id: expect.not.stringMatching(daily.id), parent_id: roamBlockId(WORKSPACE, 'recipes')}])
  }, 20_000)
})

describe('importRoam', {timeout: 30_000}, () => {
  it('writes pages and descendants to the repo with planned ids', async () => {
    const summary = await importRoam(minimalExport, env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })

    expect(summary.pagesCreated).toBe(1)
    expect(summary.pagesDaily).toBe(1)
    expect(summary.blocksWritten).toBe(3)

    const wcsPlanId = roamBlockId(WORKSPACE, 'pageA')
    const wcsPlan = await readBlock(wcsPlanId)
    expect(wcsPlan).not.toBeNull()
    expect(wcsPlan?.content).toBe('wcs/plan')
    expect(JSON.parse(wcsPlan!.properties_json)[aliasesProp.name]).toEqual(['wcs/plan'])
    expect(wcsPlan?.parent_id).toBeNull()

    const parent = await readBlock(roamBlockId(WORKSPACE, 'parentA'))
    expect(parent?.parent_id).toBe(wcsPlanId)
    expect(parent?.content).toBe(
      `see [[Get really good at dancing]] and ((${roamBlockId(WORKSPACE, 'leafA')}))`,
    )

    const leaf = await readBlock(roamBlockId(WORKSPACE, 'leafA'))
    expect(leaf?.parent_id).toBe(roamBlockId(WORKSPACE, 'parentA'))
    expect(leaf?.content).toBe('leaf with [[wcs/plan]]')
  })

  it('carries Roam create-time → created_at and edit-time → user_updated_at, leaving updated_at engine-owned', async () => {
    // Roam stamps deliberately far older than the harness `now` (timeCursor
    // ≥ 1.7e12) so a sourced value is unmistakable vs an engine-stamped one.
    const tsExport: RoamExport = [{
      title: 'timestamped page',
      uid: 'tsPage',
      'create-time': 1_000_000_000_000, // 2001
      'edit-time': 1_100_000_000_000, // 2004
      children: [{
        string: 'a child',
        uid: 'tsChild',
        'create-time': 1_200_000_000_000, // 2008
        'edit-time': 1_300_000_000_000, // 2011
      }],
    }]

    await importRoam(tsExport, env.repo, {workspaceId: WORKSPACE, currentUserId: USER_ID})

    const readStamps = (id: string) => env.h.db.getOptional<{
      created_at: number
      updated_at: number
      user_updated_at: number
    }>('SELECT created_at, updated_at, user_updated_at FROM blocks WHERE id = ?', [id])

    const child = await readStamps(roamBlockId(WORKSPACE, 'tsChild'))
    expect(child?.created_at).toBe(1_200_000_000_000)
    expect(child?.user_updated_at).toBe(1_300_000_000_000)
    // Row-version is the engine's monotonic `now`, NEVER the sourced edit-time:
    // a 2011 row-version would regress the server-monotonic sync gate.
    expect(child?.updated_at).toBeGreaterThan(1_600_000_000_000)

    const page = await readStamps(roamBlockId(WORKSPACE, 'tsPage'))
    expect(page?.created_at).toBe(1_000_000_000_000)
    expect(page?.user_updated_at).toBe(1_100_000_000_000)
    expect(page?.updated_at).toBeGreaterThan(1_600_000_000_000)
  })

  it('refuses a new property before reconciling pages or writing rows while the view is stale', async () => {
    const oldName = 'roam:existing'
    await env.repo.whenPropertyDefinitionsReady(WORKSPACE)
    const oldId = await env.repo.mutate.createChild({parentId: env.repo.propertiesPageId!})
    await env.h.db.execute('UPDATE blocks SET properties_json = ? WHERE id = ?', [
      JSON.stringify({types: ['property-schema'], 'property-schema:name': oldName, 'property-schema:preset': 'string'}),
      oldId,
    ])
    expect(env.repo.propertySchemas.has(oldName)).toBe(false)
    const unverifiedId = await stageUnverifiedDownload()
    const before = await env.h.db.getAll('SELECT * FROM blocks ORDER BY id')
    const onProgress = vi.fn()
    const pages: RoamExport = [
      {title: 'Target', uid: 'newTarget'},
      {title: 'Owner', uid: 'newOwner', children: [
        {string: 'existing:: known', uid: 'existingAttribute'},
        {string: 'link:: [[Target]]', uid: 'newLink'},
      ]},
    ]
    const options = {workspaceId: WORKSPACE, currentUserId: USER_ID}

    const preview = await importRoam(pages, env.repo, {...options, dryRun: true})
    expect(preview.dryRun).toBe(true)
    await expect(importRoam(pages, env.repo, {...options, onProgress})).rejects.toThrow(
      /have not been verified locally/,
    )
    expect(onProgress.mock.calls.flat().join(' ')).not.toContain('Reconciling')
    expect(await env.h.db.getAll('SELECT * FROM blocks ORDER BY id')).toEqual(before)

    await env.h.db.writeTransaction(async tx => {
      await tx.execute('DELETE FROM blocks_synced WHERE id = ?', [unverifiedId])
      await tx.execute('DELETE FROM blocks_synced_changes WHERE id = ?', [unverifiedId])
    })
    expect(await env.repo.workspaceViewGap(WORKSPACE)).toBeNull()

    await importRoam(pages, env.repo, options)
    const page = await readBlock(roamBlockId(WORKSPACE, 'newOwner'))
    const targetId = roamBlockId(WORKSPACE, 'newTarget')
    expect(JSON.parse(page!.properties_json)['roam:link']).toEqual([targetId])
    expect(JSON.parse(page!.references_json)).toContainEqual(expect.objectContaining({
      id: targetId, alias: targetId, sourceField: 'roam:link',
    }))
  })

  it('aborts content writes when the view becomes stale after preflight', async () => {
    expect(await env.repo.workspaceViewGap(WORKSPACE)).toBeNull()
    const before = await env.h.db.getAll('SELECT * FROM blocks ORDER BY id')
    let staged: Promise<string> | undefined
    const imported = importRoam([{
      title: 'Late download',
      uid: 'lateDownloadPage',
      children: [{string: 'label:: imported value', uid: 'lateDownloadLabel'}],
    }], env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
      onProgress: message => {
        if (message.startsWith('Reconciling ')) staged = stageUnverifiedDownload()
      },
    })

    await expect(imported).rejects.toThrow(/have not been verified locally/)
    expect(staged).toBeDefined()
    await staged
    expect(await env.h.db.getAll('SELECT * FROM blocks ORDER BY id')).toEqual(before)
  })

  it('keeps reference-looking text when a stale view still has a synced string definition', async () => {
    const name = 'roam:label'
    await env.repo.whenPropertyDefinitionsReady(WORKSPACE)
    const id = await env.repo.mutate.createChild({parentId: env.repo.propertiesPageId!})
    await env.h.db.writeTransaction(tx => tx.execute(
      'UPDATE blocks SET properties_json = ? WHERE id = ?',
      [JSON.stringify({types: ['property-schema'], 'property-schema:name': name, 'property-schema:preset': 'string'}), id],
    ))
    await stageUnverifiedDownload()
    expect(env.repo.propertySchemas.has(name)).toBe(false)
    await importRoam([
      {title: 'Target', uid: 'labelTarget'},
      {title: 'Owner', uid: 'labelOwner', children: [{string: 'label:: [[Target]]', uid: 'labelProp'}]},
    ], env.repo, {workspaceId: WORKSPACE, currentUserId: USER_ID})

    expect(env.repo.userSchemas.getSchemaBlockId(name)).toBe(id)
    const page = await readBlock(roamBlockId(WORKSPACE, 'labelOwner'))
    expect(JSON.parse(page!.properties_json)[name]).toBe('[[Target]]')
  })

  it('reports a value a pre-existing definition cannot hold, and keeps it', async () => {
    // Promotion invents keys from block text, so a key can meet a definition
    // that predates the import and is narrower than the text. Removing the
    // value is not available here: `propertiesFromRoam` lifts raw Roam props
    // into the bag with no bullet behind them, so the pass reports instead.
    await env.repo.userSchemas.addSchema({name: 'roam:count', presetId: 'number'})

    const summary = await importRoam([{
      title: 'counts',
      uid: 'countsPage',
      children: [{string: 'count:: many', uid: 'countsBlock'}],
    }], env.repo, {workspaceId: WORKSPACE, currentUserId: USER_ID})

    const notes = summary.diagnostics.join(' ')
    expect(notes).toContain('roam:count')
    expect(notes).toContain(roamBlockId(WORKSPACE, 'countsPage'))
    // Reported, not removed — the page still carries the value it cannot store.
    const page = await readBlock(roamBlockId(WORKSPACE, 'countsPage'))
    const props = JSON.parse(page!.properties_json) as Record<string, unknown>
    expect(props['roam:count']).toBe('many')
  })

  it('asks AFTER ref tokens are resolved, so a resolvable alias is not reported', async () => {
    // What pins the pass's POSITION. A `[[Some Target]]` token cannot be
    // rendered as `((id))` while it is still a token — it has a space in it —
    // so a pass that ran before `normalizeRefPropertyValues` would report this
    // as unstorable, when in fact it is about to become a resolved id.
    await env.repo.userSchemas.addSchema({name: 'roam:target', presetId: 'ref'})

    const summary = await importRoam([
      {title: 'Some Target', uid: 'targetPage'},
      {
        title: 'pointer',
        uid: 'pointerPage',
        children: [{string: 'target:: [[Some Target]]', uid: 'pointerBlock'}],
      },
    ], env.repo, {workspaceId: WORKSPACE, currentUserId: USER_ID})

    expect(summary.diagnostics.join(' ')).not.toContain('roam:target')
    const page = await readBlock(roamBlockId(WORKSPACE, 'pointerPage'))
    const props = JSON.parse(page!.properties_json) as Record<string, unknown>
    expect(props['roam:target']).toBe(roamBlockId(WORKSPACE, 'targetPage'))
  })

  it('preserves Roam source-only fields as namespaced properties', async () => {
    const sourceFieldExport: RoamExport = [{
      title: 'source fields',
      uid: 'sourceFieldsPage',
      ':log/id': 1777334400000,
      ':create/user': {':user/uid': 'roam-create-user'},
      ':edit/user': {':user/uid': 'roam-edit-user'},
      children: [{
        string: 'aligned reaction',
        uid: 'sourceFieldsBlock',
        'text-align': 'center',
        emojis: [{
          emoji: {native: '👍'},
          users: [{uid: 'roam-create-user', time: 1700000000000}],
        }],
      }],
    }]

    await importRoam(sourceFieldExport, env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })

    const page = await readBlock(dailyNoteBlockId(WORKSPACE, '2026-04-28'))
    const pageProps = JSON.parse(page!.properties_json) as Record<string, unknown>
    expect(pageProps['roam:log/id']).toBe(1777334400000)
    expect(pageProps['roam:create/user']).toBe('roam-create-user')
    expect(pageProps['roam:edit/user']).toBe('roam-edit-user')

    const block = await readBlock(roamBlockId(WORKSPACE, 'sourceFieldsBlock'))
    const blockProps = JSON.parse(block!.properties_json) as Record<string, unknown>
    expect(blockProps['roam:text-align']).toBe('center')
    expect(JSON.parse(blockProps['roam:emojis'] as string)).toEqual([{
      emoji: {native: '👍'},
      users: [{uid: 'roam-create-user', time: 1700000000000}],
    }])
  })

  it('imports Roam TODO markers as todo type metadata and strips the marker from content', async () => {
    const todoExport: RoamExport = [
      {
        title: 'todos',
        uid: 'todoPage',
        children: [
          {string: '#TODO write importer', uid: 'todoOpen'},
          {string: '{{[[DONE]]}} ship phase five', uid: 'todoDone'},
        ],
      },
    ]

    await importRoam(todoExport, env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })

    const open = await readBlock(roamBlockId(WORKSPACE, 'todoOpen'))
    expect(open?.content).toBe('write importer')
    const openProps = JSON.parse(open!.properties_json) as Record<string, unknown>
    expect(openProps[typesProp.name]).toContain(TODO_TYPE)
    expect(openProps[statusProp.name]).toBe('open')
    expect(openProps[ROAM_TODO_STATE_PROP]).toBe('TODO')

    const done = await readBlock(roamBlockId(WORKSPACE, 'todoDone'))
    expect(done?.content).toBe('ship phase five')
    const doneProps = JSON.parse(done!.properties_json) as Record<string, unknown>
    expect(doneProps[typesProp.name]).toContain(TODO_TYPE)
    expect(doneProps[statusProp.name]).toBe('done')
    expect(doneProps[ROAM_TODO_STATE_PROP]).toBe('DONE')

    const definition = [...env.repo.propertyDefinitions!.definitionsByFieldId.values()]
      .find(field => field.name === 'roam:todo-state')!
    expect(definition).toBeDefined()
    await env.repo.tx(async tx => {
      const row = (await tx.get(definition.fieldId))!
      await tx.update(row.id, {properties: {...row.properties, 'property-schema:hidden': true}})
    }, {scope: ChangeScope.BlockDefault})
    expect(JSON.parse((await readBlock(definition.fieldId))!.properties_json)['property-schema:hidden']).toBe(true)
    expect(JSON.parse((await readBlock(roamBlockId(WORKSPACE, 'todoDone')))!.properties_json)['roam:todo-state'])
      .toBe('DONE')
  })

  it('imports DONE SRS marker-only children as archived SM-2.5 metadata on the parent', async () => {
    const srsExport: RoamExport = [{
      title: 'srs archived',
      uid: 'srsArchivedPage',
      children: [{
        string: 'Archived card',
        uid: 'srsArchivedParent',
        children: [{
          string: '[[[[interval]]:5]] [[[[factor]]:2.00]] [[June 6th, 2026]] [[DONE]]',
          uid: 'srsArchivedMarker',
        }],
      }],
    }]

    await importRoam(srsExport, env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })

    const parent = await readBlock(roamBlockId(WORKSPACE, 'srsArchivedParent'))
    const props = JSON.parse(parent!.properties_json) as Record<string, unknown>
    expect(props[typesProp.name]).toContain(SRS_SM25_TYPE)
    expect(props[srsIntervalProp.name]).toBe(5)
    expect(props[srsArchivedProp.name]).toBe(true)

    const marker = await readBlock(roamBlockId(WORKSPACE, 'srsArchivedMarker'))
    expect(marker?.content).toBe('[[[[interval]]:5]] [[[[factor]]:2.00]] [[June 6th, 2026]] [[DONE]]')
  })

  it('reuses the retired Roam todo enum definition without changing stored metadata or values', async () => {
    const legacy = seedProperty({
      seedKey: 'system:todo/property/roam-todo-state', revision: 1,
      name: ROAM_TODO_STATE_PROP, preset: 'strict-enum',
      config: {options: [{value: 'TODO', label: 'TODO'}, {value: 'DONE', label: 'DONE'}]},
      defaultValue: 'TODO', changeScope: ChangeScope.BlockDefault, hideInOutline: true,
    })
    await materializePropertySeeds(env.repo, WORKSPACE, [legacy])
    await vi.waitFor(() => expect(env.repo.propertySchemas.get(ROAM_TODO_STATE_PROP)).toBeDefined())
    const definitionId = propertyDefinitionBlockId(WORKSPACE, legacy.seedKey)
    const before = JSON.parse((await readBlock(definitionId))!.properties_json)

    await env.repo.tx(async tx => {
      await tx.create({id: 'historic-todo', workspaceId: WORKSPACE, parentId: null,
        orderKey: 'a0', content: 'Historical task', properties: {[ROAM_TODO_STATE_PROP]: 'DONE'}})
    }, {scope: ChangeScope.BlockDefault})
    await importRoam([{
      title: 'Imported tasks', uid: 'legacyTodoPage',
      children: [{string: '#TODO Imported task', uid: 'legacyTodoBlock'}],
    }], env.repo, {workspaceId: WORKSPACE, currentUserId: USER_ID})

    expect(JSON.parse((await readBlock(definitionId))!.properties_json)).toEqual(before)
    expect(JSON.parse((await readBlock('historic-todo'))!.properties_json)[ROAM_TODO_STATE_PROP]).toBe('DONE')
    const imported = JSON.parse((await readBlock(roamBlockId(WORKSPACE, 'legacyTodoBlock')))!.properties_json)
    expect(imported[ROAM_TODO_STATE_PROP]).toBe('TODO')
    expect(imported[statusProp.name]).toBe('open')
    expect(env.repo.propertySchemaResolverFor(WORKSPACE).resolve(ROAM_TODO_STATE_PROP).status).toBe('resolved')
  })

  it('preserves app-owned todo status while refreshing Roam source mirrors on re-import', async () => {
    const todoExport: RoamExport = [
      {
        title: 'todos',
        uid: 'todoPage',
        children: [
          {string: '#TODO write importer', uid: 'todoOpen'},
        ],
      },
    ]
    const todoId = roamBlockId(WORKSPACE, 'todoOpen')

    await importRoam(todoExport, env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })

    await env.repo.tx(async tx => {
      const row = await tx.get(todoId)
      if (!row) throw new Error('expected imported todo row')
      await tx.update(todoId, {
        properties: {
          ...row.properties,
          [statusProp.name]: statusProp.codec.encode('done'),
          [ROAM_TODO_STATE_PROP]: 'DONE',
          'local:note': 'keep me',
        },
      })
    }, {scope: ChangeScope.BlockDefault})

    await importRoam(todoExport, env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })

    const reimported = await readBlock(todoId)
    const reimportedProps = JSON.parse(reimported!.properties_json) as Record<string, unknown>
    expect(reimportedProps[statusProp.name]).toBe('done')
    expect(reimportedProps[ROAM_TODO_STATE_PROP]).toBe('TODO')
    expect(reimportedProps['local:note']).toBe('keep me')

    await importRoam([
      {
        title: 'todos',
        uid: 'todoPage',
        children: [
          {string: 'write importer', uid: 'todoOpen'},
        ],
      },
    ], env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })

    const noMarker = await readBlock(todoId)
    const noMarkerProps = JSON.parse(noMarker!.properties_json) as Record<string, unknown>
    expect(noMarkerProps[statusProp.name]).toBe('done')
    expect(noMarkerProps[typesProp.name]).toContain(TODO_TYPE)
    expect(noMarkerProps[ROAM_TODO_STATE_PROP]).toBeUndefined()
    expect(noMarkerProps['local:note']).toBe('keep me')
  })

  it('routes daily pages through getOrCreateDailyNote and parents children there', async () => {
    await importRoam(minimalExport, env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })

    const dailyId = dailyNoteBlockId(WORKSPACE, '2026-04-28')
    const daily = await readBlock(dailyId)
    expect(daily).not.toBeNull()
    expect(daily?.parent_id).toBe(journalBlockId(WORKSPACE))
    const dailyAliases = JSON.parse(daily!.properties_json)[aliasesProp.name] as string[]
    expect(dailyAliases).toContain('2026-04-28')

    const child = await readBlock(roamBlockId(WORKSPACE, 'dailyChild'))
    expect(child?.parent_id).toBe(dailyId)
    expect(child?.content).toBe('morning notes')
  })

  it('imports stale-log-id daily pages by title without alias collisions', async () => {
    await importRoam([
      {
        title: 'scratch',
        uid: 'scratchPage',
        children: [
          {
            string: 'see [[January 21st, 2020]]',
            uid: 'linkingBlock',
          },
        ],
      },
      {
        title: 'January 21st, 2020',
        uid: 'staleLogDaily',
        ':log/id': 1579678296357, // 2020-01-22T07:31:36.357Z
        'create-time': 1579678296357,
        children: [
          {
            string: 'daily note body',
            uid: 'staleLogDailyChild',
          },
        ],
      },
    ], env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })

    const jan21Id = dailyNoteBlockId(WORKSPACE, '2020-01-21')
    const jan22Id = dailyNoteBlockId(WORKSPACE, '2020-01-22')
    const jan21 = await readBlock(jan21Id)
    const jan22 = await readBlock(jan22Id)
    const child = await readBlock(roamBlockId(WORKSPACE, 'staleLogDailyChild'))
    const linking = await readBlock(roamBlockId(WORKSPACE, 'linkingBlock'))
    const refs = JSON.parse(linking!.references_json) as {id: string, alias: string}[]

    expect(jan21).not.toBeNull()
    expect(jan22).toBeNull()
    expect(child?.parent_id).toBe(jan21Id)
    expect(refs).toContainEqual({id: jan21Id, alias: 'January 21st, 2020'})
  })

  it('resolves [[alias]] references to imported page final ids', async () => {
    await importRoam(minimalExport, env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })

    const leaf = await readBlock(roamBlockId(WORKSPACE, 'leafA'))
    const refs = JSON.parse(leaf!.references_json) as {id: string, alias: string}[]
    // Leaf content references [[wcs/plan]] which is an imported page.
    expect(refs.some(r =>
      r.alias === 'wcs/plan' && r.id === roamBlockId(WORKSPACE, 'pageA'),
    )).toBe(true)
  })

  it('projects ref-typed Roam properties into references during import', async () => {
    const refPropertyExport: RoamExport = [
      {
        title: 'Person',
        uid: 'personPage',
        children: [],
      },
      {
        title: 'Alice',
        uid: 'alicePage',
        children: [
          {string: 'isa::[[Person]]', uid: 'aliceIsa'},
        ],
      },
    ]

    await importRoam(refPropertyExport, env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })

    const personId = roamBlockId(WORKSPACE, 'personPage')
    const alice = await readBlock(roamBlockId(WORKSPACE, 'alicePage'))
    const props = JSON.parse(alice!.properties_json) as Record<string, unknown>
    const refs = JSON.parse(alice!.references_json) as {
      id: string
      alias: string
      sourceField?: string
    }[]

    expect(props[ROAM_ISA_PROP]).toEqual([personId])
    expect(refs).toContainEqual({
      id: personId,
      alias: personId,
      sourceField: ROAM_ISA_PROP,
    })
  })

  it('retains an existing property-derived backlink on re-import when its ref schema is absent', async () => {
    // Regression for the schema-absence deletion class
    // (docs/contracts/derived-data-add-only.md) — the same shape that wiped
    // ~10k SRS `next-review-date` backlinks. A page already carries a
    // property-derived backlink under a ref field whose schema is NOT loaded
    // at import time (plugin toggled off / ?safeMode / a UserSchemasService
    // bucket that hasn't republished). Re-importing that page through the
    // merge path — which runs applyPromotedAttributes and rebuilds
    // references — must NOT silently drop the backlink the projection can't
    // re-derive. Before the fix, the property-derived ref was filtered out
    // and replace-written away; reconcileDerived now retains it.
    const targetId = 'retain-backlink-target'
    // A ref field with no registered schema. It only lives on the
    // pre-existing row, never in the imported dump, so schema reconciliation
    // never registers it — it stays absent at applyPromotedAttributes time.
    const absentRefField = 'plugin:relatesTo'
    const pageId = 'retain-existing-page'

    await env.repo.tx(async tx => {
      // The block the property-derived backlink points at.
      await tx.create({
        id: targetId,
        workspaceId: WORKSPACE,
        parentId: null,
        orderKey: 'a0',
        content: 'Backlink target',
      })
      // The page that already owns the property-derived backlink under the
      // absent-schema field.
      await tx.create({
        id: pageId,
        workspaceId: WORKSPACE,
        parentId: null,
        orderKey: 'a1',
        content: 'Retain Target',
        properties: addBlockTypeToProperties({
          [aliasesProp.name]: aliasesProp.codec.encode(['Retain Target']),
          [absentRefField]: targetId,
        }, PAGE_TYPE),
        references: [{id: targetId, alias: targetId, sourceField: absentRefField}],
      })
    }, {scope: ChangeScope.BlockDefault})

    // Precondition: the field's schema really is absent from the registry,
    // so the projection contributes nothing for it.
    expect(env.repo.propertySchemas.has(absentRefField)).toBe(false)

    // Re-import a page that merges into the existing one (matching alias) and
    // carries a promoted inline attribute, so applyPromotedAttributes runs
    // and rebuilds the page's references.
    await importRoam([
      {
        title: 'Retain Target',
        uid: 'retainReimport',
        children: [
          {string: 'note:: a promoted value', uid: 'retainNote'},
        ],
      },
    ], env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })

    const page = await readBlock(pageId)
    const refs = JSON.parse(page!.references_json) as {
      id: string
      alias: string
      sourceField?: string
    }[]
    // The absent-schema property-derived backlink survives the re-import.
    expect(refs).toContainEqual({
      id: targetId,
      alias: targetId,
      sourceField: absentRefField,
    })
    // And the promotion actually ran (so the merge path was exercised, not
    // skipped) — proving the retain happened on the rebuild, not by accident.
    const props = JSON.parse(page!.properties_json) as Record<string, unknown>
    expect(props['roam:note']).toBe('a promoted value')
  })

  it('retains an existing property-derived backlink on re-import of a descendant block when its ref schema is absent', async () => {
    // The descendant twin of the page-merge case above, on the route the
    // canonical victims (SRS next-review-date cards) actually travel:
    // upsertImportedBlock's existing-row branch. The page path re-reads
    // existing.references in applyPromotedAttributes; the descendant path used
    // to replace-write the dump-derived references and silently drop a backlink
    // whose schema is absent. It must reconcile against the live row instead.
    const targetId = 'desc-retain-target'
    const absentRefField = 'plugin:relatesTo'
    const descId = roamBlockId(WORKSPACE, 'descRetainUid')

    await env.repo.tx(async tx => {
      // The block the property-derived backlink points at.
      await tx.create({
        id: targetId,
        workspaceId: WORKSPACE,
        parentId: null,
        orderKey: 'a0',
        content: 'Backlink target',
      })
      // The existing descendant row carrying the absent-schema backlink. Its
      // deterministic id (roamBlockId of the re-imported uid) is what makes the
      // re-import upsert onto THIS row rather than insert a fresh one.
      await tx.create({
        id: descId,
        workspaceId: WORKSPACE,
        parentId: null,
        orderKey: 'a1',
        content: 'card content',
        properties: {[absentRefField]: targetId},
        references: [{id: targetId, alias: targetId, sourceField: absentRefField}],
      })
    }, {scope: ChangeScope.BlockDefault})

    expect(env.repo.propertySchemas.has(absentRefField)).toBe(false)

    // Re-import a graph whose child block reuses descRetainUid → upserts onto
    // the existing descendant row via upsertImportedBlock.
    await importRoam([
      {
        title: 'Desc Retain Page',
        uid: 'descRetainPage',
        children: [
          {string: 'card content', uid: 'descRetainUid'},
        ],
      },
    ], env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })

    const desc = await readBlock(descId)
    const refs = JSON.parse(desc!.references_json) as {
      id: string
      alias: string
      sourceField?: string
    }[]
    // The absent-schema property-derived backlink survives the re-import.
    expect(refs).toContainEqual({
      id: targetId,
      alias: targetId,
      sourceField: absentRefField,
    })
    // The row really went through the upsert existing-row branch: it was
    // reparented from null under the freshly-imported page.
    expect(desc!.parent_id).toBe(roamBlockId(WORKSPACE, 'descRetainPage'))
  })

  it('drops a removed content ref while retaining the absent-schema backlink on descendant re-import (no over-retain)', async () => {
    // The negative half of the contract on the upsert path: the reconcile must
    // RETAIN the absent-schema property-derived backlink but still DROP a
    // content ref the re-imported content no longer contains. Proves the fix is
    // a content-authoritative reconcile, not a blanket "keep everything".
    const contentTargetId = 'over-retain-content-target'
    const propTargetId = 'over-retain-prop-target'
    const absentRefField = 'plugin:relatesTo'
    const descId = roamBlockId(WORKSPACE, 'overRetainUid')

    await env.repo.tx(async tx => {
      await tx.create({
        id: contentTargetId, workspaceId: WORKSPACE, parentId: null, orderKey: 'a0', content: 'content target',
      })
      await tx.create({
        id: propTargetId, workspaceId: WORKSPACE, parentId: null, orderKey: 'a1', content: 'prop target',
      })
      // Existing descendant: one content ref (sourceField empty) + one
      // absent-schema property-derived backlink.
      await tx.create({
        id: descId,
        workspaceId: WORKSPACE,
        parentId: null,
        orderKey: 'a2',
        content: 'see [[KeepAlias]]',
        properties: {[absentRefField]: propTargetId},
        references: [
          {id: contentTargetId, alias: 'KeepAlias'},
          {id: propTargetId, alias: propTargetId, sourceField: absentRefField},
        ],
      })
    }, {scope: ChangeScope.BlockDefault})

    expect(env.repo.propertySchemas.has(absentRefField)).toBe(false)

    // Re-import the same block (same uid) but with content that no longer
    // mentions the ref → the content ref must drop.
    await importRoam([
      {
        title: 'Over Retain Page',
        uid: 'overRetainPage',
        children: [
          {string: 'plain text now, no refs', uid: 'overRetainUid'},
        ],
      },
    ], env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })

    const desc = await readBlock(descId)
    const refs = JSON.parse(desc!.references_json) as {
      id: string
      alias: string
      sourceField?: string
    }[]
    // Absent-schema property backlink retained…
    expect(refs).toContainEqual({id: propTargetId, alias: propTargetId, sourceField: absentRefField})
    // …but the removed content ref is gone (content stays import-authoritative).
    expect(refs.some(r => r.id === contentTargetId)).toBe(false)
  })

  it('refuses to import over a page whose types list is malformed', async () => {
    const pageId = 'malformed-types-page'
    await env.repo.tx(tx => tx.create({
      id: pageId, workspaceId: WORKSPACE, parentId: null, orderKey: 'a1', content: 'Broken Page',
      properties: {[aliasesProp.name]: ['Broken Page']},
    }), {scope: ChangeScope.BlockDefault})
    await env.h.db.writeTransaction(tx => tx.execute(
      'UPDATE blocks SET properties_json = ? WHERE id = ?',
      [JSON.stringify({[aliasesProp.name]: ['Broken Page'], [typesProp.name]: PAGE_TYPE}), pageId]))
    env.repo.cache.deleteSnapshot(pageId)

    await expect(importRoam(
      [{title: 'Broken Page', uid: 'brokenReimport', children: []}],
      env.repo, {workspaceId: WORKSPACE, currentUserId: USER_ID},
    )).rejects.toThrow('expected array')
  })

  it('creates permanent alias blocks for unmatched [[alias]] references', async () => {
    const summary = await importRoam(minimalExport, env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })

    // "Get really good at dancing" wasn't an imported page and no
    // existing alias matched, so the importer creates a permanent
    // alias block we can backlink against.
    expect(summary.aliasBlocksCreated).toBeGreaterThanOrEqual(1)

    const parent = await readBlock(roamBlockId(WORKSPACE, 'parentA'))
    const refs = JSON.parse(parent!.references_json) as {id: string, alias: string}[]
    const aliasRef = refs.find(r => r.alias === 'Get really good at dancing')
    expect(aliasRef).toBeDefined()

    // With no prior occupant, the alias block lands at slot 0 of the
    // indexed deterministic seat sequence — same id any future import
    // (or parseReferences after the user types [[Get really good at
    // dancing]]) would land on in the same world-state.
    expect(aliasRef!.id).toBe(computeAliasSeatId(PLAINTEXT_ALIAS_SEATS, 'Get really good at dancing', WORKSPACE))

    const aliasBlock = await readBlock(aliasRef!.id)
    expect(aliasBlock?.content).toBe('Get really good at dancing')
    expect(JSON.parse(aliasBlock!.properties_json)[aliasesProp.name])
      .toEqual(['Get really good at dancing'])
  })

  it('reuses an existing seat row instead of duplicating when re-imported', async () => {
    // First import materialises the happy-path slot 0 seat.
    await importRoam(minimalExport, env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })
    const seatId = computeAliasSeatId(PLAINTEXT_ALIAS_SEATS, 'Get really good at dancing', WORKSPACE)
    expect(await readBlock(seatId)).not.toBeNull()

    // Second import of the same export. With indexed deterministic seats,
    // createOrGet sees the live row and returns inserted=false, so
    // the import does NOT count this as a fresh alias block.
    const summary = await importRoam(minimalExport, env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })
    expect(summary.aliasBlocksCreated).toBe(0)

    // No duplicate row at a different id — there is exactly one block
    // owning that alias.
    const owners = await env.h.db.getAll<{id: string}>(
      `SELECT id FROM blocks
       WHERE workspace_id = ?
         AND deleted = 0
         AND EXISTS (
           SELECT 1 FROM json_each(json_extract(properties_json, '$.alias'))
           WHERE value = ?
         )`,
      [WORKSPACE, 'Get really good at dancing'],
    )
    expect(owners.map(r => r.id)).toEqual([seatId])
  })

  it('does not rewrite unchanged imported pages or descendants on re-import', async () => {
    await importRoam(minimalExport, env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })

    const idsBefore = new Set(
      (await env.h.db.getAll<{id: string}>('SELECT id FROM blocks')).map(r => r.id),
    )
    const before = await env.h.db.getOptional<{maxId: number | null}>(
      'SELECT MAX(id) AS maxId FROM ps_crud',
    )

    await importRoam(minimalExport, env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })

    // A no-op re-import must not REWRITE a block that already existed — the
    // imported pages and descendants stay untouched (the 16k-uploads-on-cold-
    // resync bug). It may still create new auxiliary blocks, so scope the
    // check to uploads that target a pre-existing id.
    const rewritesOfExisting = (await env.h.db.getAll<{data: string}>(
      'SELECT data FROM ps_crud WHERE id > ?', [before?.maxId ?? 0],
    ))
      .map(r => JSON.parse(r.data) as {op: string; id: string})
      .filter(op => idsBefore.has(op.id))
    expect(rewritesOfExisting).toEqual([])
  })

  it('points imports at a pre-existing seat instead of creating a parallel block', async () => {
    // Simulate the user typing `[[Get really good at dancing]]` BEFORE
    // running the import — parseReferences would land an empty stub at
    // the happy-path deterministic seat. We forge that state here
    // directly so the test doesn't depend on the parseReferences pipeline.
    const seatId = computeAliasSeatId(PLAINTEXT_ALIAS_SEATS, 'Get really good at dancing', WORKSPACE)
    await env.repo.tx(async tx => {
      await tx.create({
        id: seatId,
        workspaceId: WORKSPACE,
        parentId: null,
        orderKey: 'a0',
        content: '',
        properties: {
          [aliasesProp.name]: aliasesProp.codec.encode(['Get really good at dancing']),
        },
      })
    }, {scope: ChangeScope.BlockDefault})

    const summary = await importRoam(minimalExport, env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })

    // findBlockByAliasInWorkspace finds the pre-existing seat → the
    // import resolves the alias to its id and does NOT create a fresh
    // row. (The seat-needs-materialisation list is computed from
    // lookup misses; this alias is a lookup hit, so it skips 5a.)
    expect(summary.aliasBlocksCreated).toBe(0)

    const parent = await readBlock(roamBlockId(WORKSPACE, 'parentA'))
    const refs = JSON.parse(parent!.references_json) as {id: string, alias: string}[]
    const aliasRef = refs.find(r => r.alias === 'Get really good at dancing')
    expect(aliasRef?.id).toBe(seatId)

    // The seat keeps its prior empty content (the import doesn't
    // clobber a pre-owned alias).
    const seat = await readBlock(seatId)
    expect(seat?.content).toBe('')
  })

  it('probes past a post-rename alias-seat occupant when creating import alias targets', async () => {
    const alias = 'Get really good at dancing'
    const slot0Id = computeAliasSeatId(PLAINTEXT_ALIAS_SEATS, alias, WORKSPACE, 0)
    const slot1Id = computeAliasSeatId(PLAINTEXT_ALIAS_SEATS, alias, WORKSPACE, 1)

    // Simulate slot 0 after a rename: the row still lives at the old
    // alias-derived id, but no longer claims that old alias.
    await env.repo.tx(async tx => {
      await tx.create({
        id: slot0Id,
        workspaceId: WORKSPACE,
        parentId: null,
        orderKey: 'a0',
        content: 'Renamed target',
        properties: {
          [aliasesProp.name]: aliasesProp.codec.encode(['Renamed target']),
        },
      })
    }, {scope: ChangeScope.BlockDefault})

    const summary = await importRoam(minimalExport, env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })

    expect(summary.aliasBlocksCreated).toBe(1)

    const parent = await readBlock(roamBlockId(WORKSPACE, 'parentA'))
    const refs = JSON.parse(parent!.references_json) as {id: string, alias: string}[]
    const aliasRef = refs.find(r => r.alias === alias)
    expect(aliasRef?.id).toBe(slot1Id)

    const slot0 = await readBlock(slot0Id)
    expect(JSON.parse(slot0!.properties_json)[aliasesProp.name])
      .toEqual(['Renamed target'])

    const slot1 = await readBlock(slot1Id)
    expect(slot1?.content).toBe(alias)
    expect(JSON.parse(slot1!.properties_json)[aliasesProp.name]).toEqual([alias])
  })

  it('preserves whitespace in imported page-title aliases', async () => {
    const spacedExport: RoamExport = [{
      title: ' Foo ',
      uid: 'spacedPage',
      children: [],
    }]

    await importRoam(spacedExport, env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })

    const pageId = roamBlockId(WORKSPACE, 'spacedPage')
    const page = await readBlock(pageId)
    expect(JSON.parse(page!.properties_json)[aliasesProp.name]).toEqual([' Foo '])

    const aliasRows = await env.h.db.getAll<{block_id: string, alias: string}>(
      'SELECT block_id, alias FROM block_aliases WHERE workspace_id = ?',
      [WORKSPACE],
    )
    expect(aliasRows).toContainEqual({block_id: pageId, alias: ' Foo '})
    expect(aliasRows.some(row => row.alias === 'Foo')).toBe(false)
  })

  it('upgrades a previously-imported placeholder when a later import contains the real block', async () => {
    // First pass: an export that *references* leafA but the real block
    // for leafA isn't in the children of any imported page. The
    // planner emits a placeholder for it (so backlinks can resolve).
    const placeholderExport: RoamExport = [
      {
        title: 'page-with-ref',
        uid: 'pageRef',
        children: [
          {
            string: 'block with ((leafA))',
            uid: 'parentRef',
            ':block/refs': [{':block/uid': 'leafA'}],
          },
        ],
      },
    ]
    await importRoam(placeholderExport, env.repo, {
      workspaceId: WORKSPACE, currentUserId: USER_ID,
    })

    const leafId = roamBlockId(WORKSPACE, 'leafA')
    const beforeUpgrade = await readBlock(leafId)
    expect(beforeUpgrade?.content).toBe('')           // placeholder
    expect(beforeUpgrade?.parent_id).toBeNull()        // root-level

    // Second pass: a different export that contains the real leafA
    // block under a parent. The upgraded row should now have the real
    // content + parent.
    const realExport: RoamExport = [
      {
        title: 'page-with-leaf',
        uid: 'pageLeaf',
        children: [
          {
            string: 'parent of leaf',
            uid: 'parentLeaf',
            children: [
              {
                string: 'real leaf content',
                uid: 'leafA',
              },
            ],
          },
        ],
      },
    ]
    await importRoam(realExport, env.repo, {
      workspaceId: WORKSPACE, currentUserId: USER_ID,
    })

    const afterUpgrade = await readBlock(leafId)
    expect(afterUpgrade?.content).toBe('real leaf content')
    expect(afterUpgrade?.parent_id).toBe(roamBlockId(WORKSPACE, 'parentLeaf'))
  })

  it('restores a tombstoned imported block on re-import', async () => {
    // First import lands the block.
    await importRoam(minimalExport, env.repo, {
      workspaceId: WORKSPACE, currentUserId: USER_ID,
    })

    const leafId = roamBlockId(WORKSPACE, 'leafA')
    expect((await readBlock(leafId))?.deleted).toBe(0)

    // Simulate user deletion of the imported block (subtree-aware).
    await env.repo.mutate.delete({id: leafId})
    expect((await readBlock(leafId))?.deleted).toBe(1)

    // Re-import the same export — without the tombstone-restore
    // branch, this would throw DeletedConflictError and abort the tx.
    await importRoam(minimalExport, env.repo, {
      workspaceId: WORKSPACE, currentUserId: USER_ID,
    })

    const restored = await readBlock(leafId)
    expect(restored?.deleted).toBe(0)
    expect(restored?.content).toBe('leaf with [[wcs/plan]]')
    expect(restored?.parent_id).toBe(roamBlockId(WORKSPACE, 'parentA'))
  })

  it('restores a tombstoned placeholder on re-import', async () => {
    // First import has an unresolved ((leafA)) ref → emits placeholder.
    const placeholderExport: RoamExport = [
      {
        title: 'page-with-ref',
        uid: 'pageRef',
        children: [
          {
            string: 'block with ((leafA))',
            uid: 'parentRef',
            ':block/refs': [{':block/uid': 'leafA'}],
          },
        ],
      },
    ]
    await importRoam(placeholderExport, env.repo, {
      workspaceId: WORKSPACE, currentUserId: USER_ID,
    })

    const placeholderId = roamBlockId(WORKSPACE, 'leafA')
    expect((await readBlock(placeholderId))?.deleted).toBe(0)

    // User deletes the placeholder.
    await env.repo.mutate.delete({id: placeholderId})
    expect((await readBlock(placeholderId))?.deleted).toBe(1)

    // Re-importing the same placeholder-emitting export should not
    // crash; the placeholder row is restored so refs resolve again.
    await importRoam(placeholderExport, env.repo, {
      workspaceId: WORKSPACE, currentUserId: USER_ID,
    })

    const restored = await readBlock(placeholderId)
    expect(restored?.deleted).toBe(0)
    expect(restored?.content).toBe('')
  })

  it('re-imports rows deleted with the block they had been moved under', async () => {
    const roamExport: RoamExport = [
      {
        title: 'page-with-ref',
        uid: 'pageRef',
        children: [
          {
            string: '((leafA)) and [[unowned page]]',
            uid: 'parentRef',
            ':block/refs': [{':block/uid': 'leafA'}],
          },
        ],
      },
    ]
    const runImport = () => importRoam(roamExport, env.repo, {workspaceId: WORKSPACE, currentUserId: USER_ID})
    await runImport()
    const seat = await env.h.db.get<{id: string}>(
      "SELECT id FROM blocks WHERE workspace_id = ? AND content = 'unowned page'", [WORKSPACE])
    const placeholder = roamBlockId(WORKSPACE, 'leafA')
    const imported = roamBlockId(WORKSPACE, 'parentRef')
    const importedParent = (await readBlock(imported))?.parent_id

    await env.repo.tx(tx => tx.create({
      id: 'folder', workspaceId: WORKSPACE, parentId: null, orderKey: 'z0', content: 'Folder',
    }), {scope: ChangeScope.BlockDefault})
    const rows = [placeholder, seat.id, imported]
    for (const id of rows) await env.repo.mutate.move({id, parentId: 'folder', position: {kind: 'last'}})
    await env.repo.mutate.delete({id: 'folder'})
    for (const id of rows) expect((await readBlock(id))?.deleted).toBe(1)

    await runImport()

    expect(await readBlock(placeholder)).toMatchObject({deleted: 0, parent_id: null})
    expect(await readBlock(seat.id)).toMatchObject({deleted: 0, parent_id: null, content: 'unowned page'})
    expect(await readBlock(imported)).toMatchObject({deleted: 0, parent_id: importedParent})
  })

  it('does not blank-restore a tombstoned data-bearing block to an empty stub (#195)', async () => {
    // 1. Import a real block under uid U, holding real content.
    const realExport: RoamExport = [
      {
        title: 'page-with-real-block',
        uid: 'pageReal195',
        children: [
          {
            string: 'precious real content',
            uid: 'realLeaf195',
          },
        ],
      },
    ]
    await importRoam(realExport, env.repo, {
      workspaceId: WORKSPACE, currentUserId: USER_ID,
    })

    const blockId = roamBlockId(WORKSPACE, 'realLeaf195')
    // Give the real block a property too, mirroring user-authored data
    // that a blank-restore would silently destroy alongside content.
    await env.repo.tx(async tx => {
      const row = await tx.get(blockId)
      if (!row) throw new Error('expected imported real block')
      await tx.update(blockId, {
        properties: {...row.properties, 'local:note': 'keep me'},
      })
    }, {scope: ChangeScope.BlockDefault})

    // 2. User deletes the real block — tombstoned, still holding data.
    await env.repo.mutate.delete({id: blockId})
    const tombstoned = await readBlock(blockId)
    expect(tombstoned?.deleted).toBe(1)
    expect(tombstoned?.content).toBe('precious real content')

    // 3. A later export references ((U)) but does NOT include the real
    //    block, so the planner registers U as a placeholder. Without the
    //    #195 guard, ensurePlaceholderRow would resurrect the
    //    data-bearing tombstone as an empty root stub.
    const placeholderExport: RoamExport = [
      {
        title: 'page-with-ref-195',
        uid: 'pageRef195',
        children: [
          {
            string: 'see ((realLeaf195))',
            uid: 'refBlock195',
            ':block/refs': [{':block/uid': 'realLeaf195'}],
          },
        ],
      },
    ]
    await importRoam(placeholderExport, env.repo, {
      workspaceId: WORKSPACE, currentUserId: USER_ID,
    })

    // 4. The data-bearing tombstone is NOT resurrected as an empty stub:
    //    its content + properties survive and it stays tombstoned (the
    //    lossless state — a later import that includes the real block can
    //    still upsert it back).
    const after = await readBlock(blockId)
    expect(after?.deleted).toBe(1)
    expect(after?.content).toBe('precious real content')
    expect(JSON.parse(after!.properties_json)['local:note']).toBe('keep me')

    // ...and the import still completed: the referencing block landed and
    // rewrote ((U)) to the deterministic id, so the ref resolves (at a
    // tombstone for now) rather than the guard breaking import/ref output.
    const refBlock = await readBlock(roamBlockId(WORKSPACE, 'refBlock195'))
    expect(refBlock?.content).toBe(`see ((${blockId}))`)
  })

  it('preserves a tombstone whose only payload is a real property (#195 properties arm)', async () => {
    // A data-bearing block can carry meaningful state with empty content
    // (e.g. a typed/annotated block). Create one directly, tombstone it,
    // then reference its uid from a placeholder-only import.
    const blockId = roamBlockId(WORKSPACE, 'propOnly195')
    await env.repo.tx(async tx => {
      await tx.create({
        id: blockId,
        workspaceId: WORKSPACE,
        parentId: null,
        orderKey: 'a0',
        content: '',
        properties: {'local:note': 'precious'},
      })
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.delete({id: blockId})
    expect((await readBlock(blockId))?.deleted).toBe(1)

    const placeholderExport: RoamExport = [
      {
        title: 'page-prop-only',
        uid: 'pagePropOnly195',
        children: [
          {
            string: 'see ((propOnly195))',
            uid: 'refPropOnly195',
            ':block/refs': [{':block/uid': 'propOnly195'}],
          },
        ],
      },
    ]
    await importRoam(placeholderExport, env.repo, {
      workspaceId: WORKSPACE, currentUserId: USER_ID,
    })

    // Empty content + no references, but a real property → still
    // data-bearing → must NOT be blank-restored.
    const after = await readBlock(blockId)
    expect(after?.deleted).toBe(1)
    expect(JSON.parse(after!.properties_json)['local:note']).toBe('precious')
  })

  it('preserves a tombstone whose only payload is references (#195 references arm)', async () => {
    // A data-bearing block can carry only outgoing references (empty
    // content, no properties) — e.g. a block that was just a link. Create
    // one directly, tombstone it, then reference its uid from a
    // placeholder-only import.
    const blockId = roamBlockId(WORKSPACE, 'refsOnly195')
    const refTargetId = roamBlockId(WORKSPACE, 'refsOnlyTarget195')
    await env.repo.tx(async tx => {
      await tx.create({
        id: blockId,
        workspaceId: WORKSPACE,
        parentId: null,
        orderKey: 'a0',
        content: '',
        references: [{id: refTargetId, alias: refTargetId}],
      })
    }, {scope: ChangeScope.BlockDefault})
    await env.repo.mutate.delete({id: blockId})
    expect((await readBlock(blockId))?.deleted).toBe(1)

    const placeholderExport: RoamExport = [
      {
        title: 'page-refs-only',
        uid: 'pageRefsOnly195',
        children: [
          {
            string: 'see ((refsOnly195))',
            uid: 'refRefsOnly195',
            ':block/refs': [{':block/uid': 'refsOnly195'}],
          },
        ],
      },
    ]
    await importRoam(placeholderExport, env.repo, {
      workspaceId: WORKSPACE, currentUserId: USER_ID,
    })

    // Empty content + no properties, but an outgoing reference → still
    // data-bearing → must NOT be blank-restored.
    const after = await readBlock(blockId)
    expect(after?.deleted).toBe(1)
    expect(JSON.parse(after!.references_json)).toEqual([{id: refTargetId, alias: refTargetId}])
  })

  it('leaves a tombstoned placeholder the user touched (any property → non-pristine) untouched (#195)', async () => {
    // First import emits a blank placeholder for the unresolved ((leafUi)).
    const placeholderExport: RoamExport = [
      {
        title: 'page-with-ui-ref',
        uid: 'pageUiRef',
        children: [
          {
            string: 'see ((leafUi))',
            uid: 'parentUiRef',
            ':block/refs': [{':block/uid': 'leafUi'}],
          },
        ],
      },
    ]
    await importRoam(placeholderExport, env.repo, {
      workspaceId: WORKSPACE, currentUserId: USER_ID,
    })

    const placeholderId = roamBlockId(WORKSPACE, 'leafUi')
    // The user touches the stub (collapses it → writes a property) before
    // deleting it. We deliberately do NOT keep a cosmetic-property
    // allowlist: ANY property makes the stub non-pristine, matching the
    // alias-seat "restorable transient tombstone" convention where a
    // user's explicit deletion is never undone.
    await env.repo.mutate.setProperty({
      id: placeholderId, schema: isCollapsedProp, value: true,
    })
    await env.repo.mutate.delete({id: placeholderId})
    const tombstoned = await readBlock(placeholderId)
    expect(tombstoned?.deleted).toBe(1)
    // Non-vacuous: the property must really be on the tombstone.
    expect(JSON.parse(tombstoned!.properties_json)[isCollapsedProp.name]).toBe(true)

    // Re-importing the same export must leave the touched stub tombstoned
    // (not blank-restored), preserving the row + its property.
    await importRoam(placeholderExport, env.repo, {
      workspaceId: WORKSPACE, currentUserId: USER_ID,
    })

    const after = await readBlock(placeholderId)
    expect(after?.deleted).toBe(1)
    expect(JSON.parse(after!.properties_json)[isCollapsedProp.name]).toBe(true)
  })

  it('leaves a tombstoned container with live children untouched instead of re-rooting its subtree (#195)', async () => {
    // Build a page → container → child tree where the container's own
    // content is empty but it has a LIVE child, then tombstone ONLY the
    // container (raw tx.delete, no cascade) — a deleted container that
    // still has a live subtree under a live page.
    const pageId = roamBlockId(WORKSPACE, 'containerPageUid')
    const containerId = roamBlockId(WORKSPACE, 'containerUid')
    const childId = roamBlockId(WORKSPACE, 'childUid')
    await env.repo.tx(async tx => {
      await tx.create({
        id: pageId, workspaceId: WORKSPACE,
        parentId: null, orderKey: 'a0', content: 'container page',
      })
      await tx.create({
        id: containerId, workspaceId: WORKSPACE,
        parentId: pageId, orderKey: 'a0', content: '',
      })
      await tx.create({
        id: childId, workspaceId: WORKSPACE,
        parentId: containerId, orderKey: 'a0', content: 'child content',
      })
      await tx.delete(containerId)
    }, {scope: ChangeScope.BlockDefault})
    expect((await readBlock(containerId))?.deleted).toBe(1)
    expect((await readBlock(childId))?.deleted).toBe(0)

    const placeholderExport: RoamExport = [
      {
        title: 'page-ref-container',
        uid: 'pageRefContainer',
        children: [
          {
            string: 'see ((containerUid))',
            uid: 'refContainer',
            ':block/refs': [{':block/uid': 'containerUid'}],
          },
        ],
      },
    ]
    await importRoam(placeholderExport, env.repo, {
      workspaceId: WORKSPACE, currentUserId: USER_ID,
    })

    // The container's own fields are empty, but its live child makes it
    // non-pristine: it stays tombstoned under its page (NOT resurrected
    // and re-rooted to the workspace root by a restore + move), and the
    // child stays under the container.
    const containerAfter = await readBlock(containerId)
    expect(containerAfter?.deleted).toBe(1)
    expect(containerAfter?.parent_id).toBe(pageId)
    const childAfter = await readBlock(childId)
    expect(childAfter?.deleted).toBe(0)
    expect(childAfter?.parent_id).toBe(containerId)
  })

  it('does not resurrect a tombstoned container whose whole subtree was deleted (#195)', async () => {
    // Build page → container(empty content) → child, then delete the
    // container via the cascading kernel mutator so the WHOLE subtree is
    // tombstoned. The container's own fields are empty and it has NO live
    // children — but its tombstoned child means it was a real user-deleted
    // container, not a never-populated stub. (This is the case tx.childrenOf
    // alone misses; isPristineRestorableStub passes {includeDeleted: true}.)
    const pageId = roamBlockId(WORKSPACE, 'delContainerPageUid')
    const containerId = roamBlockId(WORKSPACE, 'delContainerUid')
    const childId = roamBlockId(WORKSPACE, 'delChildUid')
    await env.repo.tx(async tx => {
      await tx.create({
        id: pageId, workspaceId: WORKSPACE,
        parentId: null, orderKey: 'a0', content: 'del container page',
      })
      await tx.create({
        id: containerId, workspaceId: WORKSPACE,
        parentId: pageId, orderKey: 'a0', content: '',
      })
      await tx.create({
        id: childId, workspaceId: WORKSPACE,
        parentId: containerId, orderKey: 'a0', content: 'child content',
      })
    }, {scope: ChangeScope.BlockDefault})
    // core.delete cascades — tombstones the container AND its subtree.
    await env.repo.mutate.delete({id: containerId})
    expect((await readBlock(containerId))?.deleted).toBe(1)
    expect((await readBlock(childId))?.deleted).toBe(1)

    const placeholderExport: RoamExport = [
      {
        title: 'page-ref-del-container',
        uid: 'pageRefDelContainer',
        children: [
          {
            string: 'see ((delContainerUid))',
            uid: 'refDelContainer',
            ':block/refs': [{':block/uid': 'delContainerUid'}],
          },
        ],
      },
    ]
    await importRoam(placeholderExport, env.repo, {
      workspaceId: WORKSPACE, currentUserId: USER_ID,
    })

    // Must stay tombstoned under its page — NOT resurrected (deleted→0)
    // and re-rooted as a blank stub, which would undo the user's deletion.
    const containerAfter = await readBlock(containerId)
    expect(containerAfter?.deleted).toBe(1)
    expect(containerAfter?.parent_id).toBe(pageId)
    expect((await readBlock(childId))?.deleted).toBe(1)

    // ...and the import still completed: the referencing block rewrote
    // ((delContainerUid)) to the deterministic id (resolving at the
    // tombstone) rather than the guard breaking import/ref output.
    const refBlock = await readBlock(roamBlockId(WORKSPACE, 'refDelContainer'))
    expect(refBlock?.content).toBe(`see ((${containerId}))`)
  })

  it('does not create placeholders for unconfirmed double-paren prose', async () => {
    const proseExport: RoamExport = [
      {
        title: 'prose refs',
        uid: 'prosePage',
        children: [
          {
            string: 'A collapsed ((open)) section and expandable ((text)) snippets',
            uid: 'proseBlock',
          },
        ],
      },
    ]

    const summary = await importRoam(proseExport, env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })

    expect(summary.placeholdersCreated).toBe(0)
    expect(summary.diagnostics.some(line => line.includes('leaked past placeholder registration')))
      .toBe(false)

    const block = await readBlock(roamBlockId(WORKSPACE, 'proseBlock'))
    expect(block?.content).toBe('A collapsed ((open)) section and expandable ((text)) snippets')
    expect(await readBlock(roamBlockId(WORKSPACE, 'open'))).toBeNull()
    expect(await readBlock(roamBlockId(WORKSPACE, 'text'))).toBeNull()
  })

  it('writes only into the workspaceId option, never bleeds into others', async () => {
    // Regression for "import picks the first workspace" — exercise
    // the full plan→reconcile→write path with two workspaces present
    // and confirm rows land exclusively in the requested one. The
    // shortcut UI reads `repo.activeWorkspaceId` and passes it as
    // `workspaceId` here, so this also pins the contract that
    // importRoam respects its `workspaceId` argument verbatim.
    const OTHER_WS = 'ws-2'

    // Pre-seed OTHER_WS with a block that owns the "wcs/plan" alias —
    // if reconcilePages or alias-resolution looked up against the
    // wrong workspace, the import would merge into THIS row instead
    // of creating a fresh page in WORKSPACE.
    await env.repo.tx(async tx => {
      await tx.create({
        id: 'other-ws-seed',
        workspaceId: OTHER_WS,
        parentId: null,
        orderKey: 'a0',
        content: 'wcs/plan',
        properties: {[aliasesProp.name]: aliasesProp.codec.encode(['wcs/plan'])},
      })
    }, {scope: ChangeScope.BlockDefault, allowUnloadedWorkspace: true})

    const summary = await importRoam(minimalExport, env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })

    // Same expectations as the basic-tree test — pages created (not
    // merged), wcs/plan landed at the planner's deterministic id in
    // WORKSPACE.
    expect(summary.pagesCreated).toBe(1)
    expect(summary.pagesMerged).toBe(0)
    const wcsPlan = await readBlock(roamBlockId(WORKSPACE, 'pageA'))
    expect(wcsPlan?.content).toBe('wcs/plan')

    // Cross-workspace check: every imported block carries
    // workspace_id = WORKSPACE. OTHER_WS still has just its seed row.
    const wsCounts = await env.h.db.getAll<{workspace_id: string; n: number}>(
      'SELECT workspace_id, COUNT(*) AS n FROM blocks WHERE deleted = 0 GROUP BY workspace_id ORDER BY workspace_id',
    )
    const byWs = new Map(wsCounts.map(r => [r.workspace_id, r.n]))
    expect(byWs.get(OTHER_WS)).toBe(1) // only the pre-seed
    // WORKSPACE has the import (page + 2 descendants + alias seat) +
    // any daily-note frontmatter materialized for the export's daily.
    expect(byWs.get(WORKSPACE)).toBeGreaterThan(1)

    // The pre-seed in OTHER_WS keeps its content untouched.
    const otherSeed = await readBlock('other-ws-seed')
    expect(otherSeed?.content).toBe('wcs/plan')
  })

  it('chunks descendants across multiple txs without breaking parent links', async () => {
    // A four-deep chain so the descendant phase sees three rows
    // (parent + mid + leaf — page row is written in the frontmatter
    // tx). Setting descendantChunkSize=2 splits parent+mid into
    // chunk 0 and leaf into chunk 1; the leaf's parent must be
    // committed before its insert fires the workspace-invariant
    // trigger.
    const chainExport: RoamExport = [
      {
        title: 'page-chain',
        uid: 'pageChain',
        children: [
          {
            string: 'parent',
            uid: 'chainParent',
            children: [
              {
                string: 'mid',
                uid: 'chainMid',
                children: [
                  {
                    string: 'leaf',
                    uid: 'chainLeaf',
                  },
                ],
              },
            ],
          },
        ],
      },
    ]
    const progress: string[] = []
    const summary = await importRoam(chainExport, env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
      descendantChunkSize: 2,
      onProgress: msg => progress.push(msg),
    })

    expect(summary.blocksWritten).toBe(3)
    // Two descendant chunks: 2 + 1. Per-chunk progress includes
    // throughput and ETA suffixes; we only assert the running counts
    // because timings are non-deterministic in tests.
    const chunkLogs = progress
      .filter(m => m.startsWith('Wrote descendants'))
      .map(m => m.replace(/ \(.*\)$/, ''))
    expect(chunkLogs).toEqual(['Wrote descendants 2/3', 'Wrote descendants 3/3'])

    const parent = await readBlock(roamBlockId(WORKSPACE, 'chainParent'))
    const mid = await readBlock(roamBlockId(WORKSPACE, 'chainMid'))
    const leaf = await readBlock(roamBlockId(WORKSPACE, 'chainLeaf'))
    expect(parent?.parent_id).toBe(roamBlockId(WORKSPACE, 'pageChain'))
    expect(mid?.parent_id).toBe(roamBlockId(WORKSPACE, 'chainParent'))
    expect(leaf?.parent_id).toBe(roamBlockId(WORKSPACE, 'chainMid'))
  })

  describe('the write-ahead log', () => {
    const threeDescendants: RoamExport = [{
      title: 'page-wa', uid: 'pageWa',
      children: [{string: 'a', uid: 'waA'}, {string: 'b', uid: 'waB'}, {string: 'c', uid: 'waC'}],
    }]
    /** Imports with the database reporting a log far past any limit, recording
     *  the checkpoints, the drain's swap threshold and the progress lines in one
     *  order. `onProgress` may throw, which is how a test fails the import
     *  partway. */
    const importAgainstAGrowingLog = async ({pages = threeDescendants, onProgress = () => {}, events = []}: {
      pages?: RoamExport
      onProgress?: (line: string) => void
      /** Pass one in to read it after an import that throws. */
      events?: string[]
    } = {}) => {
      // The RAW database, which the repo meters through a proxy; shared by
      // every test here, so restored.
      const executeSpy = spyOnOverfullLog(env.h.db, () => { events.push('checkpoint') })
      // The drain runs inside one writer lease, on that lease's connection.
      const writeLock = env.h.db.writeLock.bind(env.h.db)
      const lockSpy = vi.spyOn(env.h.db, 'writeLock').mockImplementation(fn => writeLock(tx => fn(
        Object.assign(Object.create(tx), {
          execute: (sql: string, params?: unknown[]) => {
            if (sql.startsWith('PRAGMA journal_size_limit')) events.push(sql)
            return tx.execute(sql, params)
          },
        }))))
      vi.spyOn(console, 'info').mockImplementation(() => {})
      try {
        await importRoam(pages, env.repo, {
          workspaceId: WORKSPACE,
          currentUserId: USER_ID,
          descendantChunkSize: 2,
          onProgress: msg => {
            const line = msg.replace(/ \(.*\)$/, '')
            events.push(line)
            onProgress(line)
          },
        })
      } finally {
        executeSpy.mockRestore()
        lockSpy.mockRestore()
        vi.mocked(console.info).mockRestore()
      }
      return events
    }
    const DRAINED = 'PRAGMA journal_size_limit=1'

    it('waits for it to be checkpointed before each chunk, and says why', async () => {
      const events = await importAgainstAGrowingLog()

      const descendants = events.slice(events.findIndex(e => e.startsWith('Wrote frontmatter')),
        events.findIndex(e => e.startsWith('All 3 descendants')))
        .filter(e => e === 'checkpoint' || /^(Wrote descendants|Paused|Resum)/.test(e))
      // Resuming is said too: otherwise the pause line stays up through
      // whatever the import does next, which can be one long transaction.
      expect(descendants).toEqual([
        expect.stringMatching(/^Paused/), 'checkpoint', expect.stringMatching(/^Resum/), 'Wrote descendants 2/3',
        expect.stringMatching(/^Paused/), 'checkpoint', expect.stringMatching(/^Resum/), 'Wrote descendants 3/3',
      ])
    })

    it('waits before the frontmatter and before each daily note too, which can be most of an import', async () => {
      const events = await importAgainstAGrowingLog({pages: [
        {title: 'April 28th, 2026', uid: '04-28-2026', children: [{string: 'x', uid: 'waDaily1'}]},
        {title: 'April 29th, 2026', uid: '04-29-2026', children: [{string: 'y', uid: 'waDaily2'}]},
      ]})

      const beforeFrontmatter = events.slice(0, events.findIndex(e => e.startsWith('Wrote frontmatter')))
      const dailies = beforeFrontmatter.slice(0, beforeFrontmatter.findIndex(e => e.startsWith('Materialised')))
      expect(dailies.filter(e => e === 'checkpoint')).toHaveLength(2)
      expect(beforeFrontmatter.filter(e => e === 'checkpoint')).toHaveLength(3)
    })

    it('drains it once everything is written, so a reload does not re-read it', async () => {
      const events = await importAgainstAGrowingLog()

      // The import log is its last write.
      const lastWrite = events.findIndex(e => e.startsWith('Wrote import-log block'))
      expect(lastWrite).toBeGreaterThan(-1)
      expect(events.indexOf(DRAINED, lastWrite)).toBeGreaterThan(lastWrite)
    })

    it('drains it when a chunk fails partway, and still reports that failure', async () => {
      const events: string[] = []
      await expect(importAgainstAGrowingLog({events, onProgress: line => {
        if (line === 'Wrote descendants 2/3') throw new Error('chunk 2 failed')
      }})).rejects.toThrow('chunk 2 failed')

      expect(events).not.toContain('Wrote descendants 3/3')
      expect(events.indexOf(DRAINED)).toBeGreaterThan(events.indexOf('Wrote descendants 2/3'))
    })
  })

  it('writes a grouped post-import log block on today\'s daily-note', async () => {
    // Export with two URL siblings (case 2 → list) and a deeply
    // nested attribute that triggers the "depth > 2" diagnostic.
    const noisyExport: RoamExport = [
      {
        title: 'noisy-page',
        uid: 'noisyPage',
        children: [
          {string: 'URL::https://a.example', uid: 'u1'},
          {string: 'URL::https://b.example', uid: 'u2'},
          {
            string: 'parent',
            uid: 'parent1',
            children: [{
              string: 'A::a',
              uid: 'A1',
              children: [{
                string: 'B::b',
                uid: 'B1',
                children: [{string: 'C::c', uid: 'C1'}],
              }],
            }],
          },
        ],
      },
    ]
    const summary = await importRoam(noisyExport, env.repo, {
      workspaceId: WORKSPACE, currentUserId: USER_ID,
    })
    expect(summary.diagnostics.length).toBeGreaterThan(0)

    const dailyId = dailyNoteBlockId(WORKSPACE, todayIso())
    // Find the import-log header — direct child of today's daily whose
    // content starts with "Roam import".
    const dailyChildren = await env.h.db.getAll<{
      id: string
      content: string
      order_key: string
    }>(
      'SELECT id, content, order_key FROM blocks WHERE parent_id = ? AND deleted = 0 ORDER BY order_key, id',
      [dailyId],
    )
    const header = dailyChildren.find(c => c.content.startsWith('Roam import '))
    expect(header).toBeDefined()
    expect(header!.content).toContain(`${summary.diagnostics.length} notes`)

    const sections = await env.h.db.getAll<{id: string, content: string}>(
      'SELECT id, content FROM blocks WHERE parent_id = ? AND deleted = 0 ORDER BY order_key, id',
      [header!.id],
    )
    const summarySection = sections.find(c => c.content === 'Summary')
    expect(summarySection).toBeDefined()
    const summaryLines = await env.h.db.getAll<{content: string}>(
      'SELECT content FROM blocks WHERE parent_id = ? AND deleted = 0 ORDER BY order_key, id',
      [summarySection!.id],
    )
    expect(summaryLines.map(line => line.content)).toContain('Pages: 1 new, 0 merged, 0 daily')

    const notesSection = sections.find(c => c.content === `Notes (${summary.diagnostics.length})`)
    expect(notesSection).toBeDefined()
    const noteGroups = await env.h.db.getAll<{id: string, content: string}>(
      'SELECT id, content FROM blocks WHERE parent_id = ? AND deleted = 0 ORDER BY order_key, id',
      [notesSection!.id],
    )
    const propertyGroup = noteGroups.find(c => c.content.startsWith('Properties and schemas '))
    expect(propertyGroup).toBeDefined()
    const propertyNotes = await env.h.db.getAll<{id: string, content: string}>(
      'SELECT id, content FROM blocks WHERE parent_id = ? AND deleted = 0 ORDER BY order_key, id',
      [propertyGroup!.id],
    )
    const deepHoists = propertyNotes.find(line => line.content.startsWith('Deep attribute hoists '))
    expect(deepHoists).toBeDefined()
    const deepHoistChildren = await env.h.db.getAll<{content: string}>(
      'SELECT content FROM blocks WHERE parent_id = ? AND deleted = 0 ORDER BY order_key, id',
      [deepHoists!.id],
    )
    expect(deepHoistChildren.map(line => line.content)).toContain('C depth 3: 1')
    expect(deepHoistChildren.map(line => line.content)).toContain('Samples')
  })

  it('reports schema inference near-misses in the import log', async () => {
    const nearMissExport: RoamExport = Array.from({length: 20}, (_, i) => ({
      title: `near miss ${i}`,
      uid: `nearMissPage${i}`,
      children: [{
        string: i >= 17 ? `related::plain text [[Topic ${i}]]` : `related::[[Topic ${i}]]`,
        uid: `nearMissRelated${i}`,
      }],
    }))

    const summary = await importRoam(nearMissExport, env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })

    expect(summary.diagnostics).toEqual(expect.arrayContaining([
      expect.stringContaining('property "roam:related" inferred string, but 17/20 values (85%) looked like refList'),
    ]))

    const dailyChildren = await readChildren(dailyNoteBlockId(WORKSPACE, todayIso()))
    const header = dailyChildren.find(c => c.content.startsWith('Roam import '))
    expect(header).toBeDefined()
    const sections = await readChildren(header!.id)
    const notesSection = sections.find(c => c.content === `Notes (${summary.diagnostics.length})`)
    expect(notesSection).toBeDefined()
    const noteGroups = await readChildren(notesSection!.id)
    const propertyGroup = noteGroups.find(c => c.content.startsWith('Properties and schemas '))
    expect(propertyGroup).toBeDefined()
    const propertySections = await readChildren(propertyGroup!.id)
    const nearMisses = propertySections.find(c => c.content === 'Schema inference near-misses (1)')
    expect(nearMisses).toBeDefined()
    const nearMissLines = await readChildren(nearMisses!.id)
    expect(nearMissLines).toHaveLength(1)
    expect(nearMissLines[0].content).toContain(
      'property "roam:related" inferred string, but 17/20 values (85%) looked like refList',
    )
    const nearMissChildren = await readChildren(nearMissLines[0].id)
    expect(nearMissChildren.map(line => line.content)).toEqual([
      `((${roamBlockId(WORKSPACE, 'nearMissPage17')}))="plain text [[Topic 17]]"`,
      `((${roamBlockId(WORKSPACE, 'nearMissPage18')}))="plain text [[Topic 18]]"`,
      `((${roamBlockId(WORKSPACE, 'nearMissPage19')}))="plain text [[Topic 19]]"`,
    ])
  })

  it('lists every multiple-marker SRS case in the import report', async () => {
    const srsExport: RoamExport = [{
      title: 'many duplicate srs markers',
      uid: 'manyDuplicateSrsMarkersPage',
      children: Array.from({length: 10}, (_, i) => ({
        string: `parent ${i}`,
        uid: `multiSrsParent${i}`,
        children: [
          {
            string: '[[[[interval]]:5]] [[[[factor]]:2.00]] [[June 6th, 2026]]',
            uid: `multiSrsFirst${i}`,
          },
          {
            string: '[[[[interval]]:7]] [[[[factor]]:2.10]] [[June 8th, 2026]]',
            uid: `multiSrsSecond${i}`,
          },
        ],
      })),
    }]

    const summary = await importRoam(srsExport, env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })

    expect(summary.diagnostics.filter(line =>
      line.startsWith('Multiple marker-only Roam SRS children'),
    )).toHaveLength(10)

    const dailyChildren = await readChildren(dailyNoteBlockId(WORKSPACE, todayIso()))
    const header = dailyChildren.find(c => c.content.startsWith('Roam import '))
    expect(header).toBeDefined()
    const sections = await readChildren(header!.id)
    const notesSection = sections.find(c => c.content === `Notes (${summary.diagnostics.length})`)
    expect(notesSection).toBeDefined()
    const noteGroups = await readChildren(notesSection!.id)
    const srsGroup = noteGroups.find(c => c.content.startsWith('SRS and roam/memo '))
    expect(srsGroup).toBeDefined()
    const srsSections = await readChildren(srsGroup!.id)
    const multipleMarkers = srsSections.find(c => c.content === 'Multiple marker-only SRS children (10)')
    expect(multipleMarkers).toBeDefined()
    const markerLines = await readChildren(multipleMarkers!.id)
    expect(markerLines).toHaveLength(10)
    expect(markerLines.map(line => line.content)).toContain(
      `Multiple marker-only Roam SRS children under block ((${roamBlockId(WORKSPACE, 'multiSrsParent9')})); promoted latest due date June 8th, 2026 ((${roamBlockId(WORKSPACE, 'multiSrsSecond9')})) and preserved 1 additional marker block(s) literally.`,
    )
    expect(markerLines.some(line => line.content.includes('omitted from this report section')))
      .toBe(false)
  })

  it('lists every missing-date SRS marker in the import report', async () => {
    const srsExport: RoamExport = [{
      title: 'many missing-date srs markers',
      uid: 'manyMissingDateSrsPage',
      children: Array.from({length: 10}, (_, i) => ({
        string: `[[[[interval]]:${i + 1}]] [[[[factor]]:2.00]] ;tomorrow;`,
        uid: `missingDateSrs${i}`,
      })),
    }]

    const summary = await importRoam(srsExport, env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })

    expect(summary.diagnostics.filter(line =>
      line.includes('has interval/factor but no parseable daily review date'),
    )).toHaveLength(10)

    const dailyChildren = await readChildren(dailyNoteBlockId(WORKSPACE, todayIso()))
    const header = dailyChildren.find(c => c.content.startsWith('Roam import '))
    expect(header).toBeDefined()
    const sections = await readChildren(header!.id)
    const notesSection = sections.find(c => c.content === `Notes (${summary.diagnostics.length})`)
    expect(notesSection).toBeDefined()
    const noteGroups = await readChildren(notesSection!.id)
    const srsGroup = noteGroups.find(c => c.content.startsWith('SRS and roam/memo '))
    expect(srsGroup).toBeDefined()
    const srsSections = await readChildren(srsGroup!.id)
    const missingDates = srsSections.find(c => c.content === 'SRS markers missing review dates (10)')
    expect(missingDates).toBeDefined()
    const missingDateLines = await readChildren(missingDates!.id)
    expect(missingDateLines).toHaveLength(10)
    expect(missingDateLines.map(line => line.content)).toContain(
      `Roam SRS marker on block ((${roamBlockId(WORKSPACE, 'missingDateSrs9')})) has interval/factor but no parseable daily review date; preserved literally without SRS properties.`,
    )
    expect(missingDateLines.some(line => line.content.includes('omitted from this report section')))
      .toBe(false)
  })

  it('links Roam uid diagnostics in the import report to imported blocks', async () => {
    const srsExport: RoamExport = [{
      title: 'bad srs report link',
      uid: 'badSrsReportPage',
      children: [{
        string: '[[[[interval]]:615.9]] [[[[factor]]:1.60]] [[January 29th, 202 6]] *',
        uid: 'badSrsUid',
      }],
    }]

    const summary = await importRoam(srsExport, env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })

    expect(summary.diagnostics.some(line => line.includes('uid badSrsUid'))).toBe(true)

    const dailyChildren = await readChildren(dailyNoteBlockId(WORKSPACE, todayIso()))
    const header = dailyChildren.find(c => c.content.startsWith('Roam import '))
    expect(header).toBeDefined()
    const sections = await readChildren(header!.id)
    const notesSection = sections.find(c => c.content === `Notes (${summary.diagnostics.length})`)
    expect(notesSection).toBeDefined()
    const noteGroups = await readChildren(notesSection!.id)
    const srsGroup = noteGroups.find(c => c.content.startsWith('SRS and roam/memo '))
    expect(srsGroup).toBeDefined()
    const srsSections = await readChildren(srsGroup!.id)
    const missingDates = srsSections.find(c => c.content === 'SRS markers missing review dates (1)')
    expect(missingDates).toBeDefined()
    const missingDateLines = await readChildren(missingDates!.id)
    expect(missingDateLines.map(line => line.content)).toEqual([
      `Roam SRS marker on block ((${roamBlockId(WORKSPACE, 'badSrsUid')})) has interval/factor but no parseable daily review date; preserved literally without SRS properties.`,
    ])
    expect(missingDateLines[0].content).not.toContain('badSrsUid')
  })

  it('posts isa type candidates to the import report block', async () => {
    const typedExport: RoamExport = [
      {
        title: 'Ada Lovelace',
        uid: 'adaPage',
        children: [
          {string: 'isa::[[import-test-person]]', uid: 'adaIsa'},
          {string: 'twitter::@ada', uid: 'adaTwitter'},
          {string: 'website::https://ada.example', uid: 'adaWebsite'},
        ],
      },
      {
        title: 'Grace Hopper',
        uid: 'gracePage',
        children: [
          {string: 'isa::[[import-test-person]]', uid: 'graceIsa'},
          {string: 'twitter::@grace', uid: 'graceTwitter'},
          {string: 'company::[[Navy]]', uid: 'graceCompany'},
        ],
      },
      {
        title: 'A Good Book',
        uid: 'bookPage',
        children: [
          {string: 'isa::[[import-test-book]]', uid: 'bookIsa'},
          {string: 'author::[[Some Author]]', uid: 'bookAuthor'},
        ],
      },
      {
        title: 'Mixed SRS marker',
        uid: 'mixedSrsPage',
        children: [
          {string: 'isa::[[[[interval]]:241.0]] [[[[factor]]:1.30]]', uid: 'mixedSrsIsa'},
        ],
      },
    ]

    const summary = await importRoam(typedExport, env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })

    expect(summary.typeCandidates.map(candidate => candidate.alias))
      .toEqual(['import-test-person', 'import-test-book'])
    const personCandidate = summary.typeCandidates[0]
    expect(personCandidate).toMatchObject({
      alias: 'import-test-person',
      count: 2,
      commonProperties: [{name: 'roam:twitter', count: 2, percent: 100}],
    })
    // targetBlockId resolves to a non-null block id via the seat-
    // materialization pass — the "Person" page is referenced via
    // isa:: so its alias is in aliasIdMap.
    expect(typeof personCandidate.targetBlockId).toBe('string')
    expect(personCandidate.targetBlockId).not.toBe('')

    const dailyId = dailyNoteBlockId(WORKSPACE, todayIso())
    const dailyChildren = await env.h.db.getAll<{
      id: string
      content: string
      order_key: string
    }>(
      'SELECT id, content, order_key FROM blocks WHERE parent_id = ? AND deleted = 0 ORDER BY order_key, id',
      [dailyId],
    )
    const header = dailyChildren.find(c => c.content.startsWith('Roam import '))
    expect(header).toBeDefined()
    expect(header!.content).toContain('2 type candidates')

    const reportChildren = await env.h.db.getAll<{id: string, content: string}>(
      'SELECT id, content FROM blocks WHERE parent_id = ? AND deleted = 0 ORDER BY order_key, id',
      [header!.id],
    )
    const section = reportChildren.find(c => c.content === 'Type candidates from isa::')
    expect(section).toBeDefined()

    const confidenceSections = await env.h.db.getAll<{id: string, content: string}>(
      'SELECT id, content FROM blocks WHERE parent_id = ? AND deleted = 0 ORDER BY order_key, id',
      [section!.id],
    )
    const highConfidence = confidenceSections.find(c => c.content === 'High-confidence (1)')
    expect(highConfidence).toBeDefined()
    const highConfidenceLines = await env.h.db.getAll<{content: string}>(
      'SELECT content FROM blocks WHERE parent_id = ? AND deleted = 0 ORDER BY order_key, id',
      [highConfidence!.id],
    )
    expect(highConfidenceLines).toHaveLength(1)
    expect(highConfidenceLines[0].content).toMatch(
      /^\[\[import-test-person\]\] \([0-9a-f-]+\) — 2 nodes; common props: roam:twitter 2\/2 \(100%\)$/,
    )

    const lowerConfidence = confidenceSections.find(c => c.content === 'Lower-confidence / needs review (1)')
    expect(lowerConfidence).toBeDefined()
    const lowerConfidenceLines = await env.h.db.getAll<{content: string}>(
      'SELECT content FROM blocks WHERE parent_id = ? AND deleted = 0 ORDER BY order_key, id',
      [lowerConfidence!.id],
    )
    expect(lowerConfidenceLines).toHaveLength(1)
    expect(lowerConfidenceLines[0].content).toMatch(
      /^\[\[import-test-book\]\] \([0-9a-f-]+\) — 1 node; common props: roam:author 1\/1 \(100%\)$/,
    )
  })

  it('merges imported pages through page_alias properties and reports the merge set', async () => {
    const aliasExport: RoamExport = [
      {
        title: 'page z',
        uid: 'pageZ',
        children: [
          {string: 'z child', uid: 'zChild'},
        ],
      },
      {
        title: 'page y',
        uid: 'pageY',
        children: [
          {string: 'page_alias::[[page z]]', uid: 'aliasYZ'},
          {string: 'y child', uid: 'yChild'},
        ],
      },
      {
        title: 'page x',
        uid: 'pageX',
        children: [
          {string: 'page_alias::[[page y]]', uid: 'aliasXY'},
          {string: 'x child', uid: 'xChild'},
        ],
      },
    ]

    const summary = await importRoam(aliasExport, env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })

    expect(summary.pagesCreated).toBe(1)
    expect(summary.pagesMerged).toBe(2)
    expect(summary.diagnostics).toContain(
      "[[page x]] also had 'page y' and 'page z' merged in bc of the alias rule",
    )

    const canonicalId = roamBlockId(WORKSPACE, 'pageX')
    const canonical = await readBlock(canonicalId)
    expect(canonical).not.toBeNull()
    expect(JSON.parse(canonical!.properties_json)[aliasesProp.name])
      .toEqual(['page x', 'page y', 'page z'])

    expect(await readBlock(roamBlockId(WORKSPACE, 'pageY'))).toBeNull()
    expect(await readBlock(roamBlockId(WORKSPACE, 'pageZ'))).toBeNull()

    const yChild = await readBlock(roamBlockId(WORKSPACE, 'yChild'))
    const zChild = await readBlock(roamBlockId(WORKSPACE, 'zChild'))
    expect(yChild?.parent_id).toBe(canonicalId)
    expect(zChild?.parent_id).toBe(canonicalId)

    const aliasBlock = await readBlock(roamBlockId(WORKSPACE, 'aliasXY'))
    expect(aliasBlock?.parent_id).toBe(canonicalId)
    expect(aliasBlock?.content).toBe('page_alias::[[page y]]')
  })

  it('merges pages that claim the same page_alias into one canonical page', async () => {
    const aliasExport: RoamExport = [
      {
        title: 'canonical page',
        uid: 'canonicalAliasPage',
        children: [
          {string: 'page_alias::[[shared alias]]', uid: 'canonicalAliasBlock'},
          {string: 'canonical child', uid: 'canonicalChild'},
        ],
      },
      {
        title: 'duplicate page',
        uid: 'duplicateAliasPage',
        children: [
          {string: 'page_alias::[[shared alias]]', uid: 'duplicateAliasBlock'},
          {string: 'duplicate child', uid: 'duplicateChild'},
        ],
      },
    ]

    const summary = await importRoam(aliasExport, env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })

    expect(summary.pagesCreated).toBe(1)
    expect(summary.pagesMerged).toBe(1)
    expect(summary.diagnostics).toContain(
      "[[canonical page]] also had 'duplicate page' merged in bc of the alias rule",
    )

    const canonicalId = roamBlockId(WORKSPACE, 'canonicalAliasPage')
    const canonical = await readBlock(canonicalId)
    expect(canonical).not.toBeNull()
    expect(JSON.parse(canonical!.properties_json)[aliasesProp.name])
      .toEqual(['canonical page', 'duplicate page', 'shared alias'])
    expect(await readBlock(roamBlockId(WORKSPACE, 'duplicateAliasPage'))).toBeNull()

    const duplicateChild = await readBlock(roamBlockId(WORKSPACE, 'duplicateChild'))
    expect(duplicateChild?.parent_id).toBe(canonicalId)

    const duplicateAliasBlock = await readBlock(roamBlockId(WORKSPACE, 'duplicateAliasBlock'))
    expect(duplicateAliasBlock?.parent_id).toBe(canonicalId)
  })

  it('lists all non-standard page aliases and alias merges in the import report', async () => {
    const nonStandardPages: RoamExport = Array.from({length: 10}, (_, i) => ({
      title: `non-standard aliases ${i}`,
      uid: `nonStdPage${i}`,
      children: [
        {string: `page_alias::plain alias ${i}`, uid: `nonStdAlias${i}`},
      ],
    }))
    const mergePages: RoamExport = Array.from({length: 10}, (_, i) => [
      {
        title: `merge target ${i}`,
        uid: `mergeTarget${i}`,
        children: [
          {string: `page_alias::[[merge source ${i}]]`, uid: `mergeAlias${i}`},
        ],
      },
      {
        title: `merge source ${i}`,
        uid: `mergeSource${i}`,
        children: [
          {string: `source child ${i}`, uid: `mergeSourceChild${i}`},
        ],
      },
    ]).flat()

    const summary = await importRoam([...nonStandardPages, ...mergePages], env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })

    expect(summary.diagnostics.filter(line => line.startsWith('Non-standard page_alias')))
      .toHaveLength(10)
    expect(summary.diagnostics.filter(line => line.includes('merged in bc of the alias rule')))
      .toHaveLength(10)

    const dailyChildren = await readChildren(dailyNoteBlockId(WORKSPACE, todayIso()))
    const header = dailyChildren.find(c => c.content.startsWith('Roam import '))
    expect(header).toBeDefined()

    const sections = await readChildren(header!.id)
    const notesSection = sections.find(c => c.content === `Notes (${summary.diagnostics.length})`)
    expect(notesSection).toBeDefined()

    const noteGroups = await readChildren(notesSection!.id)
    const pageAliasGroup = noteGroups.find(c => c.content.startsWith('Page aliases '))
    expect(pageAliasGroup).toBeDefined()

    const pageAliasSections = await readChildren(pageAliasGroup!.id)
    const nonStandardSection = pageAliasSections.find(c =>
      c.content === 'Non-standard page_alias values (10)')
    expect(nonStandardSection).toBeDefined()
    const nonStandardLines = await readChildren(nonStandardSection!.id)
    expect(nonStandardLines).toHaveLength(10)
    expect(nonStandardLines.map(line => line.content)).toContain(
      `Non-standard page_alias on [[non-standard aliases 9]] ((${roamBlockId(WORKSPACE, 'nonStdPage9')})) was not used for alias-rule merging: "plain alias 9"`,
    )
    expect(nonStandardLines.some(line => line.content.includes('omitted from this report section')))
      .toBe(false)

    const mergeSection = pageAliasSections.find(c => c.content === 'Alias-rule page merges (10)')
    expect(mergeSection).toBeDefined()
    const mergeLines = await readChildren(mergeSection!.id)
    expect(mergeLines).toHaveLength(10)
    expect(mergeLines.map(line => line.content)).toContain(
      "[[merge target 9]] also had 'merge source 9' merged in bc of the alias rule",
    )
    expect(mergeLines.some(line => line.content.includes('omitted from this report section')))
      .toBe(false)
  })

  it('materializes conservative non-standard page_alias values without merging pages', async () => {
    const aliasExport: RoamExport = [
      {
        title: 'Page Owner @sample',
        uid: 'ownerPage',
        children: [
          {string: 'page_alias::"Alias One", "Sample Person"', uid: 'sampleAliases'},
        ],
      },
      {
        title: 'Sample Person',
        uid: 'personPage',
        children: [
          {string: 'still its own page', uid: 'personChild'},
        ],
      },
    ]

    const summary = await importRoam(aliasExport, env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })

    expect(summary.pagesCreated).toBe(2)
    expect(summary.pagesMerged).toBe(0)
    expect(summary.aliasBlocksCreated).toBe(1)

    const owner = await readBlock(roamBlockId(WORKSPACE, 'ownerPage'))
    expect(owner).not.toBeNull()
    const ownerProperties = JSON.parse(owner!.properties_json) as Record<string, unknown>
    expect(ownerProperties[ROAM_PAGE_ALIAS_PROP]).toEqual([
      computeAliasSeatId(PLAINTEXT_ALIAS_SEATS, 'Alias One', WORKSPACE),
      roamBlockId(WORKSPACE, 'personPage'),
    ])
    expect(ownerProperties[aliasesProp.name]).toEqual(['Page Owner @sample'])

    const person = await readBlock(roamBlockId(WORKSPACE, 'personPage'))
    expect(person).not.toBeNull()
    expect(person?.parent_id).toBeNull()
  })

  it('stores mixed scalar and multi-value Roam attributes as arrays', async () => {
    const contactsExport: RoamExport = [
      {
        title: 'single contact fields',
        uid: 'singleContact',
        children: [
          {string: 'email::gliderok@gmail.com', uid: 'singleEmail'},
          {string: 'Twitter::https://twitter.com/anthosewolves', uid: 'singleTwitter'},
        ],
      },
      {
        title: 'multi contact fields',
        uid: 'multiContact',
        children: [
          {
            string: 'email::',
            uid: 'multiEmail',
            children: [
              {string: 'gliderok@gmail.com', uid: 'multiEmailA'},
              {string: 'aix123@yandex.ru', uid: 'multiEmailB'},
            ],
          },
          {
            string: 'Twitter::',
            uid: 'multiTwitter',
            children: [
              {string: 'https://twitter.com/anthosewolves', uid: 'multiTwitterA'},
              {string: 'https://twitter.com/spolakh', uid: 'multiTwitterB'},
            ],
          },
        ],
      },
    ]

    await importRoam(contactsExport, env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })

    const single = await readBlock(roamBlockId(WORKSPACE, 'singleContact'))
    const singleProps = JSON.parse(single!.properties_json) as Record<string, unknown>
    expect(singleProps['roam:email']).toEqual(['gliderok@gmail.com'])
    expect(singleProps['roam:Twitter']).toEqual(['https://twitter.com/anthosewolves'])

    const multi = await readBlock(roamBlockId(WORKSPACE, 'multiContact'))
    const multiProps = JSON.parse(multi!.properties_json) as Record<string, unknown>
    expect(multiProps['roam:email']).toEqual(['gliderok@gmail.com', 'aix123@yandex.ru'])
    expect(multiProps['roam:Twitter']).toEqual([
      'https://twitter.com/anthosewolves',
      'https://twitter.com/spolakh',
    ])
  })

  it('does not merge daily pages through page_alias properties', async () => {
    const aliasExport: RoamExport = [
      {
        title: 'Sunday',
        uid: 'sundayPage',
        children: [
          {string: 'page_alias::[[March 8th, 2020]]', uid: 'sundayAlias'},
        ],
      },
      {
        title: 'March 8th, 2020',
        uid: '03-08-2020',
        children: [
          {string: 'daily child', uid: 'dailyChildForAlias'},
        ],
      },
    ]

    const summary = await importRoam(aliasExport, env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })

    expect(summary.pagesCreated).toBe(1)
    expect(summary.pagesDaily).toBe(1)
    expect(summary.pagesMerged).toBe(0)
    expect(summary.diagnostics.some(d =>
      d.includes('Skipped 1 daily-shaped page_alias merge') &&
      d.includes('[[Sunday]] -> [[March 8th, 2020]]'),
    )).toBe(true)

    const sunday = await readBlock(roamBlockId(WORKSPACE, 'sundayPage'))
    expect(JSON.parse(sunday!.properties_json)[aliasesProp.name]).toEqual(['Sunday'])
    expect(await readBlock(dailyNoteBlockId(WORKSPACE, '2020-03-08'))).not.toBeNull()
  })

  it('imports Roam SRS SM-2.5 markers as typed parent metadata', async () => {
    const summary = await importRoam(srsMarkerExport, env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })

    expect(summary.aliasBlocksCreated).toBe(4)

    const parent = await readBlock(roamBlockId(WORKSPACE, 'srsParent'))
    const props = JSON.parse(parent!.properties_json) as Record<string, unknown>
    const nextReviewDateId = dailyNoteBlockId(WORKSPACE, '2026-06-06')

    expect(props[typesProp.name]).toContain(SRS_SM25_TYPE)
    expect(props[srsIntervalProp.name]).toBe(31.1)
    expect(props[srsFactorProp.name]).toBe(2.5)
    expect(props[srsNextReviewDateProp.name]).toBe(nextReviewDateId)
    expect(props[srsReviewCountProp.name]).toBe(3)

    const refs = JSON.parse(parent!.references_json) as {
      id: string
      alias: string
      sourceField?: string
    }[]
    expect(refs).toContainEqual({
      id: nextReviewDateId,
      alias: nextReviewDateId,
      sourceField: srsNextReviewDateProp.name,
    })

    const daily = await readBlock(nextReviewDateId)
    expect(daily).not.toBeNull()

    const marker = await readBlock(roamBlockId(WORKSPACE, 'srsMarker'))
    expect(marker?.content)
      .toBe('[[[[interval]]:31.1]] [[[[factor]]:2.50]] [[June 6th, 2026]] * * *')
    const markerRefs = JSON.parse(marker!.references_json) as {id: string, alias: string}[]
    expect(markerRefs).toEqual(expect.arrayContaining([
      {
        id: computeAliasSeatId(PLAINTEXT_ALIAS_SEATS, '[[interval]]:31.1', WORKSPACE),
        alias: '[[interval]]:31.1',
      },
      {
        id: computeAliasSeatId(PLAINTEXT_ALIAS_SEATS, 'interval', WORKSPACE),
        alias: 'interval',
      },
      {
        id: computeAliasSeatId(PLAINTEXT_ALIAS_SEATS, '[[factor]]:2.50', WORKSPACE),
        alias: '[[factor]]:2.50',
      },
      {
        id: computeAliasSeatId(PLAINTEXT_ALIAS_SEATS, 'factor', WORKSPACE),
        alias: 'factor',
      },
      {
        id: nextReviewDateId,
        alias: 'June 6th, 2026',
      },
    ]))
  })

  it('materialises the SRS review date when an ordinary page already claims its alias', async () => {
    const alias = 'June 6th, 2026'
    const claimantId = 'review-day-alias-claimant'
    const noteId = dailyNoteBlockId(WORKSPACE, '2026-06-06')
    const parentId = roamBlockId(WORKSPACE, 'srsParent')
    await env.repo.tx(async tx => {
      await tx.create({
        id: claimantId,
        workspaceId: WORKSPACE,
        parentId: null,
        orderKey: 'a0',
        content: 'Ordinary page content',
        properties: addBlockTypeToProperties({
          [aliasesProp.name]: aliasesProp.codec.encode([alias]),
        }, PAGE_TYPE),
      })
    }, {scope: ChangeScope.BlockDefault})
    expect((await env.repo.query.aliasLookup({workspaceId: WORKSPACE, alias}).load())?.id)
      .toBe(claimantId)
    expect(await readBlock(noteId)).toBeNull()

    await importRoam(srsMarkerExport, env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })

    const parent = await readBlock(parentId)
    const props = JSON.parse(parent!.properties_json) as Record<string, unknown>
    expect(props[typesProp.name]).toContain(SRS_SM25_TYPE)
    expect(props[srsNextReviewDateProp.name]).toBe(noteId)
    expect(await env.h.db.getAll<{target_id: string}>(
      'SELECT target_id FROM block_references WHERE source_id = ? AND source_field = ?',
      [parentId, srsNextReviewDateProp.name],
    )).toEqual([{target_id: noteId}])

    const claimant = await readBlock(claimantId)
    expect(claimant).toMatchObject({deleted: 0, content: 'Ordinary page content'})
    expect(JSON.parse(claimant!.properties_json)[aliasesProp.name]).toEqual([alias])
    expect((await env.repo.query.aliasLookup({workspaceId: WORKSPACE, alias}).load())?.id)
      .toBe(claimantId)

    const note = await readBlock(noteId)
    expect(note).toMatchObject({deleted: 0})
    const noteProps = JSON.parse(note!.properties_json) as Record<string, unknown>
    expect(noteProps[typesProp.name]).toContain(DAILY_NOTE_TYPE)
    expect(noteProps[dailyNoteDateProp.name]).toBe('2026-06-06T00:00:00.000Z')
  })

  it('imports embedded Roam SRS SM-2.5 markers as typed block metadata', async () => {
    const srsExport: RoamExport = [
      {
        title: 'srs',
        uid: 'srsPage',
        children: [
          {
            string: 'parent',
            uid: 'srsParent',
            children: [
              {
                string: 'check in [[[[interval]]:31.1]] [[[[factor]]:2.50]] [[June 6th, 2026]]',
                uid: 'srsTask',
              },
            ],
          },
        ],
      },
    ]

    const summary = await importRoam(srsExport, env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })

    expect(summary.diagnostics.some(d => d.includes('SRS marker conflict'))).toBe(false)

    const parent = await readBlock(roamBlockId(WORKSPACE, 'srsParent'))
    const parentProps = JSON.parse(parent!.properties_json) as Record<string, unknown>
    expect(parentProps[srsIntervalProp.name]).toBeUndefined()

    const task = await readBlock(roamBlockId(WORKSPACE, 'srsTask'))
    const taskProps = JSON.parse(task!.properties_json) as Record<string, unknown>
    expect(taskProps[typesProp.name]).toContain(SRS_SM25_TYPE)
    expect(taskProps[srsIntervalProp.name]).toBe(31.1)
    expect(taskProps[srsFactorProp.name]).toBe(2.5)
    expect(taskProps[srsReviewCountProp.name]).toBe(0)
    expect(taskProps[srsNextReviewDateProp.name])
      .toBe(dailyNoteBlockId(WORKSPACE, '2026-06-06'))
  })

  it('imports roam/memo review snapshots and reports existing SRS conflicts', async () => {
    const targetId = roamBlockId(WORKSPACE, 'targetUid')
    await env.repo.tx(async tx => {
      await tx.create({
        id: targetId,
        workspaceId: WORKSPACE,
        parentId: null,
        orderKey: 'a0',
        content: 'old card',
        properties: {
          [typesProp.name]: typesProp.codec.encode([SRS_SM25_TYPE]),
          [srsIntervalProp.name]: 99,
        },
      })
    }, {scope: ChangeScope.BlockDefault, description: 'seed conflict'})

    const memoExport: RoamExport = [
      {
        title: 'cards',
        uid: 'cardsPage',
        children: [{string: 'Question #memo', uid: 'targetUid'}],
      },
      {
        title: 'roam/memo',
        uid: 'memoPage',
        children: [{
          string: 'data',
          uid: 'memoData',
          children: [{
            string: '((targetUid))',
            uid: 'memoEntry',
            children: [
              {
                string: '[[May 5th, 2026]] 🔵',
                uid: 'newerSession',
                children: [
                  {string: 'reviewMode:: SPACED_INTERVAL', uid: 'newerMode'},
                  {string: 'nextDueDate:: [[May 10th, 2026]]', uid: 'newerDue'},
                  {string: 'repetitions:: 2', uid: 'newerReps'},
                  {string: 'interval:: 5', uid: 'newerInterval'},
                  {string: 'eFactor:: 2.2', uid: 'newerFactor'},
                  {string: 'grade:: 4', uid: 'newerGrade'},
                ],
              },
              {
                string: '[[May 1st, 2026]] 🟢',
                uid: 'olderSession',
                children: [
                  {string: 'reviewMode:: SPACED_INTERVAL', uid: 'olderMode'},
                  {string: 'nextDueDate:: [[May 5th, 2026]]', uid: 'olderDue'},
                  {string: 'repetitions:: 1', uid: 'olderReps'},
                  {string: 'interval:: 4', uid: 'olderInterval'},
                  {string: 'eFactor:: 2.3', uid: 'olderFactor'},
                  {string: 'grade:: 5', uid: 'olderGrade'},
                ],
              },
              {string: '[[memo/archived]]', uid: 'archivedTag'},
            ],
          }],
        }],
      },
    ]

    const summary = await importRoam(memoExport, env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
    })

    expect(summary.roamMemo).toMatchObject({
      entries: 1,
      matchedTargets: 1,
      archivedTargets: 1,
      snapshots: 2,
      targetsWithHistory: 1,
    })
    expect(summary.diagnostics.some(d =>
      d.includes('roam/memo SRS conflict') &&
      d.includes('interval existing=99 memo=5'),
    )).toBe(true)

    const target = await readBlock(targetId)
    const props = JSON.parse(target!.properties_json) as Record<string, unknown>
    const may1 = dailyNoteBlockId(WORKSPACE, '2026-05-01')
    const may5 = dailyNoteBlockId(WORKSPACE, '2026-05-05')
    const may10 = dailyNoteBlockId(WORKSPACE, '2026-05-10')

    expect(props[typesProp.name]).toContain(SRS_SM25_TYPE)
    expect(props[srsIntervalProp.name]).toBe(5)
    expect(props[srsFactorProp.name]).toBe(2.2)
    expect(props[srsNextReviewDateProp.name]).toBe(may10)
    expect(props[srsReviewCountProp.name]).toBe(2)
    expect(props[srsGradeProp.name]).toBe(4)
    expect(props[srsArchivedProp.name]).toBe(true)
    expect(props[srsSnapshotHistoryProp.name]).toEqual([
      {reviewedAt: may1, grade: 5, interval: 4, factor: 2.3, reviewCount: 1},
      {reviewedAt: may5, grade: 4, interval: 5, factor: 2.2, reviewCount: 2},
    ])
  })

  it('dry-run reports counts without writing rows', async () => {
    const before = await env.h.db.get<{count: number}>('SELECT COUNT(*) AS count FROM blocks')

    const summary = await importRoam(minimalExport, env.repo, {
      workspaceId: WORKSPACE,
      currentUserId: USER_ID,
      dryRun: true,
    })

    expect(summary.dryRun).toBe(true)
    expect(summary.blocksWritten).toBe(3)

    // No additional rows should have been written.
    const after = await env.h.db.get<{count: number}>('SELECT COUNT(*) AS count FROM blocks')
    expect(after.count).toBe(before.count)
  })
})

describe('importRoam into an encrypted workspace', () => {
  it('creates an unowned [[alias]] page under the workspace\'s own namespace', async () => {
    // Its seat id would otherwise be a hash of the page name a server can
    // recompute (#719).
    const encrypted = 'ws-roam-e2ee'
    stubLocalStorage()
    try {
      await seedWorkspaceRow(env.h.db, encrypted, USER_ID, 'e2ee')
      setModePin(USER_ID, encrypted, 'e2ee')
      await storeWorkspaceKey(USER_ID, encrypted)
      env.repo.setActiveWorkspaceId(encrypted)
      await getOrCreatePropertiesPage(env.repo, encrypted)

      const alias = 'Get really good at dancing'
      const summary = await importRoam(minimalExport, env.repo, {
        workspaceId: encrypted,
        currentUserId: USER_ID,
      })

      expect(summary.aliasBlocksCreated).toBe(1)
      const parent = await readBlock(roamBlockId(encrypted, 'parentA'))
      const refs = JSON.parse(parent!.references_json) as {id: string, alias: string}[]
      const seatId = refs.find(r => r.alias === alias)!.id
      const publicSlots = Array.from({length: ALIAS_SEAT_PROBE_SLOTS},
        (_, index) => computeAliasSeatId(PLAINTEXT_ALIAS_SEATS, alias, encrypted, index))
      expect(publicSlots).not.toContain(seatId)
      expect((await readBlock(seatId))?.content).toBe(alias)
    } finally {
      await getWorkspaceKeyStore().delete(USER_ID, encrypted)
      vi.unstubAllGlobals()
    }
  })
})

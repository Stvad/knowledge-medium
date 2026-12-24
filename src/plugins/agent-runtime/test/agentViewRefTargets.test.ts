// @vitest-environment node
//
// What the agent views' JSON says about a ref's TARGET: the value a value-like
// target stands for (`refs[].value`, from `refTargetValuePropertiesFacet`), and
// the target properties a caller names (`refs[].properties`).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { ChangeScope, seedProperty, type NewBlockData } from '@/data/api'
import type { BlockProperties } from '@/types.js'
import { definitionSeedsFacet } from '@/data/facets'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import type { Repo } from '@/data/repo'
import { kernelDataExtension } from '@/data/kernelDataExtension'
import { backlinksDataExtension } from '@/plugins/backlinks/dataExtension'
import { dailyNotesDataExtension } from '@/plugins/daily-notes/dataExtension'
import { getOrCreateDailyNote } from '@/plugins/daily-notes/dailyNotes'
import { DAILY_NOTE_TYPE } from '@/plugins/daily-notes/schema'
import { executeCommand } from '../commands'
import { createTestAgentContext } from './createTestAgentContext'
import type { AgentRuntimeContext } from '../protocol'
import type { BlockView } from '../agentViews/block'
import type { OutlineView } from '../agentViews/outline'

const WS = 'ws-1'
const USER = {id: 'user-1', name: 'Alice'}

const publishedProp = seedProperty({
  seedKey: 'test:ref-targets/property/published',
  revision: 1,
  name: 'published',
  preset: 'optional-ref',
  config: {targetTypes: [DAILY_NOTE_TYPE]},
  defaultValue: undefined,
  changeScope: ChangeScope.BlockDefault,
})

const plannedProp = seedProperty({
  seedKey: 'test:ref-targets/property/planned',
  revision: 1,
  name: 'planned',
  preset: 'refList',
  config: {targetTypes: [DAILY_NOTE_TYPE, 'page']},
  defaultValue: [],
  changeScope: ChangeScope.BlockDefault,
})

const statusProp = seedProperty({
  seedKey: 'test:ref-targets/property/status',
  revision: 1,
  name: 'test:status',
  preset: 'string',
  defaultValue: '',
  changeScope: ChangeScope.BlockDefault,
})

const uuid = (prefix: string, n: number): string =>
  `${prefix.padEnd(8, '0')}-0000-4000-8000-${n.toString(16).padStart(12, '0')}`

let sharedDb: TestDb
let repo: Repo
let context: AgentRuntimeContext

beforeAll(async () => { sharedDb = await createTestDb() })
afterAll(async () => { await sharedDb.cleanup() })
beforeEach(async () => {
  await resetTestDb(sharedDb.db)
  repo = createTestRepo({db: sharedDb.db, user: USER}).repo
  context = createTestAgentContext(repo, WS, [
    kernelDataExtension,
    backlinksDataExtension,
    dailyNotesDataExtension,
    definitionSeedsFacet.of(publishedProp, {source: 'test'}),
    definitionSeedsFacet.of(plannedProp, {source: 'test'}),
    definitionSeedsFacet.of(statusProp, {source: 'test'}),
  ])
})

let order = 0
const create = async (args: {id: string, content?: string, parentId?: string | null, properties?: BlockProperties}) => {
  order += 1
  const data: NewBlockData = {
    id: args.id,
    workspaceId: WS,
    parentId: args.parentId ?? null,
    orderKey: `k${order.toString().padStart(6, '0')}`,
    content: args.content ?? args.id,
    references: [],
    ...(args.properties ? {properties: args.properties} : {}),
  }
  await repo.tx(async tx => { await tx.create(data) }, {scope: ChangeScope.BlockDefault})
}

const view = async <T,>(command: Record<string, unknown>): Promise<T> =>
  await executeCommand({commandId: 'v', ...command} as never, context) as T

const lineOf = (out: {properties: BlockView['properties']}, name: string) =>
  out.properties.find(property => property.name === name)!

describe('refs[].value — the value a value-like target stands for', () => {
  it("reads a daily-note ref as the note's day", async () => {
    const day = (await getOrCreateDailyNote(repo, WS, '2026-11-30')).id
    const page = uuid('a1000001', 1)
    await create({id: page, content: 'An essay', properties: {published: day}})

    const out = await view<BlockView>({type: 'view-block', ref: page, format: 'json'})
    expect(lineOf(out, 'published').refs).toEqual([{id: day, value: '2026-11-30'}])
  })

  it('decides per target row: a mixed ref list values only its daily-note targets', async () => {
    const day = (await getOrCreateDailyNote(repo, WS, '2026-12-01')).id
    const other = uuid('a2000001', 1)
    await create({id: other, content: 'Some page', properties: {alias: ['Some page']}})
    const holder = uuid('a2000002', 2)
    await create({id: holder, content: 'holder', properties: {planned: [other, day]}})

    const out = await view<BlockView>({type: 'view-block', ref: holder, format: 'json'})
    expect(lineOf(out, 'planned').refs).toEqual([{id: other}, {id: day, value: '2026-12-01'}])
  })

  it('gives a deleted target no value, and still lists its id', async () => {
    const day = (await getOrCreateDailyNote(repo, WS, '2026-12-02')).id
    const page = uuid('a3000001', 1)
    await create({id: page, content: 'An essay', properties: {published: day}})
    await repo.tx(async tx => { await tx.delete(day) }, {scope: ChangeScope.BlockDefault})

    const out = await view<BlockView>({type: 'view-block', ref: page, format: 'json', targetProperties: ['daily-note:date']})
    expect(lineOf(out, 'published').refs).toEqual([{id: day}])
  })

  it("gives another workspace's daily note no value or properties", async () => {
    const day = (await getOrCreateDailyNote(repo, WS, '2026-11-29')).id
    const page = uuid('a5000001', 1)
    await create({id: page, content: 'An essay', properties: {published: day}})
    // Only sync can deliver a ref across workspaces.
    await sharedDb.db.execute('UPDATE blocks SET workspace_id = ? WHERE id = ?', ['ws-2', day])

    const out = await view<BlockView>({type: 'view-block', ref: page, format: 'json', targetProperties: ['daily-note:date']})
    expect(lineOf(out, 'published').refs).toEqual([{id: day}])
  })

  it('gives a target that only carries the value property, without the type, no value', async () => {
    const impostor = uuid('a4000001', 1)
    await create({id: impostor, content: 'not a day', properties: {'daily-note:date': '2026-11-30T00:00:00.000Z'}})
    const page = uuid('a4000002', 2)
    await create({id: page, content: 'An essay', properties: {published: impostor}})

    const out = await view<BlockView>({type: 'view-block', ref: page, format: 'json'})
    expect(lineOf(out, 'published').refs).toEqual([{id: impostor}])
  })
})

describe('refs[].properties — target properties the caller names', () => {
  it('decodes each named property the target holds, hidden ones included', async () => {
    const day = (await getOrCreateDailyNote(repo, WS, '2026-11-30')).id
    const project = uuid('b1000001', 1)
    await create({id: project, content: 'Project', properties: {'test:status': 'active'}})
    const holder = uuid('b1000002', 2)
    await create({id: holder, content: 'holder', properties: {published: day, planned: [project, day]}})

    const out = await view<BlockView>({
      type: 'view-block', ref: holder, format: 'json', targetProperties: ['test:status', 'daily-note:date'],
    })
    expect(lineOf(out, 'published').refs).toEqual([
      {id: day, value: '2026-11-30', properties: {'daily-note:date': '2026-11-30'}},
    ])
    expect(lineOf(out, 'planned').refs).toEqual([
      {id: project, properties: {'test:status': 'active'}},
      {id: day, value: '2026-11-30', properties: {'daily-note:date': '2026-11-30'}},
    ])
  })

  it('reaches the outline view too', async () => {
    const day = (await getOrCreateDailyNote(repo, WS, '2026-11-30')).id
    const root = uuid('b2000001', 1)
    await create({id: root, content: 'root'})
    const child = uuid('b2000002', 2)
    await create({id: child, parentId: root, content: 'An essay', properties: {published: day}})

    const out = await view<OutlineView>({
      type: 'view-outline', ref: root, format: 'json', properties: 'full', targetProperties: ['daily-note:date'],
    })
    const row = out.rows.find(candidate => candidate.id === child)!
    expect(lineOf(row, 'published').refs).toEqual([
      {id: day, value: '2026-11-30', properties: {'daily-note:date': '2026-11-30'}},
    ])
  })

  it('reads a property whose name holds a quote or a backslash', async () => {
    const odd = 'say "hi" \\ bye'
    const target = uuid('b3000001', 1)
    await create({id: target, content: 'Target', properties: {[odd]: 'yes'}})
    const holder = uuid('b3000002', 2)
    await create({id: holder, content: 'holder', properties: {planned: [target]}})

    const out = await view<BlockView>({type: 'view-block', ref: holder, format: 'json', targetProperties: [odd]})
    expect(lineOf(out, 'planned').refs).toEqual([{id: target, properties: {[odd]: 'yes'}}])
  })

  it('refuses targetProperties that are not a short list of names, or come without JSON', async () => {
    const page = uuid('b4000001', 1)
    await create({id: page, content: 'page'})
    await expect(view({type: 'view-block', ref: page, format: 'json', targetProperties: 'daily-note:date'}))
      .rejects.toThrow(/^targetProperties: /)
    await expect(view({type: 'view-block', ref: page, format: 'json', targetProperties: Array.from({length: 11}, (_, i) => `p${i}`)}))
      .rejects.toThrow(/^targetProperties: /)
    await expect(view({type: 'view-block', ref: page, targetProperties: ['daily-note:date']}))
      .rejects.toThrow('targetProperties needs format json')
  })
})

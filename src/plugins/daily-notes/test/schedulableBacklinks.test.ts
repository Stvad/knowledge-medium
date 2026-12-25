// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChangeScope, seedProperty } from '@/data/api'
import { definitionSeedsFacet } from '@/data/facets'
import { aliasesProp, typesProp } from '@/data/properties'
import type { Repo } from '@/data/repo'
import { getPluginPrefsBlock } from '@/data/stateBlocks'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { resolveFacetRuntimeSync } from '@/facets/facet'
import { backlinksDataExtension } from '@/plugins/backlinks/dataExtension'
import { referencesDataExtension } from '@/plugins/references/dataExtension'
import { SRS_SM25_TYPE, srsNextReviewDateProp } from '@/plugins/srs-rescheduling/schema'
import { srsReschedulingDataExtension } from '@/plugins/srs-rescheduling/dataExtension'
import { srsBlockDateAdapter } from '@/plugins/srs-rescheduling/srsBlockDateAdapter'
import { blockDateAdapterFacet } from '../blockDateAdapter.ts'
import { dailyNotesDataExtension } from '../dataExtension.ts'
import { getOrCreateDailyNote } from '../dailyNotes.ts'
import { DAILY_NOTE_TYPE } from '../schema.ts'
import { eventTypesFacet } from '../datedItems.ts'
import { schedulableBacklinks } from '../datedItemsQuery.ts'
import { referenceDateAdapter } from '../referenceDateAdapter.ts'
import { spreadBlockDates } from '../spreadBlockDates.ts'
import { spreadBlockDatesGroupHeaderEntry } from '../spreadDatesAction.ts'
import { dailyNotesPrefsType, dateLineTagsProp, recordTagsProp } from '../prefs.ts'

const WS = 'ws-1'
const USER = {id: 'user-1'}
const DAY = '2026-12-10'
const EVENT_TYPE = 'test:event'

const onsetProp = seedProperty({
  seedKey: 'test/property/onset', revision: 1, name: 'test:onset', preset: 'string',
  defaultValue: '', changeScope: ChangeScope.BlockDefault,
})

const bookedOnProp = seedProperty({
  seedKey: 'test/property/booked-on', revision: 1, name: 'test:booked-on', preset: 'ref',
  config: {targetTypes: [DAILY_NOTE_TYPE]}, defaultValue: '', changeScope: ChangeScope.BlockDefault,
})

let db: TestDb
let repo: Repo
let day: string
beforeAll(async () => { db = await createTestDb() })
afterAll(async () => { await db.cleanup() })
beforeEach(async () => {
  await resetTestDb(db.db)
  // Properties stored as child rows, so a block's children include field rows.
  await db.db.execute(
    `INSERT INTO workspaces (id, name, owner_user_id, create_time, update_time, encryption_mode, properties_migration)
      VALUES (?, 'test', ?, 1, 1, 'none', 'children')`, [WS, USER.id])
  ;({repo} = createTestRepo({
    db: db.db,
    user: USER,
    // Local noon on Dec 3rd: a week before DAY, in any time zone.
    now: () => new Date(2026, 11, 3, 12).getTime(),
    extensions: [
      referencesDataExtension, backlinksDataExtension, dailyNotesDataExtension, srsReschedulingDataExtension,
      blockDateAdapterFacet.of(srsBlockDateAdapter, {source: 'test'}),
      blockDateAdapterFacet.of(referenceDateAdapter, {source: 'test'}),
      definitionSeedsFacet.of(onsetProp, {source: 'test'}),
      definitionSeedsFacet.of(bookedOnProp, {source: 'test'}),
      eventTypesFacet.of(EVENT_TYPE, {source: 'test'}),
    ],
  }))
  repo.setActiveWorkspaceId(WS)
  day = (await getOrCreateDailyNote(repo, WS, DAY)).id
})

/** Links are left to the references processor, so they come from the text. */
const line = async (id: string, content: string, {parentId = null, types, alias}: {
  parentId?: string | null; types?: string[]; alias?: string
} = {}) => {
  await repo.tx(async tx => {
    await tx.create({id, workspaceId: WS, parentId, orderKey: `k-${id}`, content})
    if (types) await tx.setProperty(id, typesProp, types)
    if (alias) await tx.setProperty(id, aliasesProp, [alias])
  }, {scope: ChangeScope.BlockDefault})
  await repo.awaitProcessors()
}

const card = async (id: string, content: string, dueId: string) => {
  await line(id, content, {types: [SRS_SM25_TYPE]})
  await repo.tx(tx => tx.setProperty(id, srsNextReviewDateProp, dueId), {scope: ChangeScope.BlockDefault})
  await repo.awaitProcessors()
}

const schedulable = async (targetIds = [day]) =>
  [...await schedulableBacklinks({repo, workspaceId: WS, targetIds}, repo.facetRuntime!).load()].sort()

const setPref = async (prop: typeof recordTagsProp, value: string[]) => {
  const block = await getPluginPrefsBlock(repo, WS, USER, dailyNotesPrefsType)
  await repo.tx(tx => tx.setProperty(block.id, prop, value), {scope: ChangeScope.UserPrefs})
}

describe('schedulableBacklinks', () => {
  it('asks again when the target stops or starts being a daily note', async () => {
    const other = (await getOrCreateDailyNote(repo, WS, '2026-12-20')).id
    // Seen from a day the card is only mentioned there; from any other page it is due.
    await card('due-later', `met on [[${DAY}]], he agreed`, other)
    const handle = schedulableBacklinks({repo, workspaceId: WS, targetIds: [day]}, repo.facetRuntime!)
    const off = handle.subscribe(() => {})
    expect(await handle.load()).toEqual([])

    await repo.removeType(day, DAILY_NOTE_TYPE)
    await vi.waitFor(() => expect(handle.peek()).toEqual(['due-later']))
    await repo.addType(day, DAILY_NOTE_TYPE)
    await vi.waitFor(() => expect(handle.peek()).toEqual([]))
    // A deleted day keeps its types, and is not a day either.
    await repo.tx(tx => tx.delete(day), {scope: ChangeScope.BlockDefault})
    await vi.waitFor(() => expect(handle.peek()).toEqual(['due-later']))
    off()
  })

  it('takes cards due that day and date lines, and leaves records and events', async () => {
    await line('task', 'a task')
    await line('date', `[[${DAY}]]`, {parentId: 'task'})
    await line('visit', `visit on [[${DAY}]], exam`)
    await line('event', `[[${DAY}]]`, {types: [EVENT_TYPE]})
    await line('tagged', 'program [[log]]')
    await line('entry', `[[${DAY}]]`, {parentId: 'tagged'})
    await card('due', 'a card', day)

    expect(await schedulable()).toEqual(['date', 'due'])
  })

  it('leaves a card that mentions the day but is due on another', async () => {
    const other = (await getOrCreateDailyNote(repo, WS, '2026-12-20')).id
    await card('due-later', `met on [[${DAY}]]`, other)

    expect(await schedulable()).toEqual([])
  })

  it('leaves a former card, whose review date outlives its type', async () => {
    await card('former', `met on [[${DAY}]], he agreed`, day)
    expect(await schedulable()).toEqual(['former'])
    await repo.removeType('former', SRS_SM25_TYPE)
    await repo.awaitProcessors()

    expect(await schedulable()).toEqual([])
  })

  it('leaves a date line when moving its date would move another one', async () => {
    const other = (await getOrCreateDailyNote(repo, WS, '2027-06-01')).id
    // The review date would move, not the line's.
    await card('reviewed-later', `[[${DAY}]]`, other)
    // The line's own date would move, not the one that links it here.
    await line('trip', '[[2027-06-01]]')
    await repo.tx(tx => tx.setProperty('trip', bookedOnProp, day), {scope: ChangeScope.BlockDefault})
    await repo.awaitProcessors()
    expect(await repo.query['backlinks.forBlock']({workspaceId: WS, id: day}).load())
      .toEqual(expect.arrayContaining(['reviewed-later', 'trip']))

    expect(await schedulable()).toEqual([])
  })

  it('takes a card due on any day when the target is an ordinary page', async () => {
    await line('project', 'Project', {alias: 'Project'})
    await card('due', '[[Project]] card', day)
    await line('visit', `[[Project]] visit on [[${DAY}]]`)

    expect(await schedulable(['project'])).toEqual(['due'])
  })

  it('leaves a date that is the value of a text property', async () => {
    await line('illness', 'an illness')
    await repo.tx(tx => tx.setProperty('illness', onsetProp, 'unknown'), {scope: ChangeScope.BlockDefault})
    const value = await db.db.get<{id: string}>('SELECT id FROM blocks WHERE content = ?', ['unknown'])
    // Typed into the value row; the property editor would escape the brackets.
    await repo.tx(tx => tx.update(value.id, {content: `[[${DAY}]]`}), {scope: ChangeScope.BlockDefault})
    await repo.awaitProcessors()
    expect(await repo.query['backlinks.forBlock']({workspaceId: WS, id: day}).load()).toContain(value.id)

    expect(await schedulable()).toEqual([])
  })

  it('counts ordinary child lines as notes, and neither property rows nor empty lines', async () => {
    await line('log', 'log')
    await line('entry', `[[${DAY}]]`, {parentId: 'log'})
    await line('note', 'measured it', {parentId: 'entry'})
    await line('next', `[[${DAY}]]`, {parentId: 'log', alias: 'next check'})
    await line('empty', '', {parentId: 'next'})
    // An ordinary row holds NULL here, not 0.
    expect(await db.db.getAll('SELECT parent_id, is_field_form FROM blocks WHERE parent_id IN (?, ?) ORDER BY is_field_form, parent_id', ['entry', 'next']))
      .toEqual([
        {parent_id: 'entry', is_field_form: null},
        {parent_id: 'next', is_field_form: null},
        {parent_id: 'next', is_field_form: 1},
      ])

    expect(await schedulable()).toEqual(['next'])
  })

  it('follows edits that change no reference: the text, the parent, a note underneath', async () => {
    await line('parent', 'log')
    await line('entry', `[[${DAY}]]`, {parentId: 'parent'})
    const handle = schedulableBacklinks({repo, workspaceId: WS, targetIds: [day]}, repo.facetRuntime!)
    const unsubscribe = handle.subscribe(() => {})
    const settles = (ids: string[]) => vi.waitFor(() => expect(handle.peek()).toEqual(ids))
    const write = (id: string, content: string) =>
      repo.tx(tx => tx.update(id, {content}), {scope: ChangeScope.BlockDefault})
    try {
      await handle.load()
      await settles(['entry'])
      await line('note', '', {parentId: 'entry'})
      await write('note', 'measured it')
      await settles([])
      await write('parent', 'a task')
      await settles(['entry'])
      await write('entry', `[[${DAY}]] and it went well`)
      await settles([])
    } finally {
      unsubscribe()
    }
  })

  it('notices a parent that syncs in after its child', async () => {
    await db.db.writeTransaction(async tx => {
      await tx.execute(`INSERT INTO blocks (id, workspace_id, parent_id, order_key, content, properties_json, references_json, created_at, updated_at, user_updated_at, created_by, updated_by, deleted)
        SELECT 'orphan', workspace_id, 'late', 'k', ?, '{}', ?, created_at, updated_at, user_updated_at, created_by, updated_by, 0 FROM blocks WHERE id = ?`,
      [`[[${DAY}]]`, JSON.stringify([{id: day, alias: DAY}]), day])
    })
    const handle = schedulableBacklinks({repo, workspaceId: WS, targetIds: [day]}, repo.facetRuntime!)
    const unsubscribe = handle.subscribe(() => {})
    try {
      expect(await handle.load()).toEqual(['orphan'])
      await line('late', 'visits [[log]]')
      await vi.waitFor(() => expect(handle.peek()).toEqual([]))
    } finally {
      unsubscribe()
    }
  })

  it('asks again when an extension that loads later adds an event type', async () => {
    await line('festival', `[[${DAY}]]`, {types: ['test:festival']})
    expect(await schedulable()).toEqual(['festival'])
    const later = resolveFacetRuntimeSync(eventTypesFacet.of('test:festival', {source: 'later'}))

    expect(await schedulableBacklinks({repo, workspaceId: WS, targetIds: [day]}, later).load()).toEqual([])
  })

  it('reads the tags from the preferences, and follows a change to them', async () => {
    await line('journal', 'journal')
    await line('entry', `[[${DAY}]]`, {parentId: 'journal'})
    await line('note', 'measured it', {parentId: 'entry'})
    await line('important', `[[${DAY}]] [[i]]`)
    const handle = schedulableBacklinks({repo, workspaceId: WS, targetIds: [day]}, repo.facetRuntime!)
    const unsubscribe = handle.subscribe(() => {})
    try {
      expect(await handle.load()).toEqual(['entry'])
      await setPref(recordTagsProp, ['journal'])
      await vi.waitFor(() => expect(handle.peek()).toEqual([]))
      await setPref(dateLineTagsProp, ['i'])
      await vi.waitFor(() => expect(handle.peek()).toEqual(['important']))
    } finally {
      unsubscribe()
    }
  })
})

it('spreading a daily-note group moves its date lines and leaves a log entry as written', async () => {
  await line('task', 'a task')
  await line('date', `[[${DAY}]]`, {parentId: 'task'})
  await line('log', 'visits [[log]]')
  await line('entry', `[[${DAY}]]`, {parentId: 'log'})
  await line('visit', `visit on [[${DAY}]], exam`)

  const allowed = await spreadBlockDatesGroupHeaderEntry.actsOn!({repo, workspaceId: WS, targetIds: [day]}, repo.facetRuntime!).load()
  const members = ['date', 'entry', 'visit'].filter(id => allowed.includes(id)).map(id => repo.block(id))
  await spreadBlockDates(repo.facetRuntime!, members, {days: 1, now: new Date(2026, 11, 23, 12)})

  const contentOf = async (id: string) => (await repo.load(id))?.content
  expect(await contentOf('date')).toBe('[[2026-12-24]]')
  expect(await contentOf('entry')).toBe(`[[${DAY}]]`)
  expect(await contentOf('visit')).toBe(`visit on [[${DAY}]], exam`)
})

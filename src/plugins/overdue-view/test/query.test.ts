// @vitest-environment node
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { ChangeScope } from '@/data/api'
import { PAGE_TYPE } from '@/data/blockTypes'
import { aliasesProp, typesProp } from '@/data/properties'
import type { Repo } from '@/data/repo'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { queryableFieldsFacet, refTargetValuePropertiesFacet } from '@/data/facets'
import { backlinksDataExtension } from '@/plugins/backlinks/dataExtension'
import { resolvePropertyFilter } from '@/plugins/backlinks/propertyFilter'
import { BACKLINKS_FOR_BLOCK_QUERY } from '@/plugins/backlinks/query'
import { selfScopedPropertiesFacet } from '@/plugins/backlinks/selfScopedProperties'
import { contributorsDataExtension } from '@/plugins/contributors/dataExtension'
import { attributionCreatorsProp, contributorKindProp, CONTRIBUTOR_TYPE } from '@/plugins/contributors/schema'
import { blockDateAdapterFacet } from '@/plugins/daily-notes/blockDateAdapter'
import { getOrCreateDailyNote } from '@/plugins/daily-notes/dailyNotes'
import { dailyNotesDataExtension } from '@/plugins/daily-notes/dataExtension'
import { INITIAL_GROUPED_BACKLINKS_CONFIG } from '@/plugins/grouped-backlinks/config'
import { groupedBacklinksDataExtension } from '@/plugins/grouped-backlinks/dataExtension'
import { GROUPED_BACKLINKS_FOR_BLOCK_QUERY } from '@/plugins/grouped-backlinks/query'
import { referencesDataExtension } from '@/plugins/references/dataExtension'
import { srsReschedulingDataExtension } from '@/plugins/srs-rescheduling/dataExtension'
import { SRS_SM25_TYPE, srsArchivedProp, srsNextReviewDateProp } from '@/plugins/srs-rescheduling/schema'
import { srsBlockDateAdapter } from '@/plugins/srs-rescheduling/srsBlockDateAdapter'
import { overdueViewDataExtension } from '../dataExtension.ts'
import { OVERDUE_ITEMS_QUERY, type OverdueItemsArgs } from '../query.ts'

const WS = 'ws-1'
const FIRST = '2026-12-10'
const SECOND = '2026-12-11'
const HIGHLIGHT = 'test:highlight'

let db: TestDb
let repo: Repo
let days: string[]
beforeAll(async () => { db = await createTestDb() })
afterAll(async () => { await db.cleanup() })
beforeEach(async () => {
  await resetTestDb(db.db)
  ;({repo} = createTestRepo({
    db: db.db,
    user: {id: 'user-1'},
    // Before both days, so a note naming one was written ahead of it.
    now: () => new Date(2026, 11, 3, 12).getTime(),
    extensions: [
      referencesDataExtension, backlinksDataExtension, groupedBacklinksDataExtension, contributorsDataExtension,
      dailyNotesDataExtension, srsReschedulingDataExtension, overdueViewDataExtension,
      blockDateAdapterFacet.of(srsBlockDateAdapter, {source: 'test'}),
    ],
  }))
  repo.setActiveWorkspaceId(WS)
  days = [(await getOrCreateDailyNote(repo, WS, FIRST)).id, (await getOrCreateDailyNote(repo, WS, SECOND)).id]
  await line('health', 'health', {alias: 'health', types: [PAGE_TYPE]})
  await line('checkup', 'book a checkup [[health]]')
  await line('date-1', `[[${FIRST}]]`, {parentId: 'checkup'})
  await line('refill', 'refill the prescription [[health]]')
  await line('date-2', `[[${SECOND}]]`, {parentId: 'refill'})
  await line('note', `follow up on [[${SECOND}]]`)
  await line('range', `away [[${FIRST}]] to [[${SECOND}]]`)
  await line('card', 'a card', {types: [SRS_SM25_TYPE]})
  await write(tx => tx.setProperty('card', srsNextReviewDateProp, days[0]!))
})

type Tx = Parameters<Parameters<Repo['tx']>[0]>[0]
const write = async (fn: (tx: Tx) => Promise<void>) => {
  await repo.tx(fn, {scope: ChangeScope.BlockDefault})
  await repo.awaitProcessors()
}
const line = (id: string, content: string, {parentId = null, types, alias}: {
  parentId?: string | null; types?: string[]; alias?: string
} = {}) => write(async tx => {
  await tx.create({id, workspaceId: WS, parentId, orderKey: `k-${id}`, content})
  if (types) await tx.setProperty(id, typesProp, types)
  if (alias) await tx.setProperty(id, aliasesProp, [alias])
})

const ALL = ['card', 'date', 'reminder', 'mention'] as const
const overdue = (args: Partial<OverdueItemsArgs> = {}) =>
  repo.query[OVERDUE_ITEMS_QUERY]({workspaceId: WS, dayIds: days, kinds: [...ALL], eventTypes: [], ownBacklogTypes: [], ...args})
const idsOf = ({groups}: {groups: readonly {sourceIds: string[]}[]}) => [...new Set(groups.flatMap(group => group.sourceIds))].sort()

it('lists exactly what the daily notes list, each item once', async () => {
  const perDay = await Promise.all(days.map(id =>
    repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({workspaceId: WS, id}).load()))
  const result = await overdue().load()

  expect(idsOf(result)).toEqual(['card', 'date-1', 'date-2', 'note', 'range'])
  expect(idsOf(result)).toEqual([...new Set(perDay.flatMap(idsOf))].sort())
  expect(result.total).toBe(5)
})

it('groups items of different days by what they share, and never by a day', async () => {
  const {groups} = await overdue({kinds: ['date'], groupingConfig: INITIAL_GROUPED_BACKLINKS_CONFIG}).load()

  expect(groups.map(group => [group.label, [...group.sourceIds].sort()])).toEqual([['health', ['date-1', 'date-2']]])

  // Without the settings that leave date-titled pages out of every grouping.
  const all = await overdue({groupingConfig: {excludedTags: ['Page', 'Daily note']}}).load()
  expect(all.groups.filter(group => days.includes(group.groupId))).toEqual([])
})

it('shows only the kinds asked for, and counts them all', async () => {
  const result = await overdue({kinds: ['reminder']}).load()

  expect(idsOf(result)).toEqual(['note'])
  expect(result.counts).toEqual({card: 1, date: 2, reminder: 1, mention: 1})
})

it('applies the daily-note filter, and leaves out types with a backlog of their own', async () => {
  await line('highlight', `read on [[${FIRST}]]`, {types: [HIGHLIGHT]})
  const result = await overdue({ownBacklogTypes: [HIGHLIGHT], filter: {exclude: [{types: [SRS_SM25_TYPE]}]}}).load()

  expect(idsOf(result)).toEqual(['date-1', 'date-2', 'note', 'range'])
})

it('hides an archived item and not what sits under it, here and in a day\'s backlinks', async () => {
  await line('archived-card', 'an archived card', {types: [SRS_SM25_TYPE]})
  await line('date-under', `[[${FIRST}]]`, {parentId: 'archived-card'})
  await line('card-under', 'a card under it', {parentId: 'archived-card', types: [SRS_SM25_TYPE]})
  await write(async tx => {
    await tx.setProperty('archived-card', srsNextReviewDateProp, days[0]!)
    await tx.setProperty('archived-card', srsArchivedProp, true)
    await tx.setProperty('card-under', srsNextReviewDateProp, days[0]!)
  })
  // The filter as the filter form builds it from what the plugins contribute.
  const runtime = repo.facetRuntime!
  const archived = resolvePropertyFilter(srsArchivedProp, repo.propertySchemas, {
    targets: runtime.read(refTargetValuePropertiesFacet),
    fields: runtime.read(queryableFieldsFacet),
    selfScoped: runtime.read(selfScopedPropertiesFacet),
  }).build('eq', ['true'])!
  const listed = async (filter?: {exclude: (typeof archived)[]}) => {
    const args = {workspaceId: WS, id: days[0]!, filter}
    return {
      overdue: idsOf(await overdue({dayIds: [days[0]!], filter}).load()),
      grouped: idsOf(await repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY](args).load()),
      flat: [...await repo.query[BACKLINKS_FOR_BLOCK_QUERY](args).load()].sort(),
    }
  }
  const everywhere = (ids: string[]) => ({overdue: ids, grouped: ids, flat: ids})

  const rest = ['card', 'card-under', 'date-1', 'date-under', 'range']
  expect(await listed()).toEqual(everywhere(['archived-card', ...rest]))
  expect(await listed({exclude: [archived]})).toEqual(everywhere(rest))
})

it('keeps only what the daily-note filter includes', async () => {
  const result = await overdue({filter: {include: [{types: [SRS_SM25_TYPE]}]}}).load()

  expect(idsOf(result)).toEqual(['card'])
})

it('takes a note an agent created for a mention', async () => {
  await line('agent', 'Agent', {types: [CONTRIBUTOR_TYPE]})
  await line('person', 'Person', {types: [CONTRIBUTOR_TYPE]})
  await line('by-agent', `booked for [[${FIRST}]]`)
  await line('by-person', `go there on [[${FIRST}]]`)
  await write(async tx => {
    await tx.setProperty('person', contributorKindProp, 'human')
    await tx.setProperty('by-agent', attributionCreatorsProp, ['agent'])
    await tx.setProperty('by-person', attributionCreatorsProp, ['person'])
  })

  expect(idsOf(await overdue({kinds: ['reminder']}).load())).toEqual(['by-person', 'note'])
})

it('still lists everything when a creator has a kind that does not decode', async () => {
  await line('agent', 'Agent', {types: [CONTRIBUTOR_TYPE]})
  await line('by-agent', `booked for [[${FIRST}]]`)
  await write(tx => tx.setProperty('by-agent', attributionCreatorsProp, ['agent']))
  // As sync can deliver it: no local write would store this.
  await db.db.writeTransaction(tx => tx.execute(
    `UPDATE blocks SET properties_json = json_set(properties_json, '$."${contributorKindProp.name}"', 5), updated_at = updated_at + 1 WHERE id = 'agent'`))

  expect(idsOf(await overdue().load())).toContain('by-agent')
})

it('covers more days than one statement can name', async () => {
  const dayIds = [...Array.from({length: 1200}, (_, i) => `no-note-${i}`), ...days]

  expect(idsOf(await overdue({dayIds}).load())).toEqual(['card', 'date-1', 'date-2', 'note', 'range'])
})

it('drops an item once it is moved to a later day', async () => {
  const handle = overdue({kinds: ['date']})
  const unsubscribe = handle.subscribe(() => {})
  try {
    expect(idsOf(await handle.load())).toEqual(['date-1', 'date-2'])
    await write(tx => tx.update('date-1', {content: '[[2026-12-30]]'}))
    await vi.waitFor(() => expect(idsOf(handle.peek()!)).toEqual(['date-2']))
  } finally {
    unsubscribe()
  }
})

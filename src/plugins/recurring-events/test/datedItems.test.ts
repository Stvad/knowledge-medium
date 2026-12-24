// @vitest-environment node
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { ChangeScope, propertyValue } from '@/data/api'
import type { Repo } from '@/data/repo'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { createTypedChild } from '@/data/typedRecords'
import { backlinksDataExtension } from '@/plugins/backlinks/dataExtension'
import { contributorsDataExtension } from '@/plugins/contributors/dataExtension'
import { dailyNoteBlockId } from '@/plugins/daily-notes/dailyNotes'
import { dailyNotesDataExtension } from '@/plugins/daily-notes/dataExtension'
import { schedulableBacklinks } from '@/plugins/daily-notes/datedItemsQuery'
import { referencesDataExtension } from '@/plugins/references/dataExtension'
import { todoDataExtension } from '@/plugins/todo/dataExtension'
import { recurringEventsDataExtension } from '../dataExtension.ts'
import { reconcileEvent } from '../reconcile.ts'
import { noticeDaysProp, RECURRING_EVENT_TYPE, ruleProp, writtenDayProp } from '../schema.ts'

const WS = 'ws-1'

let db: TestDb
let repo: Repo
beforeAll(async () => { db = await createTestDb() })
afterAll(async () => { await db.cleanup() })
beforeEach(async () => {
  await resetTestDb(db.db)
  ;({repo} = createTestRepo({
    db: db.db,
    extensions: [
      referencesDataExtension, backlinksDataExtension, contributorsDataExtension, dailyNotesDataExtension,
      todoDataExtension, recurringEventsDataExtension,
    ],
  }))
  repo.setActiveWorkspaceId(WS)
  await vi.waitFor(() =>
    expect(repo.propertySchemaResolverFor(WS).resolve(writtenDayProp.name).status).toBe('resolved'))
})

const onlyChild = async (id: string) => {
  const rows = await repo.query.children({id, propertyChildren: 'none'}).load()
  expect(rows).toHaveLength(1)
  return rows[0]!.id
}

it('lets a bulk reschedule move the reminder, never the event’s own day', async () => {
  const event = await repo.tx(async tx => {
    await tx.create({id: 'page', workspaceId: WS, parentId: null, orderKey: 'a0', content: 'Alex'})
    return createTypedChild(repo, tx, {
      parentId: 'page',
      content: 'birthday',
      types: [RECURRING_EVENT_TYPE],
      properties: [propertyValue(ruleProp, 'yearly on Mar 12'), propertyValue(noticeDaysProp, 14)],
    })
  }, {scope: ChangeScope.BlockDefault})
  await reconcileEvent(repo, event, '2027-01-10')
  await repo.awaitProcessors()
  const occurrence = await onlyChild(event)
  const reminder = await onlyChild(occurrence)

  const targetIds = ['2027-02-26', '2027-03-12'].map(iso => dailyNoteBlockId(WS, iso))
  const backlinks = await Promise.all(targetIds.map(id => repo.query['backlinks.forBlock']({workspaceId: WS, id}).load()))
  expect(backlinks.flat()).toEqual([reminder, occurrence])

  expect(await schedulableBacklinks({repo, workspaceId: WS, targetIds}, repo.facetRuntime!).load()).toEqual([reminder])
})

it('never moves the event itself, even when its text is only a date', async () => {
  const event = await repo.tx(async tx => {
    await tx.create({id: 'page', workspaceId: WS, parentId: null, orderKey: 'a0', content: 'Alex'})
    return createTypedChild(repo, tx, {
      parentId: 'page', content: '[[March 12th, 2027]]', types: [RECURRING_EVENT_TYPE], properties: [],
    })
  }, {scope: ChangeScope.BlockDefault})
  await repo.awaitProcessors()
  const targetIds = [dailyNoteBlockId(WS, '2027-03-12')]
  expect(await repo.query['backlinks.forBlock']({workspaceId: WS, id: targetIds[0]!}).load()).toEqual([event])

  expect(await schedulableBacklinks({repo, workspaceId: WS, targetIds}, repo.facetRuntime!).load()).toEqual([])
})

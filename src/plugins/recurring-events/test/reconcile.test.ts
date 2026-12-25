// @vitest-environment node
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { v5 as uuidv5 } from 'uuid'
import { ChangeScope, propertyValue, type Tx } from '@/data/api'
import { hasBlockType } from '@/data/properties'
import type { Repo } from '@/data/repo'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { seedWorkspaceRow, storeWorkspaceKey, stubLocalStorage } from '@/data/test/e2eeFixtures'
import { createTypedChild, getOrCreateTypedChild } from '@/data/typedRecords'
import { dailyNotesDataExtension } from '@/plugins/daily-notes/dataExtension'
import { referencesDataExtension } from '@/plugins/references/dataExtension'
import { statusProp, TODO_TYPE } from '@/plugins/todo/schema'
import { todoDataExtension } from '@/plugins/todo/dataExtension'
import { setModePin } from '@/sync/keys/modePin'
import { recurringEventsDataExtension } from '../dataExtension.ts'
import { reconcileEvent } from '../reconcile.ts'
import { noticeDaysProp, OCCURRENCE_TYPE, RECURRING_EVENT_TYPE, ruleProp, writtenDayProp } from '../schema.ts'

const WS = 'ws-1'
const PAGE = 'page'
const DAY = '2027-01-10'

let sharedDb: TestDb
let repo: Repo
beforeAll(async () => { sharedDb = await createTestDb() })
afterAll(async () => { await sharedDb.cleanup() })

const setup = async (propertiesAs: 'cells' | 'children') => {
  await resetTestDb(sharedDb.db)
  if (propertiesAs === 'children') {
    await sharedDb.db.execute(
      `INSERT INTO workspaces (id, name, owner_user_id, create_time, update_time, encryption_mode, properties_migration)
       VALUES (?, 'ws', 'user', 1, 1, 'none', 'children')`, [WS])
  }
  repo = createTestRepo({
    db: sharedDb.db,
    extensions: [dailyNotesDataExtension, referencesDataExtension, todoDataExtension, recurringEventsDataExtension],
  }).repo
  repo.setActiveWorkspaceId(WS)
  await vi.waitFor(() =>
    expect(repo.propertySchemaResolverFor(WS).resolve(writtenDayProp.name).status).toBe('resolved'))
  await write(tx => tx.create({id: PAGE, workspaceId: WS, parentId: null, orderKey: 'a0', content: 'Alex'}))
}

const write = <T>(body: (tx: Tx) => Promise<T>) => repo.tx(body, {scope: ChangeScope.BlockDefault})

const makeEvent = (rule: string, noticeDays?: number): Promise<string> =>
  write(tx => createTypedChild(repo, tx, {
    parentId: PAGE,
    content: 'birthday',
    types: [RECURRING_EVENT_TYPE],
    properties: [propertyValue(ruleProp, rule), propertyValue(noticeDaysProp, noticeDays)],
  }))

const setRule = (id: string, rule: string) => write(tx => tx.setProperty(id, ruleProp, rule))
const setNotice = (id: string, days: number | undefined) => write(tx => tx.setProperty(id, noticeDaysProp, days))
const setContent = (id: string, content: string) => write(tx => tx.update(id, {content}))
const remove = (id: string) => write(tx => tx.delete(id))
const moveTo = (id: string, parentId: string) => write(tx => tx.move(id, {parentId, orderKey: 'a9'}))
const addLine = (parentId: string, content: string): Promise<string> =>
  write(tx => createTypedChild(repo, tx, {parentId, content, types: []}))
const checkOff = (id: string) => write(async tx => {
  await repo.addTypeInTx(tx, id, TODO_TYPE)
  await tx.setProperty(id, statusProp, 'done')
})

const childrenOf = (id: string) => repo.query.children({id, propertyChildren: 'none'}).load()

/** The lines under a block, nested ones indented. */
const outline = async (id: string, indent = ''): Promise<string[]> => {
  const lines: string[] = []
  for (const row of await childrenOf(id)) {
    const box = hasBlockType(row, TODO_TYPE) ? '☐ ' : ''
    lines.push(`${indent}${box}${row.content}`, ...await outline(row.id, `${indent}  `))
  }
  return lines
}

const only = async (parentId: string) => {
  const rows = await childrenOf(parentId)
  expect(rows).toHaveLength(1)
  return rows[0]!
}

describe.each(['cells', 'children'] as const)('with properties stored as %s', propertiesAs => {
  beforeEach(() => setup(propertiesAs))

  describe('writing the next occurrence', () => {
    it('writes the day and a reminder that far ahead of it', async () => {
      const event = await makeEvent('yearly on Mar 12', 14)
      await reconcileEvent(repo, event, DAY)

      expect(await outline(event)).toEqual(['[[March 12th, 2027]]', '  ☐ [[February 26th, 2027]]'])
      expect(hasBlockType(await only(event), OCCURRENCE_TYPE)).toBe(true)
    })

    it.each([undefined, 0, -3, 1.5])('writes no reminder for %s days of notice', async days => {
      const event = await makeEvent('yearly on Mar 12', days)
      await reconcileEvent(repo, event, DAY)
      expect(await outline(event)).toEqual(['[[March 12th, 2027]]'])
    })

    it('dates the reminder today when the notice has already begun, and never moves it on', async () => {
      const event = await makeEvent('yearly on Mar 12', 14)
      await reconcileEvent(repo, event, '2027-03-09')
      await reconcileEvent(repo, event, '2027-03-10')
      expect(await outline(event)).toEqual(['[[March 12th, 2027]]', '  ☐ [[March 9th, 2027]]'])
    })

    it('takes a notice longer than any calendar as already begun', async () => {
      const event = await makeEvent('yearly on Mar 12', 1e9)
      await reconcileEvent(repo, event, DAY)
      expect(await outline(event)).toEqual(['[[March 12th, 2027]]', '  ☐ [[January 10th, 2027]]'])
    })

    it('writes no row when nothing changed', async () => {
      const event = await makeEvent('yearly on Mar 12', 14)
      await reconcileEvent(repo, event, DAY)
      // Rows this pass wrote, leaving out the links indexed after it.
      const rows = async () => (await repo.db.get<{n: number}>(
        `SELECT COUNT(*) AS n FROM row_events
         WHERE tx_id IN (SELECT tx_id FROM command_events WHERE description = 'write next occurrence')`)).n
      const before = await rows()
      expect(before).toBeGreaterThan(0)
      await reconcileEvent(repo, event, DAY)
      expect(await rows()).toEqual(before)
    })

    it('writes no reminder on the day itself', async () => {
      const event = await makeEvent('yearly on Mar 12', 14)
      await reconcileEvent(repo, event, '2027-03-12')
      expect(await outline(event)).toEqual(['[[March 12th, 2027]]'])
    })

    it('writes once, then the next one after the day has passed', async () => {
      const event = await makeEvent('yearly on Mar 12')
      await reconcileEvent(repo, event, DAY)
      await reconcileEvent(repo, event, '2027-03-12')
      expect(await outline(event)).toEqual(['[[March 12th, 2027]]'])

      await reconcileEvent(repo, event, '2027-03-13')
      expect(await outline(event)).toEqual(['[[March 12th, 2027]]', '[[March 12th, 2028]]'])
    })

    it.each(['', 'sometime in spring'])('leaves an event with the rule %j alone', async rule => {
      const event = await makeEvent(rule, 14)
      await reconcileEvent(repo, event, DAY)
      expect(await outline(event)).toEqual([])
    })

    it('leaves a deleted event and an untagged block alone', async () => {
      const event = await makeEvent('yearly on Mar 12')
      await remove(event)
      await reconcileEvent(repo, event, DAY)
      expect(await outline(event)).toEqual([])

      const plain = await addLine(PAGE, 'plain')
      await setRule(plain, 'yearly on Mar 12')
      await reconcileEvent(repo, plain, DAY)
      expect(await outline(plain)).toEqual([])
    })

    it('stays off the undo stack', async () => {
      const event = await makeEvent('yearly on Mar 12', 14)
      await setContent(event, 'birthday!')
      await reconcileEvent(repo, event, DAY)
      await repo.undo()
      expect((await repo.load(event))?.content).toBe('birthday')
      expect(await outline(event)).toHaveLength(2)
    })

    // Every row already written sits at these ids. Changing the formula writes a
    // second line beside each one.
    it('derives the ids from the event and day, and from the occurrence', async () => {
      const event = await makeEvent('yearly on Mar 12', 14)
      await reconcileEvent(repo, event, DAY)
      const NS = 'c0f6b5f7-5b7e-4a55-9d0b-0f7f6f0c2a71'
      const line = await only(event)
      expect(line.id).toBe(uuidv5(`${WS}|${event}|2027-03-12`, NS))
      expect((await only(line.id)).id).toBe(uuidv5(`${line.id}|reminder`, NS))
    })
  })

  describe('what the person did stays done', () => {
    it('does not write a deleted occurrence or reminder again', async () => {
      const skipped = await makeEvent('yearly on Mar 12', 14)
      await reconcileEvent(repo, skipped, DAY)
      await remove((await only(skipped)).id)
      await reconcileEvent(repo, skipped, DAY)
      expect(await outline(skipped)).toEqual([])

      const quiet = await makeEvent('yearly on Mar 12', 14)
      await reconcileEvent(repo, quiet, DAY)
      await remove((await only((await only(quiet)).id)).id)
      await reconcileEvent(repo, quiet, DAY)
      expect(await outline(quiet)).toEqual(['[[March 12th, 2027]]'])
    })

    it('does not write a day back after its re-dated line was deleted', async () => {
      const event = await makeEvent('yearly on Mar 12')
      await reconcileEvent(repo, event, DAY)
      await setRule(event, 'yearly on Mar 14')
      await reconcileEvent(repo, event, DAY)
      await remove((await only(event)).id)
      await reconcileEvent(repo, event, DAY)
      expect(await outline(event)).toEqual([])
    })

    it('keeps a moved occurrence, and follows the rule again next time', async () => {
      const event = await makeEvent('yearly on Mar 12')
      await reconcileEvent(repo, event, DAY)
      await setContent((await only(event)).id, '[[March 20th, 2027]]')
      await reconcileEvent(repo, event, DAY)
      expect(await outline(event)).toEqual(['[[March 20th, 2027]]'])
      await reconcileEvent(repo, event, '2027-03-13')
      expect(await outline(event)).toEqual(['[[March 20th, 2027]]', '[[March 12th, 2028]]'])
    })

    it.each(['[[March 12th, 2027]]', ' [[2027-03-12]] '])('writes nothing beside a hand-written %j', async content => {
      const event = await makeEvent('yearly on Mar 12', 14)
      const own = await addLine(event, content)
      await reconcileEvent(repo, event, DAY)
      const line = await only(event)
      expect(line.id).toBe(own)
      expect(line.content).toBe(content)
      expect(hasBlockType(line, OCCURRENCE_TYPE)).toBe(false)
      expect(await outline(own)).toEqual([])
    })

    it('still writes the day when a note only mentions it', async () => {
      const event = await makeEvent('yearly on Mar 12')
      await addLine(event, 'book a table for [[March 12th, 2027]]')
      await reconcileEvent(repo, event, DAY)
      expect(await outline(event)).toEqual(['book a table for [[March 12th, 2027]]', '[[March 12th, 2027]]'])
    })

    it('leaves a line dragged elsewhere as it is', async () => {
      const event = await makeEvent('yearly on Mar 12')
      await reconcileEvent(repo, event, DAY)
      const line = await only(event)
      await moveTo(line.id, PAGE)
      await write(tx => repo.removeTypeInTx(tx, line.id, OCCURRENCE_TYPE))
      await reconcileEvent(repo, event, DAY)
      expect(await outline(event)).toEqual([])
      expect(hasBlockType((await repo.load(line.id))!, OCCURRENCE_TYPE)).toBe(false)
    })
  })

  describe('a changed rule or notice', () => {
    it('re-dates the upcoming line and its reminder, notes included', async () => {
      const event = await makeEvent('yearly on Mar 12', 14)
      await reconcileEvent(repo, event, DAY)
      const line = await only(event)
      await addLine(line.id, 'book a table')

      await setRule(event, 'yearly on Apr 2')
      await reconcileEvent(repo, event, DAY)
      expect((await only(event)).id).toBe(line.id)
      expect(await outline(event)).toEqual([
        '[[April 2nd, 2027]]', '  ☐ [[March 19th, 2027]]', '  book a table',
      ])

      await setRule(event, 'yearly on Mar 12')
      await reconcileEvent(repo, event, DAY)
      expect(await outline(event)).toEqual([
        '[[March 12th, 2027]]', '  ☐ [[February 26th, 2027]]', '  book a table',
      ])
    })

    it('leaves past lines, and a line moved by hand, where they are', async () => {
      const event = await makeEvent('yearly on Mar 12')
      await reconcileEvent(repo, event, DAY)
      await reconcileEvent(repo, event, '2027-03-13')
      const [, upcoming] = await childrenOf(event)
      await setContent(upcoming!.id, '[[March 18th, 2028]]')
      await setRule(event, 'yearly on Apr 2')
      await reconcileEvent(repo, event, '2027-04-03')
      expect(await outline(event)).toEqual(['[[March 12th, 2027]]', '[[March 18th, 2028]]', '[[April 2nd, 2028]]'])
    })

    it('moves the reminder with the notice', async () => {
      const event = await makeEvent('yearly on Mar 12', 14)
      await reconcileEvent(repo, event, DAY)
      await setNotice(event, 7)
      await reconcileEvent(repo, event, DAY)
      expect(await outline(event)).toEqual(['[[March 12th, 2027]]', '  ☐ [[March 5th, 2027]]'])

      // A longer notice that began already: the reminder is due now.
      await setNotice(event, 30)
      await reconcileEvent(repo, event, '2027-03-01')
      expect(await outline(event)).toEqual(['[[March 12th, 2027]]', '  ☐ [[March 1st, 2027]]'])
    })

    it('finds the reminder below a note', async () => {
      const event = await makeEvent('yearly on Mar 12', 14)
      await reconcileEvent(repo, event, DAY)
      const line = await only(event)
      await write(tx => createTypedChild(repo, tx, {
        parentId: line.id, content: 'book a table', types: [], position: {kind: 'first'},
      }))
      await setNotice(event, 7)
      await reconcileEvent(repo, event, DAY)
      expect(await outline(event)).toEqual(['[[March 12th, 2027]]', '  book a table', '  ☐ [[March 5th, 2027]]'])
    })

    it('adds a reminder when the notice is set later, and keeps it when cleared', async () => {
      const event = await makeEvent('yearly on Mar 12')
      await reconcileEvent(repo, event, DAY)
      await setNotice(event, 14)
      await reconcileEvent(repo, event, DAY)
      await setNotice(event, undefined)
      await reconcileEvent(repo, event, DAY)
      expect(await outline(event)).toEqual(['[[March 12th, 2027]]', '  ☐ [[February 26th, 2027]]'])
    })

    it('leaves a reminder that was moved by hand or checked off', async () => {
      const moved = await makeEvent('yearly on Mar 12', 14)
      await reconcileEvent(repo, moved, DAY)
      await setContent((await only((await only(moved)).id)).id, '[[March 1st, 2027]]')
      await setNotice(moved, 7)
      await reconcileEvent(repo, moved, DAY)
      expect(await outline(moved)).toEqual(['[[March 12th, 2027]]', '  ☐ [[March 1st, 2027]]'])

      const done = await makeEvent('yearly on Mar 12', 14)
      await reconcileEvent(repo, done, DAY)
      const reminder = (await only((await only(done)).id)).id
      await checkOff(reminder)
      await setNotice(done, 7)
      await reconcileEvent(repo, done, DAY)
      expect(await outline(done)).toEqual(['[[March 12th, 2027]]', '  ☐ [[February 26th, 2027]]'])
    })

    it("leaves today's line, which may hold today's notes", async () => {
      const event = await makeEvent('weekly on Wed')
      await reconcileEvent(repo, event, '2027-01-13')
      await addLine((await only(event)).id, 'what we agreed')
      await setRule(event, 'weekly on Thu')
      await reconcileEvent(repo, event, '2027-01-13')
      expect(await outline(event)).toEqual(['[[January 13th, 2027]]', '  what we agreed', '[[January 14th, 2027]]'])
    })

    it('leaves an occurrence that was checked off', async () => {
      const event = await makeEvent('yearly on Mar 12')
      await reconcileEvent(repo, event, DAY)
      await checkOff((await only(event)).id)
      await setRule(event, 'yearly on Mar 20')
      await reconcileEvent(repo, event, DAY)
      expect(await outline(event)).toEqual(['☐ [[March 12th, 2027]]', '[[March 20th, 2027]]'])
    })

    it('does not take a reminder dragged up beside it for the occurrence', async () => {
      const event = await makeEvent('yearly on Mar 12', 14)
      await reconcileEvent(repo, event, DAY)
      const line = await only(event)
      await moveTo((await only(line.id)).id, event)
      await setContent(line.id, '[[March 20th, 2027]]')

      await setRule(event, 'yearly on Apr 2')
      await reconcileEvent(repo, event, DAY)
      expect((await outline(event)).toSorted()).toEqual([
        '  ☐ [[March 19th, 2027]]', '[[April 2nd, 2027]]', '[[March 20th, 2027]]', '☐ [[February 26th, 2027]]',
      ])

      // Nor write a reminder beneath it, when the event now falls on its day.
      const before = await outline(event)
      await setRule(event, 'yearly on Feb 26')
      await reconcileEvent(repo, event, DAY)
      expect(await outline(event)).toEqual(before)
    })

    it('writes a day whose first line was re-dated away from it', async () => {
      const event = await makeEvent('weekly on Wed', 1)
      await reconcileEvent(repo, event, DAY)
      await setRule(event, 'weekly on Mon')
      await reconcileEvent(repo, event, DAY)
      await setRule(event, 'weekly on Wed')
      await reconcileEvent(repo, event, '2027-01-12')
      await reconcileEvent(repo, event, '2027-01-12')
      expect(await outline(event)).toEqual([
        '[[January 11th, 2027]]', '  ☐ [[January 10th, 2027]]',
        '[[January 13th, 2027]]', '  ☐ [[January 12th, 2027]]',
      ])
    })

    it('writes no second reminder after a re-dated one is dragged away', async () => {
      const event = await makeEvent('yearly on Mar 12', 14)
      await reconcileEvent(repo, event, DAY)
      await setRule(event, 'yearly on Mar 14')
      await reconcileEvent(repo, event, DAY)
      const reminder = await only((await only(event)).id)
      await moveTo(reminder.id, PAGE)
      await write(tx => repo.removeTypeInTx(tx, reminder.id, TODO_TYPE))
      await reconcileEvent(repo, event, DAY)
      expect(await outline(event)).toEqual(['[[March 14th, 2027]]'])
      expect(hasBlockType((await repo.load(reminder.id))!, TODO_TYPE)).toBe(false)
    })

    it('keeps a later line the new rule still falls on', async () => {
      const event = await makeEvent('yearly on Mar 12')
      await reconcileEvent(repo, event, DAY)
      await setRule(event, 'monthly on 12')
      await reconcileEvent(repo, event, DAY)
      expect(await outline(event)).toEqual(['[[March 12th, 2027]]', '[[January 12th, 2027]]'])
    })
  })
})

describe('in an encrypted workspace', () => {
  const PUBLIC_NS = 'c0f6b5f7-5b7e-4a55-9d0b-0f7f6f0c2a71'
  beforeEach(async () => {
    await setup('cells')
    stubLocalStorage()
    await seedWorkspaceRow(sharedDb.db, WS, repo.user.id, 'e2ee')
    await storeWorkspaceKey(repo.user.id, WS)
    setModePin(repo.user.id, WS, 'e2ee')
  })
  afterEach(() => { vi.unstubAllGlobals() })

  it('writes ids the server cannot recompute from a date', async () => {
    const event = await makeEvent('yearly on Mar 12', 14)
    await reconcileEvent(repo, event, DAY)
    await reconcileEvent(repo, event, DAY)
    expect(await outline(event)).toEqual(['[[March 12th, 2027]]', '  ☐ [[February 26th, 2027]]'])
    const line = await only(event)
    expect(line.id).not.toBe(uuidv5(`${WS}|${event}|2027-03-12`, PUBLIC_NS))
    expect((await only(line.id)).id).not.toBe(uuidv5(`${line.id}|reminder`, PUBLIC_NS))
  })

  /** A line written before ids were keyed, or before the workspace was encrypted. */
  const addPublicIdLine = (parentId: string, type: string, day: string, key: string) =>
    write(tx => getOrCreateTypedChild(repo, tx, {
      parentId,
      content: `[[${day}]]`,
      types: [type],
      properties: [propertyValue(writtenDayProp, new Date(day))],
      identity: {namespace: PUBLIC_NS, key},
      adoptable: () => false,
    }))

  it.each([
    ['deleted', (id: string) => remove(id)],
    ['dragged away', (id: string) => moveTo(id, PAGE)],
  ])('does not write a %s reminder again when it has a public id', async (_, dismiss) => {
    const event = await makeEvent('yearly on Mar 12')
    await reconcileEvent(repo, event, DAY)
    const occurrence = (await only(event)).id
    const {id} = await addPublicIdLine(occurrence, TODO_TYPE, '2027-02-26', `${occurrence}|reminder`)
    await dismiss(id)
    await setNotice(event, 14)
    await reconcileEvent(repo, event, DAY)
    expect(await outline(event)).toEqual(['[[March 12th, 2027]]'])
  })

  it('leaves an older reminder dragged under the next occurrence, and keeps up the one that is there', async () => {
    const event = await makeEvent('weekly on Tue', 3)
    await reconcileEvent(repo, event, DAY)
    const first = await only(event)
    const older = await only(first.id)
    await reconcileEvent(repo, event, '2027-01-13')
    const next = (await childrenOf(event)).find(row => row.id !== first.id)!
    await write(tx => tx.move(older.id, {parentId: next.id, orderKey: 'Zz'}))
    await setNotice(event, 2)
    await reconcileEvent(repo, event, '2027-01-14')

    expect((await childrenOf(next.id)).map(row => row.content)).toEqual([older.content, '[[January 17th, 2027]]'])
  })

  it('does not write a dragged-away occurrence again when it has a public id', async () => {
    const event = await makeEvent('yearly on Mar 12')
    const {id} = await addPublicIdLine(event, OCCURRENCE_TYPE, '2027-03-12', `${WS}|${event}|2027-03-12`)
    await moveTo(id, PAGE)
    await reconcileEvent(repo, event, DAY)
    expect(await outline(event)).toEqual([])
  })
})

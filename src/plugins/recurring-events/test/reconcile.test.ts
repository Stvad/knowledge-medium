// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { v5 as uuidv5 } from 'uuid'
import { ChangeScope, propertyValue } from '@/data/api'
import { hasBlockType } from '@/data/properties'
import type { Repo } from '@/data/repo'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { createTypedChild } from '@/data/typedRecords'
import { dailyNotesDataExtension } from '@/plugins/daily-notes/dataExtension'
import { referencesDataExtension } from '@/plugins/references/dataExtension'
import { statusProp, TODO_TYPE } from '@/plugins/todo/schema'
import { todoDataExtension } from '@/plugins/todo/dataExtension'
import { recurringEventsDataExtension } from '../dataExtension.ts'
import { reconcileEvent } from '../reconcile.ts'
import { noticeDaysProp, OCCURRENCE_TYPE, RECURRING_EVENT_TYPE, ruleProp } from '../schema.ts'

const WS = 'ws-1'
const PAGE = 'page'
const DAY = '2027-01-10'

let sharedDb: TestDb
let repo: Repo
beforeAll(async () => { sharedDb = await createTestDb() })
afterAll(async () => { await sharedDb.cleanup() })
beforeEach(async () => {
  await resetTestDb(sharedDb.db)
  repo = createTestRepo({
    db: sharedDb.db,
    extensions: [dailyNotesDataExtension, referencesDataExtension, todoDataExtension, recurringEventsDataExtension],
  }).repo
  await write(tx => tx.create({id: PAGE, workspaceId: WS, parentId: null, orderKey: 'a0', content: 'Alex'}))
})

type TxBody = Parameters<Repo['tx']>[0]
const write = (body: TxBody) => repo.tx(body, {scope: ChangeScope.BlockDefault})

const makeEvent = async (rule: string, noticeDays?: number): Promise<string> => {
  let id = ''
  await write(async tx => {
    id = await createTypedChild(repo, tx, {
      parentId: PAGE,
      content: 'birthday',
      types: [RECURRING_EVENT_TYPE],
      properties: [propertyValue(ruleProp, rule), propertyValue(noticeDaysProp, noticeDays)],
    })
  })
  return id
}

const setRule = (id: string, rule: string) => write(tx => tx.setProperty(id, ruleProp, rule))
const setNotice = (id: string, days: number | undefined) => write(tx => tx.setProperty(id, noticeDaysProp, days))
const setContent = (id: string, content: string) => write(tx => tx.update(id, {content}))
const remove = (id: string) => write(tx => tx.delete(id))
const addLine = async (parentId: string, content: string, types: string[] = []): Promise<string> => {
  let id = ''
  await write(async tx => { id = await createTypedChild(repo, tx, {parentId, content, types}) })
  return id
}

const childrenOf = async (id: string) => {
  let rows: Awaited<ReturnType<Parameters<TxBody>[0]['childrenOf']>> = []
  await write(async tx => { rows = await tx.childrenOf(id, undefined, {propertyChildren: 'none'}) })
  return rows
}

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
    repo.setActiveWorkspaceId(WS)
    const event = await makeEvent('yearly on Mar 12', 14)
    await setContent(event, 'birthday!')
    await reconcileEvent(repo, event, DAY)
    await repo.undo()
    expect((await repo.load(event))?.content).toBe('birthday')
    expect(await outline(event)).toHaveLength(2)
  })

  // Every row already written sits at these ids. Changing the formula writes a
  // second line beside each one.
  it('derives both ids from the event and the day', async () => {
    const event = await makeEvent('yearly on Mar 12', 14)
    await reconcileEvent(repo, event, DAY)
    const NS = 'c0f6b5f7-5b7e-4a55-9d0b-0f7f6f0c2a71'
    const line = await only(event)
    expect(line.id).toBe(uuidv5(`${WS}|${event}|2027-03-12|occurrence`, NS))
    expect((await only(line.id)).id).toBe(uuidv5(`${WS}|${event}|2027-03-12|reminder`, NS))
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
    await write(async tx => {
      await tx.move(line.id, {parentId: PAGE, orderKey: 'z0'})
      await repo.removeTypeInTx(tx, line.id, OCCURRENCE_TYPE)
    })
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
    await write(tx => tx.setProperty(reminder, statusProp, 'done'))
    await setNotice(done, 7)
    await reconcileEvent(repo, done, DAY)
    expect(await outline(done)).toEqual(['[[March 12th, 2027]]', '  ☐ [[February 26th, 2027]]'])
  })
})

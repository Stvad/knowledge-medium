/** Writes an event's next occurrence, and the reminder to prepare for it.
 *
 *  The pass reads what is there and writes what is missing, so it can run any
 *  number of times and on any device. It re-dates only lines it wrote and
 *  nobody has moved, and never deletes. The behaviour, case by case, is in
 *  docs/recurring-events.md. */
import { ChangeScope, propertyValue, type BlockData, type Tx } from '@/data/api'
import { hasBlockType } from '@/data/properties'
import type { Repo } from '@/data/repo'
import { safeDecodeRowProperty } from '@/data/rowProperty'
import { getOrCreateTypedChild } from '@/data/typedRecords'
import { addDaysIso, dailyNoteDateValue, dailyNoteTitle } from '@/plugins/daily-notes/dailyNotes.js'
import { replaceSingleDateReferenceContent, singleDateReferenceMatch } from '@/plugins/daily-notes/referenceDateAdapter.js'
import { statusProp, TODO_TYPE } from '@/plugins/todo/schema.js'
import { nextOccurrence, parseRule, type RecurrenceRule } from './rule.ts'
import { noticeDaysProp, OCCURRENCE_TYPE, RECURRING_EVENT_TYPE, ruleProp, writtenDayProp } from './schema.ts'

const LINE_NS = 'c0f6b5f7-5b7e-4a55-9d0b-0f7f6f0c2a71'

const writtenDay = (line: BlockData): string | undefined =>
  safeDecodeRowProperty(line, writtenDayProp)?.toISOString().slice(0, 10)

/** The day the app wrote, while the text still names it. */
const unmovedDay = (line: BlockData): string | undefined => {
  const day = writtenDay(line)
  return day !== undefined && singleDateReferenceMatch(line.content)?.iso === day ? day : undefined
}

const holdsOnly = (line: BlockData, day: string): boolean => {
  const match = singleDateReferenceMatch(line.content)
  return match?.iso === day &&
    line.content.trim() === line.content.slice(match.ref.startIndex, match.ref.endIndex)
}

const liveLines = (tx: Tx, parentId: string): Promise<BlockData[]> =>
  tx.childrenOf(parentId, undefined, {propertyChildren: 'none'})

const redate = async (tx: Tx, line: BlockData, day: string): Promise<void> => {
  await tx.update(line.id, {content: replaceSingleDateReferenceContent(line.content, day) ?? line.content})
  await tx.setProperty(line.id, writtenDayProp, dailyNoteDateValue(day))
}

/** Null when the line's id is taken: it was deleted, or dragged elsewhere. */
const writeLine = async (
  repo: Repo, tx: Tx,
  line: {event: BlockData; occurrence: string; kind: 'occurrence' | 'reminder'; type: string; parentId: string; day: string},
): Promise<string | null> => {
  const {event, occurrence, kind, type, parentId, day} = line
  const outcome = await getOrCreateTypedChild(repo, tx, {
    identity: {namespace: LINE_NS, key: `${event.workspaceId}|${event.id}|${occurrence}|${kind}`},
    parentId,
    content: `[[${dailyNoteTitle(day)}]]`,
    types: [type],
    properties: [propertyValue(writtenDayProp, dailyNoteDateValue(day))],
    adoptable: () => false,
  })
  return outcome.status === 'created' ? outcome.id : null
}

/** The id of the app's line for `day`, or null when it has none to maintain. */
const ensureOccurrence = async (
  repo: Repo, tx: Tx, event: BlockData, rule: RecurrenceRule, day: string, today: string,
): Promise<string | null> => {
  const lines = await liveLines(tx, event.id)
  const mine = lines.find(line => writtenDay(line) === day)
  if (mine) return mine.id
  if (lines.some(line => holdsOnly(line, day))) return null
  if ((await tx.deletedChildrenOf(event.id)).some(line => writtenDay(line) === day)) return null

  const offRule = lines.find(line => {
    const written = unmovedDay(line)
    return written !== undefined && written >= today && nextOccurrence(rule, written) !== written
  })
  if (offRule) {
    await redate(tx, offRule, day)
    return offRule.id
  }
  return writeLine(repo, tx, {
    event, occurrence: day, kind: 'occurrence', type: OCCURRENCE_TYPE, parentId: event.id, day,
  })
}

const ensureReminder = async (
  repo: Repo, tx: Tx, event: BlockData, occurrenceId: string, day: string, today: string,
): Promise<void> => {
  const notice = safeDecodeRowProperty(event, noticeDaysProp)
  if (notice === undefined || !Number.isInteger(notice) || notice <= 0) return
  const planned = addDaysIso(day, -notice)

  const reminder = (await liveLines(tx, occurrenceId)).find(line => writtenDay(line) !== undefined)
  if (!reminder) {
    if (day <= today || (await tx.deletedChildrenOf(occurrenceId)).some(line => writtenDay(line) !== undefined)) return
    await writeLine(repo, tx, {
      event, occurrence: day, kind: 'reminder', type: TODO_TYPE, parentId: occurrenceId,
      day: planned > today ? planned : today,
    })
    return
  }
  const written = unmovedDay(reminder)
  if (written === undefined || safeDecodeRowProperty(reminder, statusProp) === 'done') return
  // One already due keeps its day, or it would move on every morning.
  const wanted = planned > today ? planned : written > today ? today : written
  if (wanted !== written) await redate(tx, reminder, wanted)
}

export const reconcileEvent = (repo: Repo, eventId: string, today: string): Promise<void> =>
  repo.tx(async tx => {
    const event = await tx.get(eventId)
    if (!event || event.deleted || !hasBlockType(event, RECURRING_EVENT_TYPE)) return
    const rule = parseRule(safeDecodeRowProperty(event, ruleProp) ?? '')
    const day = rule && nextOccurrence(rule, today)
    if (!day) return
    const occurrenceId = await ensureOccurrence(repo, tx, event, rule, day, today)
    if (occurrenceId) await ensureReminder(repo, tx, event, occurrenceId, day, today)
  }, {scope: ChangeScope.BlockDefault, description: 'write next occurrence', skipUndo: true})

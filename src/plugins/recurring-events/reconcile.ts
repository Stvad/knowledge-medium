/** Writes an event's next occurrence, and the reminder to prepare for it.
 *
 *  The pass reads what is there and writes what is missing, so it can run any
 *  number of times and on any device. It re-dates only lines it wrote and
 *  nobody has moved or checked off, and never deletes. The behaviour, case by case, is in
 *  docs/recurring-events.md. */
import { ChangeScope, propertyValue, type BlockData, type Tx } from '@/data/api'
import { hasBlockType } from '@/data/properties'
import { parseExactReferenceBlockContent, referenceBlockContentForLabel } from '@/data/referenceBlock'
import type { Repo } from '@/data/repo'
import { derivedBlockId } from '@/data/derivedIds'
import { safeDecodeRowProperty } from '@/data/rowProperty'
import { createTypedChild, getOrCreateTypedChild } from '@/data/typedRecords'
import {
  derivedIdNamespaceInTx,
  resolveDerivedIdNamespace,
  type DerivedIdNamespaceKind,
} from '@/data/workspaceIdNamespace'
import { addDaysIso, dailyNoteDateValue, dailyNoteTitle } from '@/plugins/daily-notes/dailyNotes.js'
import { replaceSingleDateReferenceContent, singleDateReferenceMatch } from '@/plugins/daily-notes/referenceDateAdapter.js'
import { statusProp, TODO_TYPE } from '@/plugins/todo/schema.js'
import { nextOccurrence, parseRule, type RecurrenceRule } from './rule.ts'
import { noticeDaysProp, OCCURRENCE_TYPE, RECURRING_EVENT_TYPE, ruleProp, writtenDayProp } from './schema.ts'

/** Line ids are derived from the event's day, which an encrypted workspace must
 *  not reveal: ids sync in the clear. */
const LINE_NAMESPACE: DerivedIdNamespaceKind = {
  label: 'km/recurring-event-line-ns/v1',
  plaintextNamespace: 'c0f6b5f7-5b7e-4a55-9d0b-0f7f6f0c2a71',
}

/** The line `key` got in an encrypted workspace before ids were keyed, or before
 *  the workspace was encrypted. Read only: a line there was written once already,
 *  wherever it is now. */
const lineWithPublicId = (tx: Tx, key: string): Promise<BlockData | null> =>
  tx.get(derivedBlockId({namespace: LINE_NAMESPACE.plaintextNamespace, key}))

const lineNamespace = (repo: Repo, tx: Tx, event: BlockData): Promise<string> =>
  derivedIdNamespaceInTx(tx, repo.user.id, event.workspaceId, LINE_NAMESPACE)

/** Keeps a mistyped notice inside the days a daily note can have. */
const MAX_NOTICE_DAYS = 3650

const writtenDay = (line: BlockData): string | undefined =>
  safeDecodeRowProperty(line, writtenDayProp)?.toISOString().slice(0, 10)

const isOccurrenceFor = (line: BlockData, day: string): boolean =>
  hasBlockType(line, OCCURRENCE_TYPE) && writtenDay(line) === day

/** The day the app wrote, on a line it may still re-date: nobody has moved the
 *  line or checked it off. */
const redatableDay = (line: BlockData): string | undefined => {
  const day = writtenDay(line)
  return day !== undefined && singleDateReferenceMatch(line.content)?.iso === day &&
    safeDecodeRowProperty(line, statusProp) !== 'done' ? day : undefined
}

const holdsOnly = (line: BlockData, day: string): boolean =>
  singleDateReferenceMatch(line.content)?.iso === day &&
  parseExactReferenceBlockContent(line.content)?.kind === 'alias'

const liveLines = (tx: Tx, parentId: string): Promise<BlockData[]> =>
  tx.childrenOf(parentId, undefined, {propertyChildren: 'none'})

const redate = async (tx: Tx, line: BlockData, day: string): Promise<void> => {
  await tx.update(line.id, {content: replaceSingleDateReferenceContent(line.content, day) ?? line.content})
  await tx.setProperty(line.id, writtenDayProp, dailyNoteDateValue(day))
}

const lineSpec = (parentId: string, type: string, day: string) => ({
  parentId,
  content: referenceBlockContentForLabel(dailyNoteTitle(day)),
  types: [type],
  properties: [propertyValue(writtenDayProp, dailyNoteDateValue(day))],
})

/** Null when the line exists somewhere already: deleted, or dragged elsewhere. */
const writeOccurrence = async (repo: Repo, tx: Tx, event: BlockData, day: string): Promise<string | null> => {
  const spec = lineSpec(event.id, OCCURRENCE_TYPE, day)
  const key = `${event.workspaceId}|${event.id}|${day}`
  const old = await lineWithPublicId(tx, key)
  if (old && writtenDay(old) === day) return null
  const outcome = await getOrCreateTypedChild(repo, tx, {
    ...spec,
    identity: {namespace: await lineNamespace(repo, tx, event), key},
    adoptable: () => false,
  })
  if (outcome.status === 'created') return outcome.id
  // The written day says which day a line is for; the id only keeps two devices
  // from writing it twice. A re-dated line keeps the id of its first day, and
  // must not stand in the way when that day comes round again.
  // Accepted: a line re-dated to this day and then dragged away is written again.
  return outcome.block && writtenDay(outcome.block) !== day ? createTypedChild(repo, tx, spec) : null
}

/** The id of the app's line for `day`, or null when it has none to maintain. */
const ensureOccurrence = async (
  repo: Repo, tx: Tx, event: BlockData, rule: RecurrenceRule, day: string, today: string,
): Promise<string | null> => {
  const lines = await liveLines(tx, event.id)
  const mine = lines.find(line => isOccurrenceFor(line, day))
  if (mine) return mine.id
  if (lines.some(line => holdsOnly(line, day))) return null
  if ((await tx.deletedChildrenOf(event.id)).some(line => isOccurrenceFor(line, day))) return null

  const offRule = lines.find(line => {
    const written = hasBlockType(line, OCCURRENCE_TYPE) ? redatableDay(line) : undefined
    // Today's line may already hold a record of today, so only later ones move.
    return written !== undefined && written > today && nextOccurrence(rule, written) !== written
  })
  if (offRule) {
    await redate(tx, offRule, day)
    return offRule.id
  }
  return writeOccurrence(repo, tx, event, day)
}

const ensureReminder = async (
  repo: Repo, tx: Tx, event: BlockData, occurrenceId: string, day: string, today: string,
): Promise<void> => {
  const notice = safeDecodeRowProperty(event, noticeDaysProp)
  if (notice === undefined || !Number.isInteger(notice) || notice <= 0) return
  const planned = addDaysIso(day, -Math.min(notice, MAX_NOTICE_DAYS))

  // By id: a line under the occurrence can be there because a person moved it.
  const key = `${occurrenceId}|reminder`
  const namespace = await lineNamespace(repo, tx, event)
  const publicId = derivedBlockId({namespace: LINE_NAMESPACE.plaintextNamespace, key})
  const ids = [derivedBlockId({namespace, key}), publicId]
  const reminder = (await liveLines(tx, occurrenceId)).find(line => ids.includes(line.id))
  if (!reminder) {
    if (day <= today) return
    // One per occurrence line, for good: a deleted or dragged-away one still holds the id.
    if (await tx.get(publicId)) return
    await getOrCreateTypedChild(repo, tx, {
      ...lineSpec(occurrenceId, TODO_TYPE, planned > today ? planned : today),
      identity: {namespace, key},
      adoptable: () => false,
    })
    return
  }
  const written = redatableDay(reminder)
  if (written === undefined) return
  // One already due keeps its day, or it would move on every morning.
  await redate(tx, reminder, planned > today ? planned : written > today ? today : written)
}

export const reconcileEvent = async (repo: Repo, eventId: string, today: string): Promise<void> => {
  const workspaceId = (await repo.load(eventId))?.workspaceId
  if (workspaceId === undefined) return
  await resolveDerivedIdNamespace(repo, workspaceId, LINE_NAMESPACE)
  await repo.tx(async tx => {
    const event = await tx.get(eventId)
    if (!event || event.deleted || !hasBlockType(event, RECURRING_EVENT_TYPE)) return
    const rule = parseRule(safeDecodeRowProperty(event, ruleProp) ?? '')
    const day = rule && nextOccurrence(rule, today)
    if (!day) return
    const occurrenceId = await ensureOccurrence(repo, tx, event, rule, day, today)
    if (occurrenceId) await ensureReminder(repo, tx, event, occurrenceId, day, today)
  }, {scope: ChangeScope.BlockDefault, description: 'write next occurrence', skipUndo: true})
}

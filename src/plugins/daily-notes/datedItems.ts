/** What a block that links a day IS: something due then, or a record of it.
 *
 *  Moving a date means rewriting it inside the block's text. That is right for
 *  a deferral and falsifies a log entry, so a bulk gesture over a day's
 *  backlinks acts only on the kinds `isSchedulable` names. A gesture on blocks
 *  the user picked themselves never asks. */
import { defineFacet } from '@/facets/facet.js'
import { parseOutermostReferences, parseReferences } from '@/plugins/references/referenceParser.js'
import { singleDateReferenceMatch } from './referenceDateAdapter.ts'

/** Types whose blocks HAPPEN on the day they link, so are never due on it.
 *  Contributed by the plugin or extension that owns the type. */
export const eventTypesFacet = defineFacet<string, readonly string[]>({
  id: 'daily-notes.event-types',
  validate: (value): value is string => typeof value === 'string' && value !== '',
})

export const DATED_ITEM_KINDS = ['card', 'date', 'reminder', 'mention'] as const

/** - `card`: due that day through a property a `BlockDateAdapter` moves.
 *  - `date`: a line holding only a date, which defers its parent.
 *  - `reminder`: a note naming one day, written before that day and not by an
 *    agent. Mostly tasks, but plans and past events too, so it is for showing:
 *    a heuristic is not enough to rewrite the date in someone's sentence.
 *  - `mention`: everything else — records, events, date ranges. */
export type DatedItemKind = typeof DATED_ITEM_KINDS[number]

export const isSchedulable = (kind: DatedItemKind): boolean =>
  kind === 'card' || kind === 'date'

/** Tags by name, compared case-insensitively; `[[name]]` is read as `name`. */
export interface DatedItemTags {
  /** Mark a line, and the lines directly under it, as records. */
  record: ReadonlySet<string>
  /** May sit beside the date on a line that still holds only a date. */
  dateLine: ReadonlySet<string>
}

const unlinked = (text: string): string => /^\[\[(.*)\]\]$/.exec(text.trim())?.[1] ?? text

const tagKey = (name: string): string => name.trim().toLowerCase()

export const tagSet = (names: readonly string[]): ReadonlySet<string> =>
  new Set(names.map(name => tagKey(unlinked(name))).filter(Boolean))

const isTag = (alias: string, tags: ReadonlySet<string>): boolean =>
  tags.has(tagKey(alias))

const hasTag = (content: string, tags: ReadonlySet<string>): boolean =>
  parseReferences(content).some(ref => isTag(ref.alias, tags))

/** A line that is only a record tag, linked or as plain text: `log`, `[[log]]:`. */
const isRecordHeading = (content: string, tags: ReadonlySet<string>): boolean =>
  isTag(unlinked(content.trim().replace(/\s*:$/, '')), tags)

/** The day a line holding only a date names, or null for any other line. */
const dateLineDay = (content: string, tags: ReadonlySet<string>): string | null => {
  const day = singleDateReferenceMatch(content)
  if (!day) return null
  const others = parseOutermostReferences(content).filter(ref => isTag(ref.alias, tags))
  const rest = [day.ref, ...others]
    .sort((a, b) => b.startIndex - a.startIndex)
    .reduce((text, ref) => text.slice(0, ref.startIndex) + text.slice(ref.endIndex), content)
  return rest.trim() === '' ? day.iso : null
}

export interface DatedItem {
  content: string
  parentContent: string | null
  /** Moving its date moves the property that ties it to the day. */
  isDue: boolean
  /** Linked to the day through any other property. */
  isPropertyLinked: boolean
  /** Linked to the day in its text, and moving its date rewrites that text. */
  isTextDate: boolean
  /** Has one of `eventTypesFacet`'s types. */
  isEvent: boolean
  /** The value of a property on another block, not a line of its own. */
  isPropertyValue: boolean
  /** Local day the block was written, YYYY-MM-DD; null when unknown. */
  createdDay: string | null
  /** Created by an agent, whose notes are written about days, not to do then. */
  byAgent: boolean
  /** Has lines of its own underneath. */
  hasNotes: boolean
}

/** Whether `hasNotes` can change this item's kind, so only then is it read. */
export const kindDependsOnNotes = (
  {content, parentContent}: Pick<DatedItem, 'content' | 'parentContent'>,
  tags: DatedItemTags,
): boolean =>
  isRecordHeading(parentContent ?? '', tags.record) && dateLineDay(content, tags.dateLine) !== null

export const classifyDatedItem = (item: DatedItem, tags: DatedItemTags): DatedItemKind => {
  if (item.isDue) return 'card'
  if (item.isEvent || item.isPropertyValue) return 'mention'
  const parent = item.parentContent ?? ''
  const day = dateLineDay(item.content, tags.dateLine)
  // Under a record heading a date is either an entry or the next check. The
  // next check was written ahead and has nothing under it yet.
  if (isRecordHeading(parent, tags.record)) {
    return day && item.isTextDate && item.createdDay && item.createdDay < day && !item.hasNotes ? 'date' : 'mention'
  }
  // Only the direct parent counts: a task further down in a log is still a task.
  if (hasTag(parent, tags.record) || hasTag(item.content, tags.record)) return 'mention'
  if (day && item.isTextDate) return 'date'
  const named = singleDateReferenceMatch(item.content)?.iso
  const isAhead = named && item.createdDay && item.createdDay < named
  return isAhead && !item.byAgent && !item.isPropertyLinked ? 'reminder' : 'mention'
}

import { escapeRegExp } from 'lodash-es'
import { dailyNoteBlockId } from '@/plugins/daily-notes/dailyNotes'
import {
  srsArchivedProp,
  srsFactorProp,
  srsIntervalProp,
  srsNextReviewDateProp,
  srsReviewCountProp,
} from '@/plugins/srs-rescheduling/schema'
import { parseLiteralDailyPageTitle } from '@/utils/relativeDate'
import type { RoamBlock } from './types'
import { keepOutermostReferences } from '@/plugins/references/referenceParser.js'
import { parseRoamImportReferences } from './references'
import { extractRoamTodoMarker, stripRoamTodoContent } from './todo'

export interface PreparedSrsSchedule {
  interval: number
  factor: number
  nextReviewDateAlias: string
  nextReviewDateId: string
  reviewCount: number
  archived?: boolean
}

const roamInlinePropertyValue = (text: string, name: string): string | undefined => {
  const pattern = new RegExp(`\\[\\[\\[\\[${escapeRegExp(name)}\\]\\]::?([^\\]]+)\\]\\]`)
  return pattern.exec(text)?.[1]?.trim()
}

const ROAM_SRS_INLINE_PROPERTY_RE = /\[\[\[\[(interval|factor)\]\]::?[^\]]+\]\]/gi
/** A `#` starts a tag only at the start or after a character that cannot
 *  belong to a word, path or URL (`a#b`, `x/#y`, `http://h#z` are not tags). */
const TAG_BOUNDARY = /[\w/:]/
const ROAM_HASH_TAG_RE = /(?<=^|[^\w/:])#[\w/-]+/g
const REVIEW_STAR_RE = /(?:^|\s)\*(?=\s|$)/g

const countReviewStars = (text: string): number => {
  const matches = text.match(REVIEW_STAR_RE)
  return matches?.length ?? 0
}

const hasFiniteRoamInlineNumber = (rawContent: string, name: string): boolean =>
  Number.isFinite(Number.parseFloat(roamInlinePropertyValue(rawContent, name) ?? ''))

const hasDoneMarker = (rawContent: string): boolean =>
  extractRoamTodoMarker(rawContent).todoState === 'DONE' ||
  parseRoamImportReferences(rawContent).some(ref => ref.alias === 'DONE')

export const hasSrsScheduleFields = (rawContent: string): boolean =>
  hasFiniteRoamInlineNumber(rawContent, 'interval') &&
  hasFiniteRoamInlineNumber(rawContent, 'factor')

export const hasSrsScheduleDate = (rawContent: string): boolean =>
  parseRoamImportReferences(rawContent)
    .some(ref => parseLiteralDailyPageTitle(ref.alias) !== null)

export const extractSrsScheduleMarker = (
  rawContent: string,
  workspaceId: string,
): PreparedSrsSchedule | null => {
  const interval = Number.parseFloat(roamInlinePropertyValue(rawContent, 'interval') ?? '')
  const factor = Number.parseFloat(roamInlinePropertyValue(rawContent, 'factor') ?? '')
  if (!Number.isFinite(interval) || !Number.isFinite(factor)) return null

  const reviewCount = countReviewStars(rawContent)

  const dateRef = parseRoamImportReferences(rawContent)
    .map(ref => ({ref, parsed: parseLiteralDailyPageTitle(ref.alias)}))
    .find(item => item.parsed !== null)
  if (!dateRef?.parsed) return null

  return {
    interval,
    factor,
    nextReviewDateAlias: dateRef.ref.alias,
    nextReviewDateId: dailyNoteBlockId(workspaceId, dateRef.parsed.iso),
    reviewCount,
    ...(hasDoneMarker(rawContent) ? {archived: true} : {}),
  }
}

const scheduleDueIso = (schedule: PreparedSrsSchedule): string =>
  parseLiteralDailyPageTitle(schedule.nextReviewDateAlias)?.iso ?? ''

const isTagHash = (content: string, index: number): boolean =>
  content[index] === '#' && !TAG_BOUNDARY.test(content[index - 1] ?? '')

/** Cut every page ref, with its `#` when it is a `#[[tag]]`. Only outermost
 *  spans: a nested ref lies inside its outer one, so cutting both would cut
 *  text after the outer. The SRS inline properties and the date are refs too. */
const removePageRefs = (content: string): string => {
  let out = ''
  let cursor = 0
  for (const ref of keepOutermostReferences(parseRoamImportReferences(content))) {
    const start = isTagHash(content, ref.startIndex - 1) ? ref.startIndex - 1 : ref.startIndex
    out += content.slice(cursor, start) + ' '
    cursor = ref.endIndex
  }
  return out + content.slice(cursor)
}

export const srsScheduleMarkerResidue = (rawContent: string): string =>
  removePageRefs(stripRoamTodoContent(rawContent))
    .replace(ROAM_HASH_TAG_RE, ' ')
    .replace(REVIEW_STAR_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()

export const isSrsScheduleMarkerOnly = (rawContent: string): boolean =>
  extractSrsScheduleMarker(rawContent, '00000000-0000-4000-8000-000000000000') !== null &&
  srsScheduleMarkerResidue(rawContent).length === 0

export const stripSrsScheduleMetadataFromValue = (rawContent: string): string =>
  rawContent
    .replace(ROAM_SRS_INLINE_PROPERTY_RE, ' ')
    .replace(REVIEW_STAR_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()

export interface PromotedSrsScheduleResult {
  schedule?: PreparedSrsSchedule
  diagnostics: string[]
}

export const findPromotedSrsScheduleInChildren = (
  children: ReadonlyArray<RoamBlock>,
  workspaceId: string,
  parentUid: string,
): PromotedSrsScheduleResult => {
  const markerOnlyChildren: Array<{child: RoamBlock, schedule: PreparedSrsSchedule}> = []
  for (const child of children) {
    const schedule = extractSrsScheduleMarker(child.string ?? '', workspaceId)
    if (schedule && isSrsScheduleMarkerOnly(child.string ?? '')) {
      markerOnlyChildren.push({child, schedule})
    }
  }
  const canonical = markerOnlyChildren.reduce<typeof markerOnlyChildren[number] | undefined>(
    (latest, candidate) =>
      latest && scheduleDueIso(latest.schedule) >= scheduleDueIso(candidate.schedule)
        ? latest
        : candidate,
    undefined,
  )
  const diagnostics = markerOnlyChildren.length > 1
    ? [
      `Multiple marker-only Roam SRS children under uid ${parentUid}; ` +
      `promoted latest due date ${canonical?.schedule.nextReviewDateAlias ?? 'unknown'} ` +
      `(${canonical?.child.uid ?? markerOnlyChildren[0].child.uid}) and preserved ` +
      `${markerOnlyChildren.length - 1} additional marker block(s) literally.`,
    ]
    : []
  return {schedule: canonical?.schedule, diagnostics}
}

export const propertiesFromSrsSchedule = (
  schedule: PreparedSrsSchedule | undefined,
): Record<string, unknown> => {
  if (!schedule) return {}
  return {
    [srsIntervalProp.name]: schedule.interval,
    [srsFactorProp.name]: schedule.factor,
    [srsNextReviewDateProp.name]: schedule.nextReviewDateId,
    [srsReviewCountProp.name]: schedule.reviewCount,
    ...(schedule.archived ? {[srsArchivedProp.name]: true} : {}),
  }
}

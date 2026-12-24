/** When a recurring event happens: one line of text, and the days it names.
 *  Days are `YYYY-MM-DD` strings; the arithmetic is on UTC midnights, so no
 *  timezone or clock change can move one. */
import { WEEKDAYS } from '@/plugins/daily-notes/dayProperty.js'
import { isValidIsoDay, MONTHS } from '@/utils/dailyPage'

const DAY_MS = 86_400_000

export type RecurrenceRule =
  | {kind: 'days'; every: number; from: string}
  /** `start` counts months from January of year 0. A month without `day` has
   *  the occurrence on its last day. */
  | {kind: 'months'; every: number; start: number; day: number}

/** A name or an abbreviation of it, at least three letters. */
const indexOfName = (names: readonly string[], text: string): number =>
  text.length < 3 ? -1 : names.findIndex(name => name.toLowerCase().startsWith(text))

const daysInMonth = (year: number, month: number): number =>
  new Date(Date.UTC(year, month + 1, 0)).getUTCDate()

const monthIndex = (iso: string): number => Number(iso.slice(0, 4)) * 12 + Number(iso.slice(5, 7)) - 1

/** 1970-01-05 was a Monday. */
const weekdayAnchor = (weekday: number): string => `1970-01-${String(5 + weekday).padStart(2, '0')}`

export const parseRule = (text: string): RecurrenceRule | null => {
  const rule = text.trim().toLowerCase().replace(/\s+/g, ' ')

  const yearly = /^yearly on ([a-z]+) (\d{1,2})(?:st|nd|rd|th)?$/.exec(rule)
  if (yearly) {
    const month = indexOfName(MONTHS, yearly[1]!)
    const day = Number(yearly[2])
    // A leap year, so Feb 29 is a day a rule can name.
    return month >= 0 && day >= 1 && day <= daysInMonth(2000, month)
      ? {kind: 'months', every: 12, start: month, day} : null
  }

  const monthly = /^monthly on (\d{1,2})(?:st|nd|rd|th)?$/.exec(rule)
  if (monthly) {
    const day = Number(monthly[1])
    return day >= 1 && day <= 31 ? {kind: 'months', every: 1, start: 0, day} : null
  }

  const weekly = /^weekly on ([a-z]+)$/.exec(rule)
  if (weekly) {
    const weekday = indexOfName(WEEKDAYS, weekly[1]!)
    return weekday >= 0 ? {kind: 'days', every: 7, from: weekdayAnchor(weekday)} : null
  }

  const series = /^every (?:(\d{1,4}) )?(day|week|month|year)s? from (\S+)$/.exec(rule)
  if (series) {
    const count = Number(series[1] ?? 1)
    const unit = series[2]
    const from = series[3]!
    if (count < 1 || !isValidIsoDay(from)) return null
    if (unit === 'day' || unit === 'week') return {kind: 'days', every: unit === 'week' ? count * 7 : count, from}
    return {
      kind: 'months', every: unit === 'year' ? count * 12 : count,
      start: monthIndex(from), day: Number(from.slice(8)),
    }
  }
  return null
}

const toMs = (iso: string): number => Date.parse(`${iso}T00:00:00Z`)

/** Null past the last day a daily note can have. */
const toIso = (ms: number): string | null => {
  const iso = new Date(ms).toISOString().slice(0, 10)
  return isValidIsoDay(iso) ? iso : null
}

/** `day` of a month counted from January of year 0, or that month's last day. */
const dayInMonth = (index: number, day: number): string | null => {
  const year = Math.floor(index / 12)
  const month = index % 12
  return toIso(Date.UTC(year, month, Math.min(day, daysInMonth(year, month))))
}

/** The first day the rule names on or after `from`. */
export const nextOccurrence = (rule: RecurrenceRule, from: string): string | null => {
  if (rule.kind === 'days') {
    const step = rule.every * DAY_MS
    const steps = Math.max(0, Math.ceil((toMs(from) - toMs(rule.from)) / step))
    return toIso(toMs(rule.from) + steps * step)
  }
  const steps = Math.max(0, Math.floor((monthIndex(from) - rule.start) / rule.every))
  const month = rule.start + steps * rule.every
  const candidate = dayInMonth(month, rule.day)
  return candidate === null || candidate >= from ? candidate : dayInMonth(month + rule.every, rule.day)
}

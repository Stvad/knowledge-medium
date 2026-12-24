/** When a recurring event happens: one line of text, and the days it names.
 *  Days are `YYYY-MM-DD` strings; the arithmetic is on UTC midnights, so no
 *  timezone or clock change can move one. */
import { isValidIsoDay } from '@/utils/dailyPage'

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december']
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']

const DAY_MS = 86_400_000

export type RecurrenceRule =
  /** `month` is 0-based, as in `Date`. */
  | {kind: 'yearly'; month: number; day: number}
  | {kind: 'monthly'; day: number}
  | {kind: 'days'; every: number; from: string}
  | {kind: 'months'; every: number; from: string}

/** A name or an abbreviation of it, at least three letters. */
const indexOfName = (names: readonly string[], text: string): number =>
  text.length < 3 ? -1 : names.findIndex(name => name.startsWith(text))

const daysInMonth = (year: number, month: number): number =>
  new Date(Date.UTC(year, month + 1, 0)).getUTCDate()

/** 1970-01-04 was a Sunday. */
const weekdayAnchor = (weekday: number): string => `1970-01-${String(4 + weekday).padStart(2, '0')}`

export const parseRule = (text: string): RecurrenceRule | null => {
  const rule = text.trim().toLowerCase().replace(/\s+/g, ' ')

  const yearly = /^yearly on ([a-z]+) (\d{1,2})(?:st|nd|rd|th)?$/.exec(rule)
  if (yearly) {
    const month = indexOfName(MONTHS, yearly[1]!)
    const day = Number(yearly[2])
    // A leap year, so Feb 29 is a day a rule can name.
    return month >= 0 && day >= 1 && day <= daysInMonth(2000, month) ? {kind: 'yearly', month, day} : null
  }

  const monthly = /^monthly on (\d{1,2})(?:st|nd|rd|th)?$/.exec(rule)
  if (monthly) {
    const day = Number(monthly[1])
    return day >= 1 && day <= 31 ? {kind: 'monthly', day} : null
  }

  const weekly = /^weekly on ([a-z]+)$/.exec(rule)
  if (weekly) {
    const weekday = indexOfName(WEEKDAYS, weekly[1]!)
    return weekday >= 0 ? {kind: 'days', every: 7, from: weekdayAnchor(weekday)} : null
  }

  const every = /^every (?:(\d{1,4}) )?(day|week|month|year)s? from (\S+)$/.exec(rule)
  if (every) {
    const count = Number(every[1] ?? 1)
    const from = every[3]!
    if (count < 1 || !isValidIsoDay(from)) return null
    switch (every[2]) {
      case 'day': return {kind: 'days', every: count, from}
      case 'week': return {kind: 'days', every: count * 7, from}
      case 'month': return {kind: 'months', every: count, from}
      case 'year': return {kind: 'months', every: count * 12, from}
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

/** `day` of the month `months` after January of year 0, or that month's last day. */
const dayInMonth = (months: number, day: number): string | null => {
  const year = Math.floor(months / 12)
  const month = months % 12
  return toIso(Date.UTC(year, month, Math.min(day, daysInMonth(year, month))))
}

/** The first day on or after `from` in the series of months `start`, `start + every`, … */
const nextInMonths = (start: number, every: number, day: number, from: string): string | null => {
  const [year, month] = from.split('-').map(Number)
  const steps = Math.max(0, Math.floor((year! * 12 + month! - 1 - start) / every))
  const candidate = dayInMonth(start + steps * every, day)
  return candidate === null || candidate >= from ? candidate : dayInMonth(start + (steps + 1) * every, day)
}

/** The first day the rule names on or after `from`. */
export const nextOccurrence = (rule: RecurrenceRule, from: string): string | null => {
  switch (rule.kind) {
    case 'yearly': return nextInMonths(rule.month, 12, rule.day, from)
    case 'monthly': return nextInMonths(0, 1, rule.day, from)
    case 'days': {
      const step = rule.every * DAY_MS
      const steps = Math.max(0, Math.ceil((toMs(from) - toMs(rule.from)) / step))
      return toIso(toMs(rule.from) + steps * step)
    }
    case 'months': {
      const [year, month, day] = rule.from.split('-').map(Number)
      return nextInMonths(year! * 12 + month! - 1, rule.every, day!, from)
    }
  }
}

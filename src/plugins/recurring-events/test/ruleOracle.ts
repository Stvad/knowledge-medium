/** What a recurrence rule names, written from docs/recurring-events.md: a
 *  predicate over single days, so it shares no arithmetic with `rule.ts`. */
const DAY_MS = 86_400_000

export const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
]
/** Monday first. */
export const WEEKDAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']

export const toMs = (day: string): number => Date.parse(`${day}T00:00:00Z`)
export const isoOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10)
export const plusDays = (day: string, days: number): string => isoOf(toMs(day) + days * DAY_MS)

export type RuleSpec =
  | {kind: 'yearly'; month: number; day: number}
  | {kind: 'monthly'; day: number}
  | {kind: 'weekly'; weekday: number}
  | {kind: 'every'; count: number; unit: 'day' | 'week' | 'month' | 'year'; from: string}
  | {kind: 'unreadable'; text: string}

export const ruleText = (rule: RuleSpec): string => {
  switch (rule.kind) {
    case 'yearly': return `yearly on ${MONTH_NAMES[rule.month]!.slice(0, 3)} ${rule.day}`
    case 'monthly': return `monthly on ${rule.day}`
    case 'weekly': return `weekly on ${WEEKDAY_NAMES[rule.weekday]!.slice(0, 3)}`
    case 'every': return `every ${rule.count} ${rule.unit}s from ${rule.from}`
    case 'unreadable': return rule.text
  }
}

export const daysInMonth = (year: number, month: number): number =>
  new Date(Date.UTC(year, month + 1, 0)).getUTCDate()

export const fallsOn = (rule: RuleSpec, day: string): boolean => {
  const date = new Date(toMs(day))
  const year = date.getUTCFullYear()
  const month = date.getUTCMonth()
  /** A day the month doesn't have falls on that month's last day. */
  const isDayOfMonth = (wanted: number) => date.getUTCDate() === Math.min(wanted, daysInMonth(year, month))
  switch (rule.kind) {
    case 'yearly': return month === rule.month && isDayOfMonth(rule.day)
    case 'monthly': return isDayOfMonth(rule.day)
    case 'weekly': return (date.getUTCDay() + 6) % 7 === rule.weekday
    case 'every': {
      const elapsed = (toMs(day) - toMs(rule.from)) / DAY_MS
      if (elapsed < 0) return false
      if (rule.unit === 'day' || rule.unit === 'week') {
        return elapsed % (rule.count * (rule.unit === 'week' ? 7 : 1)) === 0
      }
      const start = new Date(toMs(rule.from))
      const months = (year - start.getUTCFullYear()) * 12 + month - start.getUTCMonth()
      return months % (rule.count * (rule.unit === 'year' ? 12 : 1)) === 0 && isDayOfMonth(start.getUTCDate())
    }
    case 'unreadable': return false
  }
}

const LAST_DAY = '9999-12-31'

/** The first day on or after `from` the rule falls on, found by walking the
 *  calendar; null when there is none a daily note can have. */
export const firstDayFrom = (rule: RuleSpec, from: string): string | null => {
  if (rule.kind === 'unreadable') return null
  const last = toMs(LAST_DAY)
  for (let ms = toMs(from); ms <= last; ms += DAY_MS) {
    const day = isoOf(ms)
    if (fallsOn(rule, day)) return day
  }
  return null
}

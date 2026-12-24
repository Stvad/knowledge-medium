import { ChangeScope, seedProperty, seedType, type BlockData } from '@/data/api'
import { addDaysIso, isValidDateAlias, todayIso } from '@/plugins/daily-notes/dailyNotes'

export const OVERDUE_VIEW_TYPE = 'overdue-view'

/** First day to include, as YYYY-MM-DD; empty until the user picks one. */
export const sinceProp = seedProperty({
  seedKey: 'system:overdue-view/property/since',
  revision: 1,
  name: 'overdue-view:since',
  preset: 'string',
  defaultValue: '',
  changeScope: ChangeScope.BlockDefault,
})

export const overdueViewType = seedType({
  seedKey: 'system:overdue-view/type/overdue-view',
  revision: 1,
  id: OVERDUE_VIEW_TYPE,
  label: 'Overdue view',
  description: 'Lists everything overdue across past daily notes, grouped like daily-note backlinks.',
  properties: [sinceProp],
})

const DEFAULT_DAYS_BACK = 60
/** Earlier days are taken for a year still being typed (`0002`), which would
 *  ask for hundreds of thousands of daily notes. */
export const EARLIEST_SINCE = '2000-01-01'

export const isUsableSince = (since: string): boolean => isValidDateAlias(since) && since >= EARLIEST_SINCE

/** The first day a view covers. Without a chosen day it is counted from when
 *  the view was created, never from today: a rolling window would silently drop
 *  the oldest items. */
export const effectiveSince = (since: string, view: Pick<BlockData, 'createdAt'>): string => {
  if (isUsableSince(since)) return since
  const fallback = addDaysIso(todayIso(new Date(view.createdAt)), -DEFAULT_DAYS_BACK)
  return fallback > EARLIEST_SINCE ? fallback : EARLIEST_SINCE
}

/** Days from `since` up to and excluding `today`. */
export const overdueDays = (since: string, today: string): string[] => {
  const days: string[] = []
  for (let day = since; day < today; day = addDaysIso(day, 1)) days.push(day)
  return days
}

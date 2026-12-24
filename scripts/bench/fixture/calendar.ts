/** The journal, which grows with the graph, so that a day has as many
 *  backlinks and due cards in a large one as in a small one. */

import {ChangeScope} from '@/data/api'
import type {Repo} from '@/data/repo.js'
import {addDaysIso, dailyNoteBlockId, getOrCreateDailyNote, getOrCreateDailyNoteInTx} from '@/plugins/daily-notes/dailyNotes.js'

export const LAST_DAY = '2026-06-30'
/** The days the template names: the last of the journal, the first after it. */
export const JOURNAL_IN_TEMPLATE = 60
export const UPCOMING_IN_TEMPLATE = 40
const BLOCKS_PER_DAY = 250
const NOTES_PER_TX = 100

export type Day = [iso: string, id: string]

/** Both oldest first. */
export interface Calendar {
  /** Ends on {@link LAST_DAY}. */
  journal: Day[]
  /** The days after it, which only cards name. */
  upcoming: Day[]
}

export const calendarFor = (workspaceId: string, blocks: number): Calendar => {
  const days = (from: number, count: number) => Array.from({length: count}, (_, n): Day => {
    const iso = addDaysIso(LAST_DAY, from + n)
    return [iso, dailyNoteBlockId(workspaceId, iso)]
  })
  const journal = Math.max(JOURNAL_IN_TEMPLATE, Math.round(blocks / BLOCKS_PER_DAY))
  return {
    journal: days(1 - journal, journal),
    upcoming: days(1, Math.max(UPCOMING_IN_TEMPLATE, Math.round(journal / 2))),
  }
}

export const writeDailyNotes = async (repo: Repo, {journal, upcoming}: Calendar): Promise<void> => {
  const workspaceId = repo.activeWorkspaceId!
  // By itself, since it makes the page the others go under.
  await getOrCreateDailyNote(repo, workspaceId, LAST_DAY)
  const days = [...journal, ...upcoming]
  for (let at = 0; at < days.length; at += NOTES_PER_TX) {
    const snapshot = repo.snapshotTypeRegistries()
    await repo.tx(async tx => {
      for (const [iso] of days.slice(at, at + NOTES_PER_TX)) await getOrCreateDailyNoteInTx(tx, snapshot, workspaceId, iso)
    }, {scope: ChangeScope.BlockDefault})
  }
}

const DAY_KEY = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d{4}-\d\d-\d\d/g

/** Rewrites the days a row of the template names, so that copies of it take
 *  turns over the whole calendar. Copy 0 keeps them. */
export const dayShifter = ({journal, upcoming}: Calendar): (text: string, copy: number) => string => {
  const places = new Map<string, {days: Day[]; at: number; step: number; form: 0 | 1}>()
  for (const [days, step] of [[journal, JOURNAL_IN_TEMPLATE], [upcoming, UPCOMING_IN_TEMPLATE]] as const) {
    for (const [at, [iso, id]] of days.entries()) {
      places.set(iso, {days, at, step, form: 0}).set(id, {days, at, step, form: 1})
    }
  }
  return (text, copy) => text.replace(DAY_KEY, key => {
    const place = places.get(key)
    if (!place) return key
    const {days, at, step, form} = place
    return days[(at + copy * step) % days.length][form]
  })
}

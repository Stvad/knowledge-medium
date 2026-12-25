/** The journal, which grows with the graph, so that a day has as many
 *  backlinks and due cards in a large one as in a small one. */

import {ChangeScope} from '@/data/api'
import type {Repo} from '@/data/repo.js'
import {addDaysIso, dailyNoteBlockId, dailyNoteTitle, getOrCreateDailyNote, getOrCreateDailyNoteInTx} from '@/plugins/daily-notes/dailyNotes.js'

export const LAST_DAY = '2026-06-30'
/** The days the template names: the last of the journal, the first after it. */
export const JOURNAL_IN_TEMPLATE = 60
export const UPCOMING_IN_TEMPLATE = 40
const BLOCKS_PER_DAY = 250
const NOTES_PER_TX = 100
/** Days from one copy of the template to the next. A divisor of neither
 *  calendar's shortest length, which would leave copies on the same days, and
 *  enough for the copies of any graph to reach all of its journal. */
const DAYS_PER_COPY = 17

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

/** The ways a row can name a day: by id, by date, and by the note's title. */
const DAY_NAME = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|\d{4}-\d\d-\d\d|[A-Z][a-z]+ \d+(?:st|nd|rd|th), \d{4}/g
const namesOf = ([iso, id]: Day): string[] => [id, iso, dailyNoteTitle(iso)]

/** Rewrites the days a row of the template names, so that copies of it take
 *  turns over the whole calendar. Copy 0 keeps them. */
export const dayShifter = ({journal, upcoming}: Calendar): (text: string, copy: number) => string => {
  const places = new Map<string, (copy: number) => string>()
  for (const days of [journal, upcoming]) {
    const names = days.map(namesOf)
    for (const [at, forms] of names.entries()) {
      for (const [form, name] of forms.entries()) {
        places.set(name, copy => names[(at + copy * DAYS_PER_COPY) % names.length][form])
      }
    }
  }
  return (text, copy) => text.replace(DAY_NAME, name => places.get(name)?.(copy) ?? name)
}

/** What the bench graph holds, written with the production writers: pages of
 *  notes that every copy of the template repeats, and the pages all copies
 *  share. `graph.ts` says how the two make a graph.
 *
 *  Links are skewed as real ones are: one page named by several percent of all
 *  blocks, a middle tier that falls off as 1/k, and a tail of pages with a few.
 *  About a third of the blocks are property rows, and as many are their values.
 *
 *  Suites find rows here by their text (`Topic-0-0 note 4%`), and edit those of
 *  `Topic-3` and `Topic-7` as rows no open page shows or links to: neither may
 *  name `Topic-0` or the last day, nor be the agent's, whose rows cost more to
 *  edit.
 *
 *  Notes stay short enough not to wrap: `editing` leaves a row with one press of
 *  an arrow key.
 *
 *  Imports no plugin's `index.js`: that loads app modules, which `fanout` may
 *  do only once it has installed a DOM. */

import {propertyValue, type Tx} from '@/data/api'
import {aliasesProp} from '@/data/properties.js'
import {PAGE_TYPE} from '@/data/blockTypes.js'
import type {Repo} from '@/data/repo.js'
import {addComment} from '@/plugins/annotations/addComment.js'
import {createContributor} from '@/plugins/contributors/profiles.js'
import {statusProp, TODO_TYPE} from '@/plugins/todo/schema.js'
import {
  SRS_SM25_TYPE, srsFactorProp, srsGradeProp, srsIntervalProp, srsNextReviewDateProp, srsReviewCountProp, srsSnapshotHistoryProp,
} from '@/plugins/srs-rescheduling/schema.js'
import {JOURNAL_IN_TEMPLATE, UPCOMING_IN_TEMPLATE, type Calendar, type Day} from './calendar.js'
import {settled, write} from './write.js'

const UNITS = 40
const BLOCKS_PER_UNIT = 24
export const LONG_PAGE_BLOCKS = 1500
/** Rows of text on the typical page, its title apart. */
export const TYPICAL_PAGE_BLOCKS = 100
/** Days whose notes hold text, the last one among them. Each links the typical
 *  page once. */
const WRITTEN_DAYS = 36
const AREAS = 40

export const HUBS = {hubLarge: 'Hub large', hubSmall: 'Hub small'} as const

/** Properties a user added, shown in the outline: a day and a number. */
export const REVIEWED_ON = 'Reviewed on'
export const EFFORT = 'Effort'

const PROSE = [
  'Went through the draft again and moved the second section up front.',
  'The **estimate** still looks low; add a week for review and `rollout`.',
  'Rough notes, not checked against the source yet.',
  'Ask whether the numbers include returns, and what changed since spring.',
]


/** The `n`th draw from 1 to `size`, where k comes up in proportion to 1/k. */
const skewed = (n: number, size: number): number => {
  let mixed = Math.imul(n + 1, 0x9e3779b1)
  mixed = Math.imul(mixed ^ (mixed >>> 15), 0x85ebca6b)
  mixed ^= mixed >>> 13
  return Math.floor((size + 1) ** ((mixed >>> 0) / 2 ** 32))
}

const area = (n: number): string => `[[Area ${skewed(n, AREAS)}]]`

export const createPage = async (repo: Repo, tx: Tx, workspaceId: string, title: string, orderKey: string): Promise<string> => {
  const id = await tx.create({workspaceId, parentId: null, orderKey, content: title})
  await repo.addTypeInTx(tx, id, PAGE_TYPE)
  await tx.setProperty(id, aliasesProp, [title])
  return id
}

const makeTodo = async (repo: Repo, tx: Tx, id: string, status: 'open' | 'done'): Promise<void> => {
  await repo.addTypeInTx(tx, id, TODO_TYPE)
  await tx.setProperty(id, statusProp, status)
}

/** Makes `id` a card reviewed three times, last on `reviewed`, and due on `due`:
 *  the properties a review stores. */
const makeCard = (repo: Repo, id: string, [, reviewed]: Day, [, due]: Day) => write(repo, async tx => {
  await repo.addTypeInTx(tx, id, SRS_SM25_TYPE)
  await tx.setProperties(id, {set: [
    propertyValue(srsIntervalProp, 15),
    propertyValue(srsFactorProp, 2.5),
    propertyValue(srsNextReviewDateProp, due),
    propertyValue(srsReviewCountProp, 3),
    propertyValue(srsGradeProp, 4),
    propertyValue(srsSnapshotHistoryProp, [{reviewedAt: reviewed, grade: 4, interval: 15, factor: 2.5, reviewCount: 3}]),
  ]})
})

/** A thread on `targetId` with these comments. */
const discuss = async (repo: Repo, targetId: string, [comment, ...replies]: string[], quote?: string): Promise<void> => {
  const {threadId} = await settled(repo, addComment(repo, {targetId, comment, quote}))
  for (const content of replies) await settled(repo, repo.mutate.createChild({parentId: threadId, content}))
}

/** `back` days before the last day of the journal. */
const ago = ({journal}: Calendar, back: number): Day => journal[journal.length - 1 - back]

/** The pages every copy of the template shares. */
export interface Shared {
  /** The page most text links: 3% of all blocks and 500 more, all of them by a
   *  link in their text. */
  hubLarge: string
  /** One link for every copy of the template: 5 at the default size. */
  hubSmall: string
  /** The middle tier. The first is named by about 1% of all blocks, the next
   *  ones by ever fewer, some near the end by none. Each card names one, so a
   *  review deck can have any of the first as its tag. */
  areas: string[]
  /** The contributor that wrote a quarter of the ordinary pages, and is named
   *  by a property of each of their rows. */
  agent: string
  /** {@link LONG_PAGE_BLOCKS} blocks, three levels deep, a third with links. */
  longPage: string
  /** A page to open that has some of everything: {@link TYPICAL_PAGE_BLOCKS}
   *  rows of text with links, todos, cards, three comment threads and shown
   *  properties, and {@link WRITTEN_DAYS} backlinks, each from another day. */
  typicalPage: string
  /** The row of it whose thread has four comments. */
  discussedRow: string
}

/** Pages every copy of the template links, and those only one page of a graph
 *  is like. */
export const writeShared = async (repo: Repo, calendar: Calendar): Promise<Shared> => {
  const workspaceId = repo.activeWorkspaceId!
  await settled(repo, repo.userSchemas.addSchema({name: REVIEWED_ON, presetId: 'day'}))
  await settled(repo, repo.userSchemas.addSchema({name: EFFORT, presetId: 'number'}))
  const {id: agent} = await settled(repo, createContributor(repo, workspaceId, {name: 'Bench agent'}))
  const {hubLarge, hubSmall, areas} = await write(repo, async tx => {
    const page = (title: string, orderKey: string) => createPage(repo, tx, workspaceId, title, orderKey)
    const hubs = {hubLarge: await page(HUBS.hubLarge, 'b0'), hubSmall: await page(HUBS.hubSmall, 'b1')}
    const areas: string[] = []
    for (let k = 1; k <= AREAS; k++) areas.push(await page(`Area ${k}`, `b2${String(k).padStart(3, '0')}`))
    return {...hubs, areas}
  })
  const {typicalPage, discussedRow} = await writeTypicalPage(repo, calendar)
  await writeDays(repo, calendar)
  const longPage = await writeLongPage(repo, calendar)
  return {hubLarge, hubSmall, areas, agent, longPage, typicalPage, discussedRow}
}

const writeLongPage = (repo: Repo, calendar: Calendar) => write(repo, async tx => {
  const workspaceId = repo.activeWorkspaceId!
  const page = await createPage(repo, tx, workspaceId, 'Long page', 'c0')
  let [top, middle] = [page, page]
  for (let n = 0; n < LONG_PAGE_BLOCKS; n++) {
    const level = n % 15 === 0 ? 0 : n % 5 === 0 ? 1 : 2
    const id = await tx.create({
      workspaceId,
      parentId: [page, top, middle][level],
      orderKey: `a${String(n).padStart(5, '0')}`,
      content: n % 3 === 0 ? `Row ${n}, see [[${HUBS.hubLarge}]] and [[${ago(calendar, n % JOURNAL_IN_TEMPLATE)[0]}]]` : `Row ${n}. ${PROSE[n % PROSE.length]}`,
    })
    if (level === 0) top = middle = id
    if (level === 1) middle = id
  }
  return page
})

const writeDays = (repo: Repo, calendar: Calendar) => write(repo, async tx => {
  for (let back = 0; back < WRITTEN_DAYS; back++) {
    const lines = [`Worked on [[Typical page]] with ${area(back)}`, PROSE[back % PROSE.length], area(back + WRITTEN_DAYS)]
    for (const [n, content] of lines.entries()) {
      await tx.create({workspaceId: repo.activeWorkspaceId!, parentId: ago(calendar, back)[1], orderKey: `a${n}`, content})
    }
  }
})

/** Sections of ten, notes up to three levels deep. */
const writeTypicalPage = async (repo: Repo, calendar: Calendar) => {
  const {page, rows} = await write(repo, async tx => {
    const workspaceId = repo.activeWorkspaceId!
    const page = await createPage(repo, tx, workspaceId, 'Typical page', 'c1')
    const rows: string[] = []
    let [section, note] = [page, page]
    for (let n = 0; n < TYPICAL_PAGE_BLOCKS; n++) {
      const level = n % 10 === 0 ? 0 : n % 10 === 5 || n % 10 === 9 ? 2 : 1
      const content = (() => {
        switch (n % 10) {
          case 0: return `**Section ${n / 10}**`
          case 1: return `Talked about ${area(n)} on [[${ago(calendar, n % JOURNAL_IN_TEMPLATE)[0]}]], see [[${HUBS.hubLarge}]]`
          case 3: return area(n)
          case 5: return `Follows from ((${rows[n - 3]})) and [the source](https://example.com/${n})`
          default: return `Point ${n}. ${PROSE[n % PROSE.length]}`
        }
      })()
      const id = await tx.create({
        workspaceId, parentId: [page, section, note][level], orderKey: `a${String(n).padStart(2, '0')}`, content,
      })
      rows.push(id)
      if (level === 0) section = note = id
      if (level === 1) note = id
      if (n % 10 === 4) await makeTodo(repo, tx, id, n % 20 === 4 ? 'open' : 'done')
      if (n % 20 === 6) await tx.setProperties(id, {set: [
        {schema: repo.propertySchemas.get(REVIEWED_ON)!, value: ago(calendar, n % JOURNAL_IN_TEMPLATE)[1]},
        {schema: repo.propertySchemas.get(EFFORT)!, value: n},
      ]})
    }
    return {page, rows}
  })
  for (const n of [28, 68]) await makeCard(repo, rows[n], ago(calendar, 30), n === 28 ? ago(calendar, 3) : calendar.upcoming[3])
  await discuss(repo, rows[2], ['Is this still true?', 'It was last week.', `Compare ((${rows[12]})).`, 'Then it can go.'], 'Rough notes')
  await discuss(repo, rows[14], ['Who picks this up?'])
  await discuss(repo, rows[41], ['Linked twice, once is enough.'])
  return {typicalPage: page, discussedRow: rows[2]}
}

/** All unit pages first: a reference to a page that does not exist creates it. */
const writeUnitPages = (repo: Repo) => write(repo, async tx => {
  const pages: string[] = []
  for (let unit = 0; unit < UNITS; unit++) {
    pages.push(await createPage(repo, tx, repo.activeWorkspaceId!, `Topic-${unit}`, `m${String(unit).padStart(3, '0')}`))
  }
  return pages
})

/** A quarter of the pages. */
const byAgent = (unit: number): boolean => unit >= 20 && unit < 30

const unitText = (calendar: Calendar, unit: number, n: number): string => {
  const at = unit * BLOCKS_PER_UNIT + n
  const prose = PROSE[n % PROSE.length]
  switch (n % 8) {
    case 1: return `See [[Topic-${skewed(at, UNITS - 1)}]] before the next round`
    case 3: return `[[Topic-${(unit + 2 * n) % UNITS}]]`
    case 5: return `On [[${ago(calendar, (unit * 7 + n) % JOURNAL_IN_TEMPLATE)[0]}]]: the draft of ${area(at)} looks **thin**`
    case 7: return unit === 1 && n === 15 ? `Filed under [[${HUBS.hubSmall}]]`
      : `Filed under ${byAgent(unit) ? area(at) : `[[${HUBS.hubLarge}]]`}`
    default: return n === CARD && hasCard(unit) ? `What does draft ${unit} of ${area(at)} leave out?` : `Topic-${unit} note ${n}. ${prose}`
  }
}

/** The note a page's card is made from. */
const CARD = 14
const hasCard = (unit: number): boolean => unit % 4 !== 3

const writeUnit = async (repo: Repo, calendar: Calendar, page: string, unit: number): Promise<void> => {
  const notes = await write(repo, async tx => {
    const notes: string[] = []
    for (let n = 0; n < BLOCKS_PER_UNIT; n++) {
      const id = await tx.create({
        workspaceId: repo.activeWorkspaceId!,
        parentId: n % 6 === 0 ? page : notes[n - n % 6],
        orderKey: `a${String(n).padStart(2, '0')}`,
        content: unitText(calendar, unit, n),
      })
      notes.push(id)
      if (n % 6 === 4) await makeTodo(repo, tx, id, n % 12 === 4 ? 'open' : 'done')
    }
    if (unit % 8 === 6) await tx.setProperty(notes[20], repo.propertySchemas.get(REVIEWED_ON)!, ago(calendar, unit)[1])
    return notes
  })
  if (hasCard(unit)) {
    await makeCard(repo, notes[CARD], ago(calendar, unit + 20), unit % 2 ? calendar.upcoming[unit % UPCOMING_IN_TEMPLATE] : ago(calendar, unit))
  }
  if (unit % 8 === 5) await discuss(repo, notes[2], unit === 5 ? ['Says who?', 'The source.', `See ((${notes[8]})).`] : ['Check this.'])
}

/** The pages every copy of the template repeats, the first one first. */
export const writeUnits = async (repo: Repo, calendar: Calendar, agent: string): Promise<string[]> => {
  const agentRepo = repo.withTxContext({contributorId: agent, contributorSource: 'agent'})
  const pages = await writeUnitPages(repo)
  for (const [unit, page] of pages.entries()) await writeUnit(byAgent(unit) ? agentRepo : repo, calendar, page, unit)
  return pages
}

// The interactive tutorial: six lessons that grow one reading list from plain
// lines into a live table. A step's text says what to do and why; its shortcut
// is never written in the text. `keys` names the action, and the step shows
// that action's live binding, so a rebind or a changed default can't make the
// tutorial wrong.
//
// `[[name]]` in a step's text mints a page called `name`, even inside
// backticks (see `outline.ts`), so syntax is shown unclosed: `[[`.

import type { SubtreeRow } from '@/data/api'
import { getBlockTypes, isCollapsedProp } from '@/data/properties'
import { OPEN_TODAY_ACTION_ID } from '@/plugins/daily-notes/actions.ts'
import { COMMAND_PALETTE_ACTION_ID } from '@/plugins/command-palette/context.ts'
import { TABLE_TYPE, queryProp, viewSortColumnProp } from '@/plugins/tables/schema'
import { TODO_TYPE } from '@/plugins/todo/schema'
import { ActionContextTypes, type ActionContextType } from '@/shortcuts/types.js'

/** The seeded line the first step asks the learner to replace. */
export const PLACEHOLDER_BOOK = 'A book you loved'
export const RATING = 'rating'

/** The practice blocks steps watch. */
export type Practice = 'readingList' | 'everyBook'

export interface StepKey {
  label: string
  context: ActionContextType
  action: string
}

export interface TutorialStep {
  text: string
  keys?: readonly StepKey[]
  /** Replaces `keys` where there is no keyboard. */
  touch?: string
  /** Whether the practice block's subtree (itself first, at depth 0, no
   *  property rows) shows the step was done. A step with none is ticked by hand. */
  check?: { watches: Practice; met: (rows: readonly SubtreeRow[]) => boolean }
}

export interface TutorialLesson {
  title: string
  /** The one thing to take away, said before the steps. */
  idea: string
  steps: readonly string[]
  practice?: Practice
}

const editing = (label: string, action: string): StepKey => ({label, context: ActionContextTypes.EDIT_MODE_CM, action})
const anywhere = (label: string, action: string): StepKey => ({label, context: ActionContextTypes.GLOBAL, action})

const books = (rows: readonly SubtreeRow[]) => rows.filter(row => row.depth === 1 && row.content.trim() !== '')
const tagged = (row: SubtreeRow) => getBlockTypes(row).some(type => type !== TODO_TYPE)
const rated = (row: SubtreeRow) => {
  const value = row.properties[RATING]
  return value !== undefined && value !== null && String(value).trim() !== ''
}

const onList = (met: (rows: readonly SubtreeRow[]) => boolean): TutorialStep['check'] => ({watches: 'readingList', met})

export const STEPS = {
  edit: {
    text: `Click “${PLACEHOLDER_BOOK}” in the list below and type a real title over it.`,
    check: onList(rows => books(rows).length > 0 && !rows.some(row => row.content.includes(PLACEHOLDER_BOOK))),
  },
  add: {
    text: 'With the cursor at the end of that line, start a new line and add another book. Do it once more.',
    keys: [editing('New line', 'split_block_cm')],
    check: onList(rows => books(rows).length >= 4),
  },
  nest: {
    text: 'Say why you liked one: start a new line under it, indent the line, and write a few words. It now belongs to that book and goes wherever the book goes.',
    keys: [editing('Indent', 'edit.cm.indent_block'), editing('Outdent', 'edit.cm.outdent_block')],
    touch: 'Use the indent button above the keyboard.',
    check: onList(rows => rows.some(row => row.depth >= 2 && row.content.trim() !== '')),
  },
  fold: {
    text: 'Fold that book: click the small arrow to the left of its bullet. Long notes stay readable because you only open what you need.',
    keys: [editing('Fold', 'collapse_block_cm'), editing('Unfold', 'expand_block_cm')],
    touch: 'Tap the small arrow.',
    check: onList(rows => rows.some(row => row.depth === 1 && row.properties[isCollapsedProp.name] === true)),
  },
  link: {
    text: 'Add an author to a book: at the end of its line type `by [[`, then the author\'s name, then two closing brackets.',
    check: onList(rows => rows.some(row => row.depth >= 1 && /\[\[[^[\]]+\]\]/.test(row.content))),
  },
  backlinks: {
    text: 'Click the author\'s name to open their page. You never wrote anything there, yet **Linked References** already shows your book. Then come back here and tick this box yourself.',
    keys: [editing('Stop editing', 'exit_edit_mode_cm'), anywhere('Back', 'navigate_back')],
    touch: 'The arrow at the top right of the page goes back.',
  },
  embed: {
    text: 'The list below isn\'t a copy. It is the same list as in lesson 1, shown in a second place (an **embed**). Change a word here, unfold lesson 1 to see it changed there too, then tick this box.',
  },
  type: {
    text: 'At the end of a book\'s line type `#book` and choose **Create type "book"**. You just made up your own kind of thing.',
    check: onList(rows => rows.some(row => row.depth >= 1 && tagged(row))),
  },
  typeAgain: {
    text: 'Tag a second book the same way. Now `#book` is in the menu.',
    check: onList(rows => rows.filter(row => row.depth >= 1 && tagged(row)).length >= 2),
  },
  rate: {
    text: `Give a book a rating: start a new line under it, indent it, type \`::${RATING}\`, choose **Create “${RATING}”**, and enter a number from 1 to 5. (It tucks itself away when you leave. That's fine, it comes back in the next lesson.)`,
    keys: [editing('New line', 'split_block_cm'), editing('Indent', 'edit.cm.indent_block')],
    touch: 'Use the indent button above the keyboard.',
    check: onList(rows => rows.some(rated)),
  },
  todo: {
    text: 'Types can also *do* something. Tag any line `#todo` and it grows a checkbox, like the steps you\'ve been ticking.',
    check: onList(rows => rows.some(row => row.depth >= 1 && getBlockTypes(row).includes(TODO_TYPE))),
  },
  table: {
    text: 'Click into “My reading list”, open the command palette, and run **Turn into table**.',
    keys: [anywhere('Command palette', COMMAND_PALETTE_ACTION_ID)],
    touch: 'The command palette is in the bar at the bottom of the screen.',
    check: onList(rows => rows.some(row => row.depth === 0 && getBlockTypes(row).includes(TABLE_TYPE))),
  },
  rateInTable: {
    text: `Rate another book right in the grid: double-click its empty **${RATING}** cell and type a number.`,
    check: onList(rows => rows.filter(rated).length >= 2),
  },
  sort: {
    text: `Click the **${RATING}** heading to sort by it.`,
    check: onList(rows => rows.some(row => row.properties[viewSortColumnProp.name] != null)),
  },
  query: {
    text: 'Turn “Every book I mention” below into a table too. Then click **+ Query** under it and type `#book`.',
    keys: [anywhere('Command palette', COMMAND_PALETTE_ACTION_ID)],
    touch: 'The command palette is in the bar at the bottom of the screen.',
    check: {
      watches: 'everyBook',
      met: rows => rows.some(row => row.depth === 0 && String(row.properties[queryProp.name] ?? '').includes('#')),
    },
  },
  capture: {
    text: 'Open today\'s daily note, the page you land on each day, and add a line like `Started Dune #book`. Come back: it is already in the table. Tick this box.',
    keys: [anywhere('Today', OPEN_TODAY_ACTION_ID), anywhere('Back', 'navigate_back')],
    touch: 'The calendar button in the bottom bar opens today.',
  },
  program: {
    text: 'A block can be a small program. Click **Run scripts** on the timer below, confirm, and start it. Then tick this box.',
  },
  theme: {
    text: 'Change how everything looks: open the command palette and run **Cycle through themes**. Everything the app can do is in that menu, so it\'s the thing to open when you wonder “can I…?”. Then tick this box.',
    keys: [anywhere('Command palette', COMMAND_PALETTE_ACTION_ID)],
    touch: 'The command palette is in the bar at the bottom of the screen.',
  },
} as const satisfies Record<string, TutorialStep>

export type StepId = keyof typeof STEPS

export const stepById = (id: string): TutorialStep | undefined =>
  Object.hasOwn(STEPS, id) ? STEPS[id as StepId] : undefined

interface LessonDefinition extends TutorialLesson { steps: readonly StepId[] }

export const LESSONS: readonly LessonDefinition[] = [
  {
    title: 'Lesson 1: Everything is a block',
    idea: 'Every line is a **block**: something you can edit, nest, fold, move, and point at. This tutorial is made of them too.',
    steps: ['edit', 'add', 'nest', 'fold'],
    practice: 'readingList',
  },
  {
    title: 'Lesson 2: Links gather your notes for you',
    idea: 'You don\'t have to decide where a note belongs. Mention a person, a project or an idea in double brackets, and its page collects every mention.',
    steps: ['link', 'backlinks', 'embed'],
    practice: 'readingList',
  },
  {
    title: 'Lesson 3: Say what things are',
    idea: 'A **type** like `#book` says what a block *is*. A **property** like `rating` says something about it. Plain notes become data, at the moment you want it and not before.',
    steps: ['type', 'typeAgain', 'rate', 'todo'],
    practice: 'readingList',
  },
  {
    title: 'Lesson 4: See the same notes as a table',
    idea: 'A table is another way to look at blocks you already have. Nothing is copied or converted, and **Show table as outline** turns it back.',
    steps: ['table', 'rateInTable', 'sort'],
    practice: 'readingList',
  },
  {
    title: 'Lesson 5: Write anywhere, find it here',
    idea: 'A table can also ask a question. Its rows then come from wherever you wrote them, so you can jot things down without filing them.',
    steps: ['query', 'capture'],
    practice: 'everyBook',
  },
  {
    title: 'Lesson 6: Make the app yours',
    idea: 'Almost everything here, from daily notes to the tables you just used, is an extension you can switch off, replace or add to. You can write one inside your notes, or ask an AI agent to.',
    steps: ['theme', 'program'],
  },
]

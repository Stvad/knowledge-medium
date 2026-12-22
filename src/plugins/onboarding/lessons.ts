// The interactive tutorial: six lessons that grow one reading list from plain
// lines into a live table. A step's text says what to do and why; its shortcut
// is never written in the text. `keys` names the action, and the step shows
// that action's live binding, so a rebind or a changed default can't make the
// tutorial wrong.
//
// `[[name]]` in a step's text mints a page called `name`, even inside
// backticks (see `outline.ts`), so syntax is shown unclosed: `[[`.

import type { SubtreeRow } from '@/data/api'
import { getBlockTypes, hasBlockType, isCollapsedProp } from '@/data/properties'
import { OPEN_TODAY_ACTION_ID } from '@/plugins/daily-notes/actions.ts'
import { COMMAND_PALETTE_ACTION_ID } from '@/plugins/command-palette/context.ts'
import { COLUMN_TYPE, TABLE_TYPE, VIEW_TYPE, queryProp, viewSortColumnProp } from '@/plugins/tables/schema'
import { TODO_TYPE } from '@/plugins/todo/schema'
import { ActionContextTypes, type ActionContextType } from '@/shortcuts/types.js'

export const RATING = 'rating'

/** The practice blocks steps watch. */
export type Practice = 'readingList' | 'everyBook'

export interface StepKey {
  label: string
  context: ActionContextType
  action: string
}

export interface StepCheck {
  watches: Practice
  /** Whether the practice block's subtree (itself first, at depth 0, no
   *  property rows) shows the step was done. */
  met: (rows: readonly SubtreeRow[]) => boolean
}

export interface TutorialStep {
  text: string
  keys?: readonly StepKey[]
  /** Replaces `keys` where there is no keyboard. */
  touch?: string
  /** A step with none is ticked by hand. */
  check?: StepCheck
}

const editing = (label: string, action: string): StepKey => ({label, context: ActionContextTypes.EDIT_MODE_CM, action})
/** Shows only with vim mode on, whose action this is: there a click focuses a
 *  line without editing it, and typed letters are commands. */
const vimEdit: StepKey = {label: 'Vim mode: edit the line first', context: ActionContextTypes.NORMAL_MODE, action: 'enter_edit_mode'}
const anywhere = (label: string, action: string): StepKey => ({label, context: ActionContextTypes.GLOBAL, action})

/** What the learner wrote below the practice block. A table keeps its view and
 *  columns there too, as typed blocks of its own. */
const written = (rows: readonly SubtreeRow[]) => rows.filter(row =>
  row.depth >= 1 && row.content.trim() !== '' && !hasBlockType(row, VIEW_TYPE) && !hasBlockType(row, COLUMN_TYPE))
const tagged = (row: SubtreeRow) => getBlockTypes(row).some(type => type !== TODO_TYPE)
const rated = (row: SubtreeRow) => {
  // A workspace may already have it under another casing; `::` then offers that one.
  const name = Object.keys(row.properties).find(key => key.toLowerCase() === RATING)
  const value = name && row.properties[name]
  return value !== undefined && value !== null && String(value).trim() !== ''
}

const onList = (met: StepCheck['met']): StepCheck => ({watches: 'readingList', met})

export const STEPS = {
  add: {
    text: 'In the list below, click just after “Emma”. Start a new line and type a book you like, then another one below it.',
    keys: [vimEdit, editing('New line', 'split_block_cm')],
    touch: 'The Enter key starts a new line.',
    check: onList(rows => written(rows).filter(row => row.depth === 1).length >= 4),
  },
  nest: {
    text: 'Say why you like one: start a new line under it, indent that line, and write a few words. It now belongs to the book and goes wherever the book goes.',
    keys: [editing('Indent', 'edit.cm.indent_block'), editing('Outdent', 'edit.cm.outdent_block')],
    touch: 'Indent is the second button in the row above the keyboard.',
    check: onList(rows => written(rows).some(row => row.depth >= 2)),
  },
  fold: {
    text: 'Fold that book away with the small arrow on its line. Click the arrow again whenever you want the note back.',
    keys: [editing('Fold', 'collapse_block_cm'), editing('Unfold', 'expand_block_cm')],
    touch: 'The arrow is at the right end of the line.',
    check: onList(rows => written(rows).some(row => row.depth === 1 && row.properties[isCollapsedProp.name] === true)),
  },
  link: {
    text: 'Add an author: at the end of a book\'s line type `by [[` and the author\'s name. The closing brackets appear by themselves. Then stop editing, and the name turns into a link.',
    keys: [vimEdit, editing('Stop editing', 'exit_edit_mode_cm')],
    touch: 'To stop editing, use the last button in the row above the keyboard.',
    // Long enough not to tick on the first letter of a name.
    check: onList(rows => written(rows).some(row => /\[\[[^[\]]{3,}\]\]/.test(row.content))),
  },
  backlinks: {
    text: 'Click the author\'s name to open their page. You never wrote anything there, yet **Linked References** already shows your book. Come back here and tick this box yourself.',
    keys: [anywhere('Back', 'navigate_back')],
    touch: 'The arrow at the top right of the page goes back.',
  },
  embed: {
    text: 'The list below isn\'t a copy. It is the very list from lesson 1, shown in a second place (an **embed**). Change a word here, unfold lesson 1 with its arrow to see the same change there, then tick this box.',
  },
  type: {
    text: 'At the end of a book\'s line type `#book`, and pick **Create type "book"** from the menu that appears. You just made up your own kind of thing.',
    keys: [vimEdit],
    check: onList(rows => written(rows).some(tagged)),
  },
  typeAgain: {
    text: 'Tag a second book. This time `#book` is already in the menu; pick it. (Without picking, it stays plain text.)',
    check: onList(rows => written(rows).filter(tagged).length >= 2),
  },
  rate: {
    text: `Rate one of them: click after the book's name, start a new line under it, indent it, type \`::${RATING}\` and pick **Create “${RATING}”** (or **${RATING}**, if it is already listed). Now type a number from 1 to 5. Once you edit another line, the rating tucks itself away. It isn't lost, and the next lesson brings it back.`,
    keys: [editing('New line', 'split_block_cm'), editing('Indent', 'edit.cm.indent_block')],
    touch: 'Indent is the second button in the row above the keyboard.',
    check: onList(rows => rows.some(rated)),
  },
  todo: {
    text: 'Some types *do* something. Type `#todo` at the end of a book in the list below, pick **Todo**, and the book gets a checkbox.',
    check: onList(rows => written(rows).some(row => hasBlockType(row, TODO_TYPE))),
  },
  table: {
    text: 'Open the menu on the bullet right beside the words “My reading list”, not the one further left (right-click it, or hold it on a touchscreen), and choose **Turn into table**. There are your ratings.',
    touch: 'Hold for a moment, then let go to see the menu.',
    check: onList(rows => rows.some(row => row.depth === 0 && hasBlockType(row, TABLE_TYPE))),
  },
  rateInTable: {
    text: `Rate another book right in the grid: double-click or double-tap its empty **${RATING}** cell and type a number.`,
    check: onList(rows => rows.filter(rated).length >= 2),
  },
  sort: {
    text: `Click the **${RATING}** heading to sort by it.`,
    check: onList(rows => rows.some(row => row.properties[viewSortColumnProp.name] != null)),
  },
  query: {
    text: 'Turn “Every book I mention” into a table from its bullet\'s menu, like before. That puts **+ Query** under it: click that, type `#book` with the `#`, and your books appear.',
    check: {
      watches: 'everyBook',
      met: rows => rows.some(row => row.depth === 0 && /#\w/.test(String(row.properties[queryProp.name] ?? ''))),
    },
  },
  capture: {
    text: 'Now open today\'s daily note, the page the app starts on. Add a line, “Started Dune”, and tag it `#book` from the menu. Come back: Dune is already in the table below. Tick this box when you see it.',
    keys: [anywhere('Today', OPEN_TODAY_ACTION_ID), anywhere('Back', 'navigate_back')],
    touch: 'The calendar button at the bottom opens today. The arrow at the top right goes back.',
  },
  theme: {
    text: 'Open the **command palette**, a searchable list of what you can do here. Type `theme` and run **Cycle through themes**, as often as you like. When you wonder “can I…?”, look here first. Then tick this box.',
    keys: [anywhere('Command palette', COMMAND_PALETTE_ACTION_ID)],
    touch: 'The command palette is the ⌘ button at the bottom right.',
  },
  program: {
    text: 'A block can hold a small program, like this timer. Because code in a note could do harm, the app warns you and asks before running any. This timer only counts down, so it is safe to say yes: click **Run scripts**, confirm, and start it. Then tick this box.',
  },
} as const satisfies Record<string, TutorialStep>

export type StepId = keyof typeof STEPS

export const stepById = (id: string): TutorialStep | undefined =>
  Object.hasOwn(STEPS, id) ? STEPS[id as StepId] : undefined

interface TutorialLesson {
  title: string
  /** The one thing to take away, said before the steps. */
  idea: string
  steps: readonly StepId[]
  practice?: Practice
}

export const LESSONS: readonly TutorialLesson[] = [
  {
    title: 'Lesson 1: Everything is a block',
    idea: 'Every line is a **block**: something you can edit, nest, fold, move, and point at. This tutorial is made of them too.',
    steps: ['add', 'nest', 'fold'],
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
    idea: 'A table is another way to look at blocks you already have. Nothing is copied, so the list in lesson 1 becomes a table too.',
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

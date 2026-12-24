// The interactive tutorial: five lessons everyone takes, then a menu of paths,
// one per thing people use the app for. A step's text says what to do and why;
// its shortcut is never written in the text. `keys` names the action, and the
// step shows that action's live binding, so a rebind or a changed default can't
// make the tutorial wrong.
//
// `[[name]]` in a step's text mints a page called `name`, even inside
// backticks (see `outline.ts`), so syntax is shown unclosed: `[[`.

import type { SubtreeRow } from '@/data/api'
import { getBlockTypes, hasBlockType, isCollapsedProp } from '@/data/properties'
import { HIGHLIGHT_READ_SELECTION_ACTION_ID, READ_SELECTION_CONTEXT } from '@/plugins/annotations/actions.ts'
import { OPEN_TODAY_ACTION_ID } from '@/plugins/daily-notes/actions.ts'
import { COMMAND_PALETTE_ACTION_ID } from '@/plugins/command-palette/context.ts'
import { MAP_TYPE } from '@/plugins/geo/blockTypes'
import { QUICK_FIND_ACTION_ID } from '@/plugins/quick-find/toggleStore.ts'
import { SRS_SM25_TYPE } from '@/plugins/srs-rescheduling/schema'
import { COLUMN_TYPE, TABLE_TYPE, VIEW_TYPE, queryProp, viewSortColumnProp } from '@/plugins/tables/schema'
import { TODO_TYPE } from '@/plugins/todo/schema'
import { TS_RE } from '@/plugins/video-player/remark-timestamps.ts'
import { parseLiteralDailyPageTitle } from '@/utils/relativeDate'
import { ActionContextTypes, type ActionContextType } from '@/shortcuts/types.js'

export const RATING = 'rating'

/** The practice blocks steps watch. */
export type Practice = 'readingList' | 'thisWeek' | 'everyBook' | 'study' | 'trip'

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

const BLOCK_REF = /(?<!!)\(\([0-9a-f-]{36}\)\)/
const EMBED = /!\(\([0-9a-f-]{36}\)\)/
const linkedNames = (row: SubtreeRow) => [...row.content.matchAll(/\[\[([^[\]]+)\]\]/g)].map(match => match[1])
const isDay = (name: string) => parseLiteralDailyPageTitle(name) !== null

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
    text: 'Fold that book away with the small arrow beside it, which shows when you point at the line. Click the arrow again whenever you want the note back.',
    keys: [editing('Fold', 'collapse_block_cm'), editing('Unfold', 'expand_block_cm')],
    touch: 'On a phone the arrow is at the right end of the line.',
    check: onList(rows => written(rows).some(row => row.depth === 1 && row.properties[isCollapsedProp.name] === true)),
  },
  link: {
    text: 'Add an author: at the end of a book\'s line type `by [[` and the author\'s name, and pick **Create page** from the menu that appears. Then stop editing, and the name turns into a link.',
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
  ref: {
    text: 'In “This week” below, click just after “Start reading”. Type a space, `((` and the first few letters of a word in one of your book titles (not “The”), and pick the book from the menu. Then stop editing: the book\'s own line shows up in yours.',
    keys: [vimEdit, editing('Stop editing', 'exit_edit_mode_cm')],
    touch: 'The row above the keyboard has a button for the two round brackets. Its last button stops editing.',
    check: {watches: 'thisWeek', met: rows => written(rows).some(row => BLOCK_REF.test(row.content))},
  },
  follow: {
    text: 'Click the book\'s name in that line. You land on the book itself, with everything you noted under it, and **Linked References** shows it is in your week. Come back and tick this box yourself.',
    keys: [anywhere('Back', 'navigate_back')],
    touch: 'The arrow at the top right of the page goes back.',
  },
  embed: {
    text: 'Now bring in a whole book, notes and all. Start a new line below, type `!((`, which is the same with an exclamation mark in front, and pick the book you wrote a note under in lesson 1. Unfold it: the note is here too. This is an **embed**, and it isn\'t a copy: change a word in it and the book changes everywhere.',
    keys: [vimEdit, editing('New line', 'split_block_cm')],
    check: {watches: 'thisWeek', met: rows => written(rows).some(row => EMBED.test(row.content))},
  },
  todo: {
    text: 'Click at the end of a book in the list below, type `#todo`, and pick **Todo** from the menu that appears. The line gets a checkbox: it now *is* a to-do. (Without picking, it stays plain text.)',
    keys: [vimEdit],
    check: onList(rows => written(rows).some(row => hasBlockType(row, TODO_TYPE))),
  },
  type: {
    text: 'At the end of a book\'s line type `#book`, and pick **Create type "book"** from the menu that appears. You just made up your own kind of thing, and it works the same way as the ones that came with the app.',
    keys: [vimEdit],
    check: onList(rows => written(rows).some(tagged)),
  },
  rate: {
    text: `Rate that book: click at the very end of its line, start a new line under it, indent it, type \`::${RATING}\` and pick **Create “${RATING}”** (or **${RATING}**, if it is already listed). Now type a number from 1 to 5. The rating belongs to the book, and it is a line you can edit like any other.`,
    keys: [vimEdit, editing('New line', 'split_block_cm'), editing('Indent', 'edit.cm.indent_block')],
    touch: 'Indent is the second button in the row above the keyboard.',
    check: onList(rows => written(rows).some(rated)),
  },
  daily: {
    text: 'Open today\'s daily note, the page the app starts on. Write a line that mentions your author from lesson 2: `[[`, the name, and pick it. Stop editing and click the name: the new line has joined your book under **Linked References**. Come back here and tick this box.',
    keys: [anywhere('Today', OPEN_TODAY_ACTION_ID), anywhere('Back', 'navigate_back')],
    touch: 'The calendar button (at the bottom on a phone) opens today. The arrow at the top right goes back.',
  },
  search: {
    text: 'Open **search** and type a few letters of one of your books. It looks through every page and every line, and offers to create a page when there is none by that name. Pick the book or close the search, then tick this box.',
    keys: [anywhere('Search', QUICK_FIND_ACTION_ID)],
    touch: 'Search is the magnifier (at the bottom on a phone).',
  },
  theme: {
    text: 'Open the **command palette**, a searchable list of what you can do here. Type `theme` and run **Cycle through themes**, as often as you like. When you wonder “can I…?”, look here first. Then tick this box.',
    keys: [anywhere('Command palette', COMMAND_PALETTE_ACTION_ID)],
    touch: 'The command palette is the ⌘ button (at the bottom right on a phone).',
  },
  table: {
    text: 'Open the menu on the bullet right beside the words “My reading list”, not the one further left (right-click it, or hold it on a touchscreen), and choose **Turn into table**. Your ratings become a column.',
    touch: 'Hold for a moment, then let go to see the menu.',
    check: onList(rows => rows.some(row => row.depth === 0 && hasBlockType(row, TABLE_TYPE))),
  },
  rateInTable: {
    text: `Rate another book right in the grid: double-click or double-tap its empty **${RATING}** cell and type a number.`,
    check: onList(rows => written(rows).filter(rated).length >= 2),
  },
  sort: {
    text: `Click the **${RATING}** heading to sort by it.`,
    check: onList(rows => rows.some(row => row.properties[viewSortColumnProp.name] != null)),
  },
  query: {
    text: 'Right below this step is a line that says “Every book I mention”. Turn that line into a table from its own bullet, like before. That puts **+ Query** under it: click that, type `#book` with the `#`, and the books you tagged appear.',
    check: {
      watches: 'everyBook',
      met: rows => rows.some(row => row.depth === 0 && /#\w/.test(String(row.properties[queryProp.name] ?? ''))),
    },
  },
  capture: {
    text: 'Now open today\'s daily note, the page the app starts on. Add a line, “Started Dune”, and tag it `#book` from the menu. Come back: Dune is already in the table above. Tick this box when you see it.',
    keys: [anywhere('Today', OPEN_TODAY_ACTION_ID), anywhere('Back', 'navigate_back')],
    touch: 'The calendar button (at the bottom on a phone) opens today. The arrow at the top right goes back.',
  },
  highlight: {
    text: 'Drag over a few words of the line about octopuses below to select them, then highlight them. Click the small marker at the end of the line, then **Reply**, to write down why they matter: comments stay beside the text and leave it alone. Then tick this box.',
    keys: [{label: 'Highlight', context: READ_SELECTION_CONTEXT, action: HIGHLIGHT_READ_SELECTION_ACTION_ID}],
    touch: 'On a touchscreen: tap the line, select some words, and use the speech-bubble button in the row above the keyboard. Write your comment there.',
  },
  videoNote: {
    text: 'Under the video below is a note, “The bunny wakes up at”. Finish it with a time, like `0:30`. Then stop editing and click the time: the video jumps there.',
    keys: [vimEdit, editing('Stop editing', 'exit_edit_mode_cm')],
    touch: 'To stop editing, use the last button in the row above the keyboard.',
    // The video's own URL is not a note.
    check: {watches: 'study', met: rows => written(rows).some(row => !row.content.startsWith('http') && row.content.match(TS_RE) !== null)},
  },
  card: {
    text: 'Any line can be a flashcard, with the answer under it. Click into the question about whales and grade how well you knew it, say **Good**. A message says when it will be back. On that day it is waiting in today\'s daily note.',
    keys: [vimEdit, editing('Good', 'edit.cm.srs.reschedule.good'), editing('Again', 'edit.cm.srs.reschedule.again')],
    touch: 'Instead of clicking, swipe the question to the left. The check mark is Good.',
    check: {watches: 'study', met: rows => written(rows).some(row => hasBlockType(row, SRS_SM25_TYPE))},
  },
  place: {
    text: 'Start a new line under “See the sights” below. Type `@@eiffel` and pick the Eiffel Tower, or try any other place you like. The app looks places up and remembers where they are.',
    keys: [vimEdit, editing('New line', 'split_block_cm')],
    check: {
      watches: 'trip',
      // Any link but a day: a row doesn't say whether its target is a place.
      met: rows => written(rows).some(row => BLOCK_REF.test(row.content) || linkedNames(row).some(name => !isDay(name))),
    },
  },
  map: {
    text: 'Type `#map` at the end of “A weekend in Paris” and pick **Map**. Every place mentioned anywhere under that line is now a pin.',
    keys: [vimEdit],
    check: {watches: 'trip', met: rows => rows.some(row => row.depth === 0 && hasBlockType(row, MAP_TYPE))},
  },
  date: {
    text: 'Give “Book the train” a checkbox with `#todo`, then a day: at the end of the same line type `[[friday` and pick the date.',
    keys: [vimEdit],
    check: {watches: 'trip', met: rows => written(rows).some(row => hasBlockType(row, TODO_TYPE) && linkedNames(row).some(isDay))},
  },
  day: {
    text: 'Click the date. Every day has a page, and this one already lists the train among its references, so on Friday it will be there when you open the app. Come back and tick this box.',
    keys: [anywhere('Back', 'navigate_back')],
    touch: 'The arrow at the top right of the page goes back.',
  },
  program: {
    text: 'A block can hold a small program, like this timer. Because code in a note could do harm, the app warns you and asks before running any. This timer only counts down, so it is safe to say yes: click **Run scripts**, confirm, and start it. Then tick this box.',
  },
  extension: {
    text: 'Open the command palette and run **Manage extensions**. This is every part of the app, each with its own switch. Scroll to the very end for **Emoji reactions**, a small example that came with this workspace, and switch it on. It asks first, because an extension can read your notes; this one is safe. Then hold `Alt` (`Option` on a Mac), click any line, and tick this box.',
    keys: [anywhere('Command palette', COMMAND_PALETTE_ACTION_ID)],
    touch: 'The command palette is the ⌘ button (at the bottom right on a phone). Reacting needs a mouse, so on a phone just look around.',
  },
  agent: {
    text: 'An AI agent such as Claude Code can read and write these notes with you. It needs a computer and a terminal: open the handbook below, unfold **Agents**, and follow the first steps. Then give it the request below, with your own words in the gap. Tick this box when you have tried it, or when you have decided it isn\'t for you.',
  },
} as const satisfies Record<string, TutorialStep>

export type StepId = keyof typeof STEPS

export const stepById = (id: string): TutorialStep | undefined =>
  Object.hasOwn(STEPS, id) ? STEPS[id as StepId] : undefined

export interface TutorialLesson {
  title: string
  /** The one thing to take away, said before the steps. */
  idea: string
  /** Steps, with the block they are done on after them. */
  body: ReadonlyArray<StepId | {practice: Practice}>
}

/** What everyone needs, in order: each builds on the ones before. */
export const LESSONS: readonly TutorialLesson[] = [
  {
    title: 'Lesson 1: Everything is a block',
    idea: 'Every line is a **block**: something you can edit, nest, fold, move, and point at. This tutorial is made of them too.',
    body: ['add', 'nest', 'fold', {practice: 'readingList'}],
  },
  {
    title: 'Lesson 2: Links gather your notes for you',
    idea: 'You don\'t have to decide where a note belongs. Mention a person, a project or an idea in double brackets, and its page collects every mention. (The list below is the one from lesson 1, shown here too. Lesson 3 is about how.)',
    body: ['link', 'backlinks', {practice: 'readingList'}],
  },
  {
    title: 'Lesson 3: Point at any line',
    idea: 'A page link points at a name. A **block reference** points at one exact line, wherever it is, and always shows what that line says now. So you write a thing once and use it in many places.',
    body: ['ref', 'follow', 'embed', {practice: 'thisWeek'}],
  },
  {
    title: 'Lesson 4: Say what things are',
    idea: 'A **type** like `#todo` says what a block *is*. A **property** like `rating` says something about it. Plain notes become data, at the moment you want it and not before.',
    body: ['todo', 'type', 'rate', {practice: 'readingList'}],
  },
  {
    title: 'Lesson 5: Write it down now, find it later',
    idea: 'Don\'t stop to think where a note goes. Put it on today\'s page and link what it is about; links and search bring it back.',
    body: ['daily', 'search', 'theme'],
  },
]

export const PATHS_TITLE = 'What do you want to use this for?'

/** Optional, in any order. The first needs what the lessons put on the reading
 *  list; the others need nothing from them. */
export const PATHS: readonly TutorialLesson[] = [
  {
    title: 'Keep track of things: books, recipes, people (tables)',
    idea: 'A table is another way to look at blocks you already have, so your list from the lessons becomes one too. A table can also ask a question, and collect its rows from wherever you wrote them.',
    body: ['table', 'rateInTable', 'sort', {practice: 'readingList'}, 'query', {practice: 'everyBook'}, 'capture'],
  },
  {
    title: 'Read and study (highlights, video notes, flashcards)',
    idea: 'Notes about something can live right on it: on a few words, or on a moment in a video. What you want to remember comes back by itself.',
    body: ['highlight', 'videoNote', 'card', {practice: 'study'}],
  },
  {
    title: 'Plan a trip or a project (places, a map, dates)',
    idea: 'Places and days are things you can link to, like people. So a plan written as plain lines can draw its own map and remind you on the right day.',
    body: ['place', 'map', 'date', 'day', {practice: 'trip'}],
  },
  {
    title: 'Make it your own (small programs, extensions, AI agents)',
    idea: 'Almost everything here, from daily notes to flashcards, is an extension you can switch off, replace or add to. You can write one inside your notes, or ask an AI agent to.',
    body: ['program', 'extension', 'agent'],
  },
]

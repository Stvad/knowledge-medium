// What onboarding seeds, as data: the interactive tutorial (built from
// `lessons.ts`), the handbook, and the example-extensions page. `seedTutorial`
// walks the returned forest and writes one block per node. How the handbook
// names keys, and the accuracy rule for those strings, is `keys.ts`.
//
// `[[name]]` in a node's content mints a page called `name` when the seed
// commits, even inside backticks (the reference parser does not skip code
// spans), so every closed wiki link here must name a page that should
// exist. HTML documents are exempt: their content is not parsed.

import { v4 as uuidv4 } from 'uuid'
import {
  extensionDescriptionProp,
  extensionNameProp,
  isCollapsedProp,
} from '@/data/properties'
import { EXTENSION_TYPE, HTML_DOCUMENT_TYPE } from '@/data/blockTypes'
import { exampleExtensions } from '@/extensions/exampleExtensions.js'
import { TODO_TYPE } from '@/plugins/todo/schema'
import { CHAR_COUNTER_TYPE, WORD_COUNTER_TYPE } from '@/plugins/character-counter/blockType'
import { SRS_SM25_TYPE } from '@/plugins/srs-rescheduling/schema'
import { MAP_TYPE, PLACE_TYPE } from '@/plugins/geo/blockTypes'
import { keys, sharedKeys, vimKeys } from './keys'
import { LESSONS, PATHS, PATHS_TITLE, STEPS, type Practice, type StepId, type TutorialLesson } from './lessons'
import { LESSON_TYPE, PRACTICE_TYPE, practiceProp, STEP_TYPE, stepIdProp } from './schema'
import { cheatSheetDocument } from './documents/cheatSheet'
import blockAnatomyDocument from './documents/blockAnatomy.html?raw'
import linkClicksDocument from './documents/linkClicks.html?raw'
import focusTimerDocument from './documents/focusTimer.html?raw'

/** A comment thread the seed starts on its node once the pages are committed:
 *  on `quote`, which must occur in the node's content as plain text. With a
 *  `replacement` it is an edit suggestion. */
export interface TutorialThread {
  quote: string
  comment?: string
  replacement?: string
}

export type TutorialNode = {
  /** Pre-allocated block id. When omitted the seeder generates a UUID.
   *  Used by ref / embed demos so a later bullet can embed
   *  `((<id>))` / `!((<id>))` pointing at this block by id. */
  id?: string
  content: string
  /** Property overrides set directly on the row at create time. */
  properties?: Record<string, unknown>
  /** Tagged in order. */
  types?: readonly string[]
  /** Initial values for the properties of the last type in `types`. */
  typeProperties?: Record<string, unknown>
  thread?: TutorialThread
  children?: TutorialNode[]
}

export const TUTORIAL_TITLE = 'Interactive tutorial'
export const HANDBOOK_TITLE = 'Knowledge Medium handbook'
export const EXAMPLE_EXTENSIONS_TITLE = 'Example extensions'

const markdownTable = (header: readonly [string, string], rows: ReadonlyArray<readonly [string, string]>): string =>
  [`| ${header[0]} | ${header[1]} |`, '| --- | --- |', ...rows.map(([a, b]) => `| ${a} | ${b} |`)].join('\n')

const htmlDocument = (source: string): TutorialNode => ({ content: source, types: [HTML_DOCUMENT_TYPE] })

const stepNode = (id: StepId): TutorialNode => ({
  content: STEPS[id].text,
  types: [TODO_TYPE, STEP_TYPE],
  typeProperties: {[stepIdProp.name]: id},
})

/** What the learner works on, per practice block. */
const PRACTICE_NODES: Record<Practice, TutorialNode> = {
  readingList: {content: 'My reading list', children: [{content: 'The Hobbit'}, {content: 'Emma'}]},
  thisWeek: {content: 'This week', children: [{content: 'Start reading'}]},
  everyBook: {content: 'Every book I mention'},
  study: {content: 'Things to study', children: [
    {content: 'An octopus has three hearts and blue blood, and most of its nerve cells are in its arms.'},
    {content: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ', children: [{content: 'The bunny wakes up at'}]},
    {content: 'What do blue whales eat?', children: [{content: 'Krill, up to four tonnes a day'}]},
  ]},
  trip: {content: 'A weekend in Paris', children: [{content: 'See the sights'}, {content: 'Book the train'}]},
}

/** What a step uses that isn't a practice block, shown right after it. */
const STEP_MATERIAL: Partial<Record<StepId, readonly TutorialNode[]>> = {
  program: [htmlDocument(focusTimerDocument)],
  agent: [
    {content: `[[${HANDBOOK_TITLE}]]`},
    {content: 'Read the page “Interactive tutorial” in my Knowledge Medium workspace. I want to use Knowledge Medium for … . Write me a new page that walks me through that in my own notes: a few short lessons, one to-do per step, and each step something I do, not something I read.'},
  ],
}

/** The tutorial page's children. The first lesson that uses a practice block
 *  holds it; later ones embed it, so the learner keeps working on one list. */
export const tutorialOutline = (): TutorialNode[] => {
  const placed = new Map<Practice, string>()
  const practiceNode = (practice: Practice): TutorialNode => {
    const placedId = placed.get(practice)
    if (placedId) return {content: `!((${placedId}))`}
    const id = uuidv4()
    placed.set(practice, id)
    return {...PRACTICE_NODES[practice], id, types: [PRACTICE_TYPE], typeProperties: {[practiceProp.name]: practice}}
  }
  const lessonNode = (lesson: TutorialLesson, folded: boolean): TutorialNode => ({
    content: lesson.title,
    types: [LESSON_TYPE],
    ...(folded ? {properties: {[isCollapsedProp.name]: true}} : {}),
    children: [
      {content: lesson.idea},
      ...lesson.body.flatMap(part =>
        typeof part === 'string' ? [stepNode(part), ...(STEP_MATERIAL[part] ?? [])] : [practiceNode(part.practice)]),
    ],
  })

  return [
    {content: 'Five short lessons on the ideas everything else is built from, then pick what you want to use it for. **Do each step and its box ticks itself**; a few ask you to tick them. Nothing here can break: it is all ordinary text, and undo works everywhere.'},
    ...LESSONS.map((lesson, index) => lessonNode(lesson, index > 0)),
    {
      content: PATHS_TITLE,
      children: [
        {content: 'All optional, in any order: open the ones that sound useful. The first goes on with your reading list; the others stand on their own.'},
        ...PATHS.map(path => lessonNode(path, true)),
      ],
    },
    topic('Where next', [
      'Start writing. Today\'s daily note is the easiest place: put anything there, link and tag as you go, and let the pages fill themselves.',
      'Want a page for something? Open search (the magnifier) and type its name. It finds the page, or offers to create it.',
      `[[${HANDBOOK_TITLE}]] explains everything, from comments and panels to vim keys, encryption, and AI agents that work in your notes. Its cheat sheet has the shortcuts.`,
      'Stuck? **Help** (or the **?**) at the top right lists every key and gesture that works where you are.',
      'Done with this page? Delete it. Your reading list lives in lesson 1 and would go with it: to keep it, right-click its bullet there and choose **Move to…** first.',
    ]),
  ]
}

/** The handbook page's children: one folded topic per area, below the two
 *  things worth seeing at once. */
export const handbookOutline = (): TutorialNode[] => {
  // The block-ref / embed demo target, which the demo bullets point at by id.
  const refDemoTargetId = uuidv4()

  return [
    {content: `Everything the app does, by topic. Open a topic with the arrow beside it. New here? [[${TUTORIAL_TITLE}]] is the quicker way in.`},
    {content: 'Shortcuts are written for a Mac: on Linux and Windows, read `Cmd` as `Ctrl`. Chords written with `Ctrl` are `Ctrl` everywhere. They describe the default setup; **Vim mode** below has its own.'},
    htmlDocument(blockAnatomyDocument),
    {content: 'Cheat sheet', children: [htmlDocument(cheatSheetDocument('default'))]},

    topic('Write', [
      `Edit a block: ${keys.edit}.`,
      `New block: ${keys.newBelow}`,
      '`Tab` indents a block under the one above it; `Shift+Tab` outdents.',
      {
        content: 'Blocks take Markdown. Some of what renders:',
        children: [{
          content: markdownTable(['You type', 'You get'], [
            ['`**bold**`', '**bold**'],
            ['`*italic*`', '*italic*'],
            ['`~~struck~~`', '~~struck~~'],
            ['`` `code` ``', '`code`'],
            ['`[text](https://example.com)`', '[text](https://example.com)'],
            ['`- item` at the start of a line', 'a list inside the block'],
          ]),
        }],
      },
      `Link the text you've selected while editing: ${sharedKeys.createLink} wraps it as \`[text]()\` with the caret ready for the address.`,
      'The table above is plain Markdown too: pipes between cells, a `| --- |` row under the header. Wide tables scroll sideways inside their block.',
    ]),

    topic('Organize', [
      {
        content: `Fold a block's children: ${keys.fold}. Try it here.`,
        children: [
          { content: "I'll vanish when my parent is folded. Unfold it to bring me back." },
          { content: 'A folded parent shows a halo around its bullet so you can spot it from a distance.' },
        ],
      },
      `Move a block one step up / down through the outline (it keeps its depth, hopping into the neighbouring parent at an edge): ${keys.moveBlock}.`,
      'Or drag a block by its bullet and drop it anywhere. A line shows where it will land, and where the line starts shows the depth: further right nests it under the block above. `Esc` cancels mid-drag, and one undo puts it back. On touch, hold the bullet for half a second, then drag.',
      `Delete a block: ${keys.delete}. Deleting 20 or more blocks at once asks first. Nested blocks count, and a property's field row counts when you select it directly.`,
      `Undo: ${keys.undo}. Redo: ${keys.redo}.`,
    ]),

    topic('Select many blocks', [
      `${keys.startSelect}.`,
      'With the mouse: `Shift`+click a block to extend the selection to it, `Cmd`+click to add or remove a single block.',
      'Once a selection exists, the block keys act on all of it — vim or not: `Tab` / `Shift+Tab` indent, `z` folds, `t` cycles which properties show in the outline, `y` (or `Cmd+C`) copies, `d` (or `Cmd+X`) cuts, `Delete` (or `Backspace`) deletes, `p` / `Shift+P` paste after / before, and `Cmd+Shift+↑` / `Cmd+Shift+↓` move the whole selection. Dragging any selected bullet moves them all.',
      `Cut moves blocks rather than deleting them: ${keys.cut}. The blocks stay where they are, dimmed, until you paste — then they move there. They are the same blocks, so every reference to them keeps working. Copy something else meanwhile and nothing moves; undo before your next edit takes the cut back.`,
      `Paste: ${keys.paste}.`,
      'Send blocks somewhere else entirely: run **Move selected blocks to…** from the command palette while a selection is active, or right-click any bullet → **Move to…** for the single-block version. A destination picker opens; the whole move is one undo step.',
      'Press `Esc` to clear the selection.',
    ]),

    topic('Links & references', [
      'Text wrapped in double square brackets links to the page of that name, creating it if it doesn\'t exist. Try this one: [[Example extensions]] is a page of small programs you can switch on.',
      'Typing `[[` opens page autocomplete. Matching is forgiving — word-prefix chains like `[[meetnotes` find "Meeting Notes" — and a candidate with a distinguishing type (beyond plain page) shows it beside the name.',
      'A page is a block like any other, so pages nest too. Its bullet is drawn as a **ring**, so you can spot one anywhere in the outline.',
      {
        content: 'Block refs and embeds — wiki links point at a *page* (resolved by name). A block ref `((block-id))` points at one specific block anywhere in your workspace; an embed `!((block-id))` renders the target block inline instead of as a link.',
        children: [
          {
            id: refDemoTargetId,
            content: `👋 I am the demo target. Copy a ref or embed to me (${keys.refDemoCopy}), then paste in a new bullet to see the result.`,
            children: [
              { content: "I'm a child of the demo target. Embeds bring children along — so the bare-embed bullet further down will render me too." },
            ],
          },
          {
            content: `Demo ref → ((${refDemoTargetId})) — clicking this link navigates to the demo target above.`,
          },
          {
            content: 'The bullet below this one is a bare embed (`!((<id>))` on its own line, nothing else). It renders the demo target inline — and notice the child of the demo target comes along too:',
          },
          {
            content: `!((${refDemoTargetId}))`,
          },
        ],
      },
      'Links work both ways. Open a page (or zoom into any block) and a **Linked References** section below it lists every block elsewhere that links there — so a page gathers context from everywhere it\'s mentioned, without you maintaining it.',
      'Out in the outline, a block that others link *to* shows a grey count at its right edge; click it to unfold those references right there, without navigating away. (The block you\'ve zoomed into gets the full Linked References section instead.)',
      'Linked References can be **Flat** (one list) or **Grouped** (by the page each one lives on, or a type or property they share); daily notes default to Grouped. The funnel icon in its header filters them by page, daily note or property value.',
      'See it live: open [[Example extensions]] and scroll to its **Linked References** — this handbook links there from several blocks, so they all show up.',
    ]),

    topic('Find your way', [
      `Between blocks: ${keys.move}.`,
      `Zoom into a block (make it the root of the view): ${sharedKeys.zoomIn}. Zoom back out: ${sharedKeys.zoomOut}. These chords fire while you're editing; clicking a block's bullet zooms into it from anywhere (or right-click it → **Zoom In**).`,
      `Back / forward through where you've been: ${sharedKeys.back}.`,
      `Find or create any page: ${sharedKeys.quickFind}. Type to filter — block results show where they live, typed results their type, and \`Enter\` on a missing name creates the page, ready to type on. (On an empty page you reach by a link, click **Start writing…**.) Date phrases work too: \`tomorrow\` or \`last friday\` jumps to that daily note.`,
      {
        content: 'Search syntax — quick find matches page names first, then block text (from 3 characters):',
        properties: { [isCollapsedProp.name]: true },
        children: [
          {
            content: markdownTable(['Type', 'To find blocks with'], [
              ['`project notes`', 'both words, in any order'],
              ['`"project notes"`', 'that exact phrase'],
              ['`project OR meeting`', 'either word (uppercase `OR`)'],
              ['`project -archived`', '"project" but not "archived"'],
              ['`-archived` on its own', 'the literal text `-archived`'],
              ['`2024-01`, `foo/bar`', 'those characters, as typed'],
            ]),
          },
          { content: `For a workspace-wide text sweep, open **Find and replace**: ${sharedKeys.findReplace}.` },
        ],
      },
      `Command palette: ${sharedKeys.commandPalette}. **Every** action available right now is searchable here with its key shown — use it when you forget a shortcut, or to find actions that have no default key.`,
      `**Shortcuts & gestures** (the **Help** button, or ${sharedKeys.help}) shows everything you can press right now, how link clicks work, and an **Open tutorial** link. Press any chord while it's open to see what it would run — and rebind it from there.`,
      'The **left sidebar** (panel icon in the header; first button in the bottom nav on a phone) keeps your anchors in reach: **Jump to…** and **Today** controls, the workspace switcher, and a **Shortcuts** section you curate — it starts with [[Journal]].',
      'What did I touch recently? The clock icon in the header (or **Open Recents** in the command palette) opens [[Recents]], a feed of recently edited blocks grouped into activity entries.',
    ]),

    topic('Panels', [
      'Panels sit side by side. Each has its own focused block, zoom level and edit state — opening something in a new panel means you keep what you were looking at.',
      htmlDocument(linkClicksDocument),
      `Try those on this link → [[Example extensions]]. Right-clicking a link offers the same choices as a menu. In quick find (${sharedKeys.quickFind}) the modifiers apply to \`Enter\`: \`Shift+Alt+Enter\` opens a new panel, \`Shift+Enter\` the sidebar stack.`,
      `Open the focused block in the sidebar stack: ${sharedKeys.openInPanel}. Close the current panel: ${sharedKeys.closePanel} — or its close button, since a Linux/Windows browser tab may keep that chord for itself. These chords fire while you're editing a block.`,
      `Need the whole window for one panel? With more than one panel open, the maximize button in the panel's corner — or ${sharedKeys.maximizePanel} (while editing) — toggles maximize. The other panels are kept and come back when you toggle again; browser Back (\`Cmd+[\`) also steps out of it.`,
      'Resize columns by dragging the divider between two of them; double-click a divider to even them out.',
      `Move between panels: ${keys.panelHop}.`,
    ]),

    topic('Daily notes', [
      `Open today's daily note: ${sharedKeys.today}. It's also where the app opens.`,
      `Step through daily notes: ${sharedKeys.prevNextDay} (previous / next). A zoomed-in daily note also shows ‹ / › arrows beside its title that step just that panel through the days.`,
      `Capture a thought without losing your place: ${sharedKeys.newDailyBlock} (**New daily block**) adds a block to today's note and opens it in the sidebar stack, ready to type.`,
      'Jump to any date with the calendar button in the header, or type a phrase like `next monday` into quick find.',
      'Every daily note is filed under the [[Journal]] page — open it for a reverse-chronological list of them all.',
      keys.dateScrub,
    ]),

    topic('Comments & suggestions', [
      'Comment on a whole block, or on a few words of it. Threads live beside the text, so the block stays as you wrote it, and a thread is made of ordinary blocks you can edit and link to.',
      {
        content: 'Demo: the highlighted words in this block carry a comment thread. Click the amber pill at the right of the block to open it, then reply to it or resolve it.',
        thread: {
          quote: 'the highlighted words',
          comment: 'This is the thread\'s first comment. Comments are blocks: edit this one, **Reply** to answer it, or **Resolve** to close the thread.',
        },
      },
      `Comment on a block: ${keys.commentOnBlock}.`,
      `Comment on part of a block: select the words — while editing, or in the rendered text — and press ${sharedKeys.comment}. Right-click a selection in rendered text for the same choices as a menu: **Comment**, **Highlight**, **Suggest edit** and **Copy reference**.`,
      `Highlight without commenting: select the text and press ${sharedKeys.highlight}.`,
      {
        content: 'Demo: a suggestion proposes an edit without making it. This block has one that fixes the typo in recieve — open its pill and press Accept.',
        thread: { quote: 'recieve', replacement: 'receive' },
      },
      `Suggest an edit: select the text, press ${sharedKeys.suggest}, type the replacement (and why, if you like), then **Suggest**. Anyone reading it can **Accept**, which edits the block in one undo step, or **Reject**.`,
      'Quote part of a block somewhere else: right-click selected rendered text → **Copy reference** (while editing: **Copy reference to selection** in the command palette), then paste. It shows as the quoted words, linked to their source, and the thread lists every place it is **Quoted in**.',
      `Read threads inline — click a block's pill, or press ${keys.toggleThreads} — or in the margin: run **Toggle comments margin** from the command palette (or click **Show in margin** under a thread) to see every thread beside the text, on a wide enough panel. Drag the margin's edge to resize it.`,
      'Tidy up a discussion from a comment\'s own buttons: **Own thread** splits it off from the thread it is in, and **Retarget comment** moves it to another block. A live copy stays where it was.',
      'Threads are kept as blocks on the **Comments (km)** page.',
    ]),

    topic('Typed blocks — behaviour from a tag', [
      'Beyond identity, a type can attach *behaviour* to a block. Tag a block by typing `#` in its text (see **Properties & types**), or via the `types` property. A few types that ship by default:',
      {
        content: "**Todo** — `#todo` adds a checkbox to the block; click it to toggle done (done items strike through). While editing, `Cmd+Enter` cycles the state; on a phone, swiping the block right does it.",
        children: [
          { content: 'Buy milk — tick the checkbox to mark me done.', types: [TODO_TYPE] },
        ],
      },
      {
        content: "**Video** — paste a video URL (YouTube, Vimeo, and more) as a block's content and it renders an inline player — no type needed. Switch the player to its **notes view** (the notes icon on the player) to jot notes beside the video; `1:23`-style timestamps you type there become clickable seeks. The block below is a live demo — open its notes view and try the timestamps in the note beside it:",
        children: [
          {
            content: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ',
            children: [
              { content: 'Notes sit beside the player. Click 0:10 to jump there, or 1:00 for later — each timestamp is a seek link.' },
            ],
          },
        ],
      },
      {
        content: '**Counters** — type `char-counter` shows a live character count on the block, with an optional limit (visual only: it never blocks typing). Type `word-counter` counts the words in the block and everything nested under it.',
        children: [
          {
            content: 'Draft a post here — edit me and watch the count track length against the 280 limit (it warns past it, never blocks).',
            types: [CHAR_COUNTER_TYPE],
            // `char:limit` is a type-lifted field on char-counter, so it's set
            // via addType (typeProperties), not a raw property.
            typeProperties: { 'char:limit': 280 },
          },
          {
            content: 'My word count totals me and the two lines nested under me. Add a line and watch it grow.',
            types: [WORD_COUNTER_TYPE],
            children: [
              { content: 'The first paragraph of a draft.' },
              { content: 'A second paragraph, a little longer than the first.' },
            ],
          },
        ],
      },
      {
        content: '**Spaced repetition** — turn any block into a flashcard and let the app schedule reviews for you (SM-2.5 algorithm).',
        children: [
          { content: `Grade a block to make it a card and set its next review: ${keys.srsGrade}. On touch, the swipe menu carries the four grades.` },
          { content: `Review what's due: run **Open SRS review** (or ${sharedKeys.srsReview}) and pick a deck. In the review, \`Space\` (or \`Enter\`) shows the answer and, pressed again, grades it Good; \`1\`–\`4\` grade Again / Hard / Good / Easy.` },
          { content: 'In the deck picker, the calendar button beside a deck puts its due count on today\'s daily note, one click from a review.' },
          {
            content: 'Demo card — What\'s the capital of France? Grade me (or open SRS review) to schedule my first review; the answer is the child below.',
            types: [SRS_SM25_TYPE],
            children: [
              { content: 'Paris' },
            ],
          },
        ],
      },
    ]),

    topic('Interactive documents', [
      'A block typed **HTML document** holds a small web page: HTML and CSS, plus scripts if you allow them. Reach for one where bullets can\'t do the job — a diagram, a calculator, a chart, a timer.',
      'The diagram and the **Cheat sheet** at the top of this handbook are HTML documents. They have no scripts, so they render straight away. The icon at the right of a document\'s top strip shows it full screen.',
      {
        content: 'This one runs code, so it waits for you: click **Run scripts** in its top strip, confirm, then start the timer.',
        children: [htmlDocument(focusTimerDocument)],
      },
      'Scripts wait until you allow them — for that version of the document, on this device: edit its source and it asks again, and **Stop scripts** halts them. A document never sees your notes, but once its scripts run they can capture what you type and reach the network, which is what the prompt asks you to accept.',
      `Make one: ${keys.insertHtmlExample} — it adds a bread-hydration calculator under the block. Or tag any block \`#\` → **HTML document** and write the page as its text.`,
      `Edit a document: ${keys.editHtmlSource}. Leaving the editor reloads the page with your changes.`,
      'Colour a document with the app\'s theme variables — `hsl(var(--primary))`, `hsl(var(--muted-foreground))`, `hsl(var(--border))` and the rest — and it follows the light or dark theme. The source of any document here shows them in use.',
      'Keep page links in the blocks around a document: a link inside one can\'t open your blocks, and its text isn\'t read for references.',
    ]),

    topic('Places & maps', [
      'Real-world locations are first-class. Every place — a Google POI, a friend\'s neighborhood, a coordinate pin on a hike — becomes a typed **Place** block carrying `place:lat`, `place:lng`, `place:address`, and `place:googlePlaceId`.',
      'Type `@@` at the start of a block or after whitespace to open the **place picker** (`@name` mentions a contributor; a bare `@` lists contributors under a row that switches to places). It searches your existing Places first, then offers Google Places matches; picking either links the place, and creates its page if you didn\'t have it yet.',
      '`@@` with no query (or `@@here`) surfaces a **Use current location** option — pulls nearby POIs from browser geolocation, plus "Drop pin at exact location" and "Create named place here…" fallbacks for ad-hoc spots.',
      'Give any block a **location property**: open its properties panel (see **Properties & types**) and add a `location` field — its value is a ref to a Place page. Many notes can share one Place (the coords live in exactly one block, so editing the Place updates every reference).',
      'The [[Locations]] page at the workspace root holds every Place. Open it to see a **map of every Place** in your workspace; click a marker for an info card with name/address and a jump-to link.',
      {
        content: 'Make any block its own map: add `map` to its `types`. The block then renders an inline map above its children showing every Place reachable in its subtree — descendants with a `location` prop AND descendants that link to a Place (wikilink or block ref). A trip page tagged `map` becomes a map of the trip. Live demo (a `map`-tagged block over two Places):',
        types: [MAP_TYPE],
        children: [
          // Place blocks pin at their own lat/lng. `place:*` are type-lifted
          // fields on PLACE_TYPE, so coordinates go via addType (typeProperties).
          // Two landmarks close together (both central Paris) so the map's
          // auto-fit lands on the city, not on water between distant pins.
          { content: 'Eiffel Tower', properties: { [isCollapsedProp.name]: true }, types: [PLACE_TYPE], typeProperties: { 'place:lat': 48.8584, 'place:lng': 2.2945 } },
          { content: 'Louvre Museum', properties: { [isCollapsedProp.name]: true }, types: [PLACE_TYPE], typeProperties: { 'place:lat': 48.8606, 'place:lng': 2.3376 } },
        ],
      },
      'Each Place page itself renders with a mini-map of just that one pin, so a Place behaves like a "location card" with the coordinates always visible.',
    ]),

    topic('Properties & types', [
      'Properties are typed fields on a block: a date, a number, a link to another block. The quick way to add one: in an empty block nested under the one you want to describe, type `::` and a name, pick or create the property, and type its value. A property made this way holds text.',
      `To choose what a property holds (a number, a date, a checkbox, a list of options, a link), use the properties panel: ${keys.properties}. **+ Field** adds a property there.`,
      'A block\'s properties show as lines under it, less the ones the app keeps for itself. To see those too: right-click the bullet → **Toggle all properties here**. For an outline without properties, run **Properties in outline, my default for this workspace: Hide all properties** from the command palette.',
      'A **Date** property is a link to that day\'s daily note, so the block shows up under the day\'s Linked References.',
      'The quickest way to give a block a **type**: type `#` in its text and pick from the autocomplete — `#todo` turns the block into a todo on the spot, and **Create type "…"** mints a brand-new type. Most types render as removable `#name` chips after the content (todo skips the chip — its checkbox is the display).',
      "Under the hood, types live in the special `types` property, and a page's names live in its `aliases` list — wiki links resolve through aliases, so a page is reachable from multiple names (different casing, spaces, shorthands), wherever the block lives in the tree.",
      `Grown a de-facto schema by hand? **Extract type from this block** turns a prototype block into a named type — pick which of its properties belong to the type, then retag the blocks that match. To run it: ${keys.extractTypePath}.`,
      'Every property you define is catalogued on the [[Properties]] page, and every type on the [[Types]] page — open either to see what exists in this workspace.',
    ]),

    topic('Tables', [
      'Any block with children can be a table: right-click its bullet (on touch, hold the bullet, then let go) → **Turn into table**. Each child becomes a row, and each property the children carry a column. The rows are the same blocks as before; **Show table as outline** switches back; the table\'s settings then show as blocks of their own, which it uses if you turn it into a table again.',
      'Cells: double-click one, or click it and start typing. `Enter` finishes and moves down, `Tab` moves right, `Esc` leaves, `Delete` clears. The **Title** column is the outline itself, so there `Enter` adds a row and `Tab` indents it.',
      'Columns: **+ Add column** shows another property or creates one. A new one holds text, so 10 sorts before 3: for numbers, choose **Open property** from the arrow in its heading and change its type. Click a property\'s heading to sort by it (lists don\'t sort), drag it to reorder, drag its edge to resize. The same arrow has **Hide column**, **Delete column** (the values stay on the blocks) and, for your own types, adding the property to the type.',
      'A table can also collect blocks from the whole workspace. Click **+ Query** under it and describe the rows. **+ New row** then fills in the types and `=` values the query names.',
      {
        content: 'What a query can say:',
        children: [{
          content: markdownTable(['Query', 'Rows'], [
            ['`#Todo`', 'every block of that type'],
            ['`#Todo status!=done`', 'both must hold: todos not marked done'],
            ['`#Todo !#Place`', 'todos that aren\'t also places'],
            ['`rating=5`', 'a property with exactly this value'],
            ['`priority>=3`', 'at least this, for a property that holds numbers or dates'],
            ['`#Todo created>=2026-12-01`', 'todos created on or after a date'],
          ]),
        }],
      },
    ]),

    topic('Paste, images & files', [
      'Paste from a web page or a doc and its structure comes along: headings become blocks with their content nested under them, and lists, links, tables and formatting are kept as Markdown.',
      'While editing, pasting multi-line text splits it into an outline of blocks; `Cmd+Shift+V` pastes it as one block instead.',
      `Copy a block ref / embed: ${keys.copyRef}. (See **Links & references** for what those are.)`,
      'Paste an image (or any file) straight into your notes and it renders inline right where you pasted. What lands there is a block ref to a reusable media asset — copy that ref anywhere else and the same image renders there too.',
      'On a phone, the keyboard toolbar has an **Insert image** button. If an upload fails (offline, say), run **Retry failed media uploads** from the command palette once you\'re back.',
    ]),

    topic('Settings — preferences, shortcuts, themes & extensions', [
      `Open preferences: run **Open preferences** from the command palette (${sharedKeys.commandPalette}) — it has no default shortcut.`,
      'Remap any shortcut: run **Customize keyboard shortcuts** from the command palette. It lists every action grouped by context — click a binding and press the new keys to rebind it, or reset / disable it; conflicts are flagged, and your overrides sync to your other devices. **Shortcuts & gestures** can rebind too: press the chord there, then the pencil.',
      'Change the look: run **Cycle through themes** from the command palette. Eight ship built-in — light and dark variants of Sunset Warm, Indigo, and Solarized, plus a plain Light and Dark — and extensions can register their own.',
      "Run **Manage extensions** from the command palette to open the extensions tree — extensions can be toggled on or off there (a few core ones are essential and locked on), and the toggle syncs to your other devices. Vim mode is one of them, off by default: see **Vim mode** below." ,
      'Keep a backup the browser can\'t wipe: in desktop Chrome or Edge, **Mirror database to a folder (backup settings)** copies this device\'s database into a folder you choose, on a schedule, while the app is idle.',
      'Coming from Roam? Run **Import Roam JSON export** from the command palette to bring a graph in.',
    ]),

    topic('Vim mode', [
      'Vim mode lets you move and restructure your outline without leaving the keyboard. A click (or `Esc`) then *focuses* a block instead of editing it, and plain keys act on the focused block. Turn it on: run **Manage extensions** from the command palette (`Cmd+K`) and tick **Vim normal mode**.',
      `Edit: ${vimKeys.edit}.`,
      `New block: ${vimKeys.newBelow}`,
      `Between blocks: ${vimKeys.move}. ${vimKeys.firstLast} ${vimKeys.jumpMany}`,
      `Between panels: ${vimKeys.panelHop}.`,
      `Fold: ${vimKeys.fold}.`,
      `Move a block: ${vimKeys.moveBlock}.`,
      `Select: ${vimKeys.startSelect}.`,
      `Delete: ${vimKeys.delete}. Cut: ${vimKeys.cut}. Paste: ${vimKeys.paste}.`,
      `Copy: ${vimKeys.copyRef}.`,
      `Undo: ${vimKeys.undo}. Redo: ${vimKeys.redo}.`,
      `Properties: ${vimKeys.properties}.`,
      `Follow a link without the mouse: ${vimKeys.linkHints}.`,
      `Dates: ${vimKeys.dateScrub}`,
      `Flashcards: ${vimKeys.srsGrade}.`,
      'Zoom, panel and comment chords (`Cmd+.`, `Cmd+Shift+.`, `Ctrl+W`, `Ctrl+Shift+M`) act on the focused block, with no need to be editing it.',
      'On a Colemak keyboard, tick **Colemak movement keybindings** as well.',
      htmlDocument(cheatSheetDocument('vim')),
    ]),

    topic('On mobile', [
      'On a phone-sized screen the app swaps in touch affordances:',
      'A **bottom navigation bar** gives one-tap access to the sidebar, a new block, append-to-today, today\'s daily note, search, the command palette, and undo.',
      'While editing, a **keyboard toolbar** floats above the on-screen keyboard with indent / outdent, move up / down, `[[` page-reference and `((` block-reference inserts, comment and suggest-edit buttons, an insert-image button, undo / redo, and a Done button to dismiss the keyboard.',
      '**Hold a block\'s text** for half a second to select it; then tap other blocks to add or remove them. A toolbar along the bottom acts on the selection: outdent, indent, move up / down, **Move to…**, undo, and done.',
      '**Hold a bullet**, then drag, to move its block (the whole selection, if the block is in it). Hold and let go without moving to open the block\'s menu.',
      {
        content: '**Swipe a block** to reveal its quick-actions menu — Copy, Copy Ref / Embed, Open in panel, Properties, Collapse, Zoom in, Delete. This is the touch route to per-block actions.',
        children: [
          { content: 'Other features add items of their own: **Reschedule** for dated blocks, and the four SRS grades.' },
          { content: '**Commands** focuses the block and opens the command palette; with vim mode on it also lists that block\'s own commands (without vim it shows only the app-wide ones).' },
          { content: 'Desktop\'s equivalent is the bullet\'s right-click menu; vim binds many of the same actions to keys (`z`, `y r`, …).' },
        ],
      },
      'Swipe a block to the right to cycle its todo / done state.',
      'Scrub a date: drag a **dated** block sideways with **two fingers** — right moves the date forward, left back, with an overlay previewing the new date as you drag. Two fingers so it never clashes with one-finger scroll or the swipe menu. For a bigger jump, the swipe menu has a **Reschedule** sheet.',
    ]),

    topic('Workspaces & encryption', [
      'A workspace is an independent collection of blocks — many top-level pages and daily notes, not a single tree. Create or switch workspaces from the workspace switcher in the left sidebar; you start as the owner and can invite others from **Workspace settings**.',
      'New workspaces can be **end-to-end encrypted** — tick "End-to-end encrypted" when creating one. Block content and properties are then encrypted on your device before syncing; the server only ever stores ciphertext.',
      'You hold the only key. The app shows the **workspace key once** and makes you save it (a password manager is ideal) and retype its last characters to confirm. There is **no recovery** — lose the key and the data becomes permanently unreadable. On a new device, paste the key to unlock.',
      'An existing workspace can be encrypted too: **Workspace settings** → **Encrypt this workspace…** (owner only, in desktop Chrome or Edge, with every other device and tab closed). It walks you through saving the key and a recovery copy, then re-seals everything on the server. It can\'t be undone.',
      'To collaborate on an encrypted workspace, invite the person via **Workspace settings**, then send them the key yourself over a channel you trust — the app never transmits it.',
    ]),

    topic('Extensions', [
      '**Everything** in this app — the renderer, the vim plugin, daily notes — is an extension, and you can author your own. See [[Example extensions]] for how they load, a set of working examples, and a renderer demo to enable and play with.',
    ]),

    topic('Agents — Claude and scripts in this workspace', [
      'Agents and scripts work on this workspace through the app itself: a command-line bridge talks to a running tab, so keep one open.',
      'Install it: `npm i -g @knowledge-medium/agent-cli` (Node 24 or later). That gives you the `kmagent` command and an MCP server, `km-mcp`. (Prefer not to install? Prefix commands with `npx @knowledge-medium/agent-cli` instead of `kmagent`.)',
      'Pair once: run `kmagent connect`, open the link it prints, generate a token in the **Pair agent CLI** dialog, and paste it into the waiting terminal. `kmagent ping` checks the connection.',
      {
        content: 'A few commands once paired:',
        children: [{
          content: markdownTable(['Command', 'What it does'], [
            ['`kmagent subtree today`', 'Prints today\'s daily note as an outline'],
            ['`kmagent search "project notes"`', 'Full-text search, with where each hit lives'],
            ['`kmagent append-markdown today -- \'- a new idea\'`', 'Adds an outline under a block, page or date'],
            ['`kmagent sql all "SELECT id, content FROM blocks LIMIT 5"`', 'SQL against this device\'s copy of the workspace'],
            ['`kmagent eval \'return repo.activeWorkspaceId\'`', 'Runs JavaScript inside the app'],
          ]),
        }],
      },
      'For an MCP client such as Claude Code or Claude Desktop, add the server `km-mcp`, e.g. `{"mcpServers": {"km": {"command": "km-mcp"}}}`. Its tools read pages, search, follow backlinks, and write blocks, comments and media; they can\'t run code in the app.',
      'Agents write as **contributors**: create one with `kmagent contributor create "Research assistant" --kind agent` before an agent edits. For an MCP server, also start it with `km-mcp --contributor <id>`. A block an agent created or edited shows a small badge naming it; click it to see who did what. Your own edits carry no badge.',
      `**Agent dispatch** (\`@knowledge-medium/agent-dispatch\`) is a small daemon that answers mentions: link the agent's page (by default, the page named claude) in a block or a comment along with your request, and it runs Claude Code (or Codex) with these tools and writes the reply back as a child block. A chip on the block shows it queued, working and replied. To ask about one block directly: ${keys.askAgent}.`,
      'Every command, the security model and the environment overrides are in the `@knowledge-medium/agent-cli` README.',
    ]),
  ]
}

/** A folded section; a string child is a plain block. */
const topic = (
  title: string,
  children: ReadonlyArray<string | TutorialNode>,
): TutorialNode => ({
  content: title,
  properties: { [isCollapsedProp.name]: true },
  children: children.map(c => (typeof c === 'string' ? { content: c } : c)),
})

/**
 * Children of the example-extensions page. Each example is a title bullet over:
 *   1. a "how to use it" description (what to do after enabling), and
 *   2. the source block (typed `extension`, carries name/description
 *      properties) — and optionally a try-it block with instructions for
 *      adding the gating property after enabling the extension.
 */
export const exampleExtensionsOutline = (): TutorialNode[] => [
  { content: '**Anything** in this app is an extension — the default block renderer, the vim plugin, daily notes, find-and-replace. The host loads core ones at startup; the rest are blocks like the ones below.' },
  { content: "An extension block is a block with `types = ['extension']`. Its content is a TS/JSX module whose `default` export is an `AppExtension` — a `FacetContribution`, an array of them, or a function returning one. Imports resolve through the page-global importmap, so importing a symbol from its real module (e.g. `@/extensions/core.js`) returns the same module instance the running app uses." },
  { content: "Author one: create a block, give it `types = ['extension']`, paste the source, then run **Manage extensions** from the command palette and tick the row. The app shows you the code and asks before it runs." },
  { content: 'User extensions start **disabled**. You approve each one once per device: another device sees that it is on, and asks there before running it.' },
  { content: "After editing an extension's source, open **Manage extensions** and press **Update** on its row. It shows what changed; the old version keeps running until you approve." },
  { content: 'Re-insert these examples under a block: with your caret in it, run **Insert example extensions under current block** from the command palette (`Cmd+K`). On touch — or from a focused, not-editing block — it needs vim mode: `Cmd+K` on desktop, the swipe menu\'s **Commands** on a phone.' },
  ...exampleExtensions.map(exampleSection),
]

/**
 * Wraps a single example extension in a title bullet. Children are:
 * (1) a `how to use` bullet, (2) the source block, and (optionally)
 * (3) a try-it demo block with instructions for setting its gating property.
 */
const exampleSection = (example: (typeof exampleExtensions)[number]): TutorialNode => {
  const sourceBlock: TutorialNode = {
    content: example.source,
    types: [EXTENSION_TYPE],
    typeProperties: {
      [extensionNameProp.name]: example.name,
      [extensionDescriptionProp.name]: example.description,
    },
  }

  const children: TutorialNode[] = [
    { content: `**How to use:** Enable it via **Manage extensions**, then ${HOW_TO_USE[example.id]}` },
    sourceBlock,
  ]
  const demo = TRY_IT_BLOCK[example.id]
  if (demo) children.push(demo)

  return { content: example.name, children }
}

// Keyed by `ExampleExtensionDefinition.id` — what drives each demo once
// enabled. Rendered after a shared "Enable it via Manage extensions, then"
// prefix (see `exampleSection`), so each entry starts mid-sentence.
const HOW_TO_USE: Record<string, string> = {
  'hello-renderer': 'add the property `user:hello = true` to any block — its content area will render with the custom hello variant.',
  'fold-all-action': '(with vim mode on, so the focused block is in normal mode) press `Cmd+Shift+U` — every visible descendant of the current view\'s root folds or unfolds together.',
  'emoji-react': "Alt+click any block (or, with vim mode on, focus a block and press `Cmd+Shift+E`) — cycles a 🔥 / 👍 / 🎉 / ❤️ reaction below the block's content.",
  'kudos-facet': "set a block's `renderer` property to `kudos-banner` — the block renders with the Kudos banner appended. Other extensions can contribute to the `user.kudos` facet to extend it.",
  'split-layout': "add the property `user:layout = split` to any block — its content and children will render side by side instead of stacked.",
  'layout-renderer-override': 'every panel gets wrapped in a custom debug-style frame. Untick the row to revert. (No per-block property — applies workspace-wide.)',
  'default-renderer-placeholder': 'empty blocks show a muted "empty block" placeholder in read mode (it swaps the fallback renderer). Untick to revert. (Applies workspace-wide.)',
}

// Demo properties belong to disabled extensions; users set them after enabling
// the owner so its definition exists before the first value is written.
const TRY_IT_BLOCK: Record<string, TutorialNode | undefined> = {
  'hello-renderer': {
    content: 'Try it: enable `hello-renderer` above, then add the property `user:hello = true` to this block to render its content with the custom variant.',
  },
  'split-layout': {
    content: 'Try it: enable `split-layout` above, then add the property `user:layout = split` to this block to render its content and children side by side. The bullet below me will appear to my right.',
    children: [
      { content: 'I sit beside the content in split mode.' },
    ],
  },
}

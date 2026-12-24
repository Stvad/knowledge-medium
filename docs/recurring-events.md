# Recurring events

> **Status:** proposal, nothing built. The code it relies on was last verified on 2026-12-23. The choice between designs A, B and C below is still open.

Birthdays, anniversaries, renewals and weekly calls all happen on a date, again and again. Today each one is kept by hand: a line per year, each linking that year's daily note. Three things go wrong:

- the hand-written years run out;
- a past birthday looks like an unfinished task;
- the birthday and the reminder to prepare for it look the same.

## Recommendation (design A)

**The event is a rule, and its days are worked out when a daily note is shown. The reminder to prepare is a real block, written when its time comes.**

- An event has nothing to finish, so nothing is stored for each day it falls on. It can't become overdue, because there is no block to be overdue.
- A reminder is a task. Tasks here are blocks that link a day, which is what backlinks, rescheduling, checkboxes and overdue lists already work on. So the plugin writes one, in the shape people already write by hand.

## Example: a birthday with two weeks' notice

On the page `Alex`, write `birthday`, tag it `#Recurring event`, and fill in:

```
Alex
  birthday  #Recurring event
      rule         yearly on Mar 12
      notice days  14
      since year   1990        (leave empty if unknown)
```

What each daily note shows:

| Day | Under the note's title | In its backlinks |
| --- | --- | --- |
| Feb 26 | Alex · birthday in 2 weeks | `☐ [[February 26th, 2027]]`, under Alex › birthday |
| Feb 27–Mar 11 | Alex · birthday in 13 days, 12 days, … | |
| Mar 12 | Alex · birthday today (37 years) | |
| Mar 13 | | |

The checkbox behaves like any other dated line. Check it off, move it to another day, or add gift ideas beneath it. If it is ignored, it becomes overdue, and it stays that way after the birthday until it is dealt with. The birthday itself never does. Next year's reminder appears without anyone writing it.

## Data model

### The event

Type `recurring-event`, on any block. The block's own text is the event's name, and the page it sits on says whose it is, so no separate Birthday type is needed.

| Property | Preset | Meaning |
| --- | --- | --- |
| `recurring-event:rule` | `string` | When it happens; see the forms below |
| `recurring-event:notice-days` | optional number | Days of warning. Empty means no reminder |
| `recurring-event:since-year` | optional number | First year, for counting. Empty when unknown, never guessed |

The rule is one line of text in one of four forms:

- `yearly on Mar 12`
- `monthly on 1`
- `weekly on Wed`
- `every 6 weeks from 2026-03-02` (also days, months, years)

One pure function answers "does this rule fall on this day?", so all four forms can ship together. A day the month doesn't have falls on that month's last day: Feb 29 shows on Feb 28 in ordinary years.

The rule uses the built-in `string` preset, with a picker as its editor. A preset owned by the plugin would leave with the plugin and make every stored rule read as unset (`src/data/seedIdentityLedger.ts`). Text that doesn't parse is kept as typed and marked on the event's line as unreadable.

### The reminder

An ordinary `todo` whose text is only a day link, placed directly under the event. By existing convention, a line holding only a date defers its parent.

- **When it is written:** the first time the app is open inside the notice window, dated that day. Only the next occurrence gets one, and an occurrence already past gets none.
- **Written once:** its block id is derived from the event and the occurrence's day (`getOrCreateTypedChild`), so two devices produce the same block. A deleted reminder stays deleted, because that helper refuses a deleted block's id.
- **Undo:** the write skips the undo stack, so undo never removes a line the user didn't write.

This is the only thing the plugin writes by itself: at most one small block per event per occurrence, and none for events without notice.

### One occurrence that differs

Most occurrences never need a block. When one does, a command on the line under the title creates it: a child of the event whose text is the day link, typed `recurring-event:occurrence`.

- **Notes:** ordinary children of that block.
- **Skipped:** a status property.
- **Moved:** a property keeps the original day, and the text links the new one. iCalendar does the same with `RECURRENCE-ID`.
- **Done:** does not apply. The reminder is what gets done.

Notes come in the first version. Skip and move can wait until a weekly event needs them.

## Reaching the daily note

The line under the title uses `blockContentDecoratorsFacet`, as the "N cards to review" line does (`src/plugins/srs-review/DailyNoteReviewHint.tsx`). It loads the workspace's recurring events, expected to be tens of blocks, and tests each rule against the note's day. This works for any day, past or future.

| | Where the date lives | How it reaches the note |
| --- | --- | --- |
| Date lines | Day link in the text | Backlinks |
| Review cards | `next-review-date`, a reference to a day | Backlinks, plus a count under the title |
| Recurring event | A rule, with no day stored | Line under the title |
| Its reminder | Day link in the text | Backlinks |

## Telling an event from a task

A view that lists overdue items reads links to past days. Under this design:

- an occurrence without a block has no link, so the view never sees it;
- the reminder is a date-only line, so the view lists it like any deferral;
- blocks typed `recurring-event` or `recurring-event:occurrence` happen on their date and are not due then.

The overdue extension therefore adds those two type ids to the check it already makes for `event-calendar:event`.

## What belongs here

| Thing | Here? | Why |
| --- | --- | --- |
| Birthday, anniversary, renewal, weekly call | Yes | The calendar decides the day |
| "Change the water filter every 2 months" | No | The next date counts from when it was last done. That is a repeating task (`.+` in org-mode), and it is due rather than happening |
| "Show me this again sometime" | No | Review cards do this, with growing intervals |
| A festival on particular dates this year | No | That is a one-off event with its own start and end |

Imported `repeat interval::` lines are a mix of the first two rows. They stay as they are; a renewal can be converted when someone wants it on the calendar.

### The Event type

`event-calendar:event` comes from an extension stored in the graph; its source is not in `agent-extensions/`. It describes one stay: a start day, an end day, and whether you went. A recurring event has a rule and no particular day. The two share no fields, so a common base type would be empty, and moving the existing type into core would put stored data at risk for no gain.

What they can share is a query. The plugin exposes "occurrences between two days", and the Event calendar can draw those beside its own events.

## Other designs

### B. The app writes the next year's line

One real block for each event's next occurrence, `[[March 12th, 2027]]`, with the reminder beneath it. This automates today's habit exactly.

- **Better:** the birthday itself appears in backlinks, grouped with the person, and there is no new line under the title.
- **Worse:** every event leaves a block for every occurrence, so a weekly call adds 52 a year. Only the next occurrence is visible on future notes. Correcting a date also means finding and moving the line already written. Overdue lists must recognise these blocks by type, or birthdays nag again.

### C. Nothing is written

The line under the title carries its own Done and Later buttons and stays until handled, as org-mode's deadline warnings do.

- **Better:** the plugin never writes on its own.
- **Worse:** the reminder isn't a block, so backlinks, rescheduling, group actions and overdue lists don't work on it until Later turns it into one. Showing an unhandled reminder after the day passes also needs a rule for how far back to look, or a newly added birthday starts out overdue.

## Existing lines

There are about twenty, in several spellings, so this is a one-off pass with a table to approve and no migration code in the app. For each line the table shows the text now, the proposed rule, notice and year, and what happens to its children. Nothing is written without approval of that row, and the pass keeps a copy of every row it changes.

- **Year:** proposed only where the line clearly holds a birth year. `[[March 12th, 2021]]` may only be the year it was written down, so its year is left empty and flagged.
- **The line's text:** kept, unless the row offers a shorter name. The name matters because it appears under the title.
- **Past years and their notes:** untouched.
- **Future year lines:** kept and typed as occurrences, so they stop counting as tasks.
- **Reminders already written for the next occurrence:** replaced by the plugin's own block with the same date and text, so there aren't two. Any reminder with notes under it is kept instead, at the cost of one duplicate that year.
- **Lines with no date or a contradiction:** listed for a decision and left alone.

## Build order

1. Rule function, types, the line under the title, reminders, and notes on an occurrence.
2. The approved pass over existing lines, and the overdue extension's type check.
3. Later, if wanted: skip and move, and recurring events in the Event calendar.

`src/plugins/birthday` is an unrelated one-day surprise. The new plugin would be `src/plugins/recurring-events`.

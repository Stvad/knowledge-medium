# Recurring events

> **Status:** design chosen on 2026-12-24, being built in `src/plugins/recurring-events`. Last verified against code: 2026-12-24.

Birthdays, anniversaries, renewals and weekly calls all happen on a date, again and again. Kept by hand, that is a line per year, each linking that year's daily note. Three things go wrong:

- the hand-written years run out;
- a past birthday looks like an unfinished task;
- the birthday and the reminder to prepare for it look the same.

## Design

**The event holds a rule. The app writes its next occurrence, and the reminder to prepare, as ordinary dated blocks.**

Dates work here through blocks that link a day: backlinks, rescheduling, checkboxes and overdue lists all read those links. So an occurrence is one of those blocks, and there is no second way for a date to appear.

## Example: a birthday with two weeks' notice

On the page `Alex`, write `birthday`, tag it `#Recurring event`, and fill in the rule and the notice. The app adds the two lines beneath:

```
Alex
  birthday  #Recurring event     rule: yearly on Mar 12    notice days: 14
    [[March 12th, 2027]]
      ☐ [[February 26th, 2027]]
```

Both days show the line in their backlinks, under Alex › birthday. On March 13 the app writes the 2028 pair, and the 2027 lines stay as history.

Everything else is an ordinary edit:

| To | Do this |
| --- | --- |
| Add notes or gift ideas | Write under the date line |
| Move this year's dinner to Saturday | Change the date on the line. Next year follows the rule again |
| Skip one occurrence | Delete its line. It is not written again |
| Put the reminder off | Reschedule it like any task |
| Stop the event | Clear the rule. The lines already written stay |

## Data model

| Block | Type | Text | Identity |
| --- | --- | --- | --- |
| Event | `recurring-event` | Its name; the page it is on says whose it is | Any block |
| Occurrence | `recurring-event:occurrence` | A link to the day | Derived from the event and the rule's day |
| Reminder | `todo` | A link to the day | Derived from the occurrence |

| Property | On | Preset | Meaning |
| --- | --- | --- | --- |
| `recurring-event:rule` | Event | `string` | When it happens; see the forms below |
| `recurring-event:notice-days` | Event | `optional-number` | Days of warning. Empty or 0 means no reminder |
| `recurring-event:written-day` | Occurrence, reminder | `date` | The day the app last wrote on the line. A line whose text now names another day was moved by hand |

The rule is one line of text in one of four forms:

- `yearly on Mar 12`
- `monthly on 1`
- `weekly on Wed`
- `every 6 weeks from 2026-03-02` (also days, months, years)

A day the month doesn't have falls on that month's last day: Feb 29 is Feb 28 in ordinary years. The rule uses the built-in `string` preset because a preset owned by the plugin would leave with it and make every stored rule read as unset (`src/data/seedIdentityLedger.ts`). Text that doesn't parse is kept as typed, and the editor says it can't read it.

## Writing the lines

One pass over the workspace's events (`reconcile.ts`). It runs when a workspace opens, when an event changes, and when the day rolls over. For each event it looks only at the next occurrence, today included:

- **Nothing written for that day:** write the occurrence and its reminder. If the notice period has already begun, the reminder is dated today; on the day itself there is none.
- **A live or deleted line exists for that day:** leave it. Two devices derive the same id, so they write one line, and a deleted line stays deleted.
- **The person already wrote a line holding only that date under the event:** leave it, and write nothing beside it.
- **The rule changed:** the line the app wrote for a later day of the old rule is re-dated in place, with the notes under it. Today's line stays, because it may already hold today's notes. So does a line moved by hand or checked off.
- **The notice changed:** the same for its reminder, unless it was moved or checked off.

The pass waits until the device has caught up with sync, so it doesn't act on an old rule. It stays off the undo stack, so undo never removes a line the person didn't write.

Accepted limits:

- Only the next occurrence exists, so notes further ahead show nothing.
- A weekly event leaves about 52 small blocks a year. Occurrences that pass while no device has the app open and online are not written.
- A reminder can't start earlier than the previous occurrence, because that is when its line is written.
- A signed-in device that is offline writes nothing until it reconnects. One holding downloaded rows it couldn't verify writes nothing until they are repaired, and logs why.
- Undoing the creation of an event leaves the lines the app wrote under it. They still link their days until deleted.
- A line re-dated after a rule change and then dragged out of the event is written again.

## Telling an event from a task

An occurrence happens on its day and is never due then; its reminder is a task and becomes overdue until dealt with. The plugin declares both its types in `eventTypesFacet`, so "Spread dates" on a backlink group never moves an occurrence, or a date in the event's own text, and the overdue view counts them under Mentions, which are hidden until asked for. Reminders are ordinary date lines in both.

## What belongs here

| Thing | Here? | Why |
| --- | --- | --- |
| Birthday, anniversary, renewal, weekly call | Yes | The calendar decides the day |
| "Change the water filter every 2 months" | No | The next date counts from when it was last done. That is a repeating task (`.+` in org-mode), and it is due rather than happening |
| "Show me this again sometime" | No | Review cards do this, with growing intervals |
| A festival on particular dates this year | No | That is a one-off event with its own start and end |

Imported `repeat interval::` lines are a mix of the first two rows and stay as they are. `event-calendar:event` comes from an extension stored in the graph and describes one stay, with a start and an end; it shares no fields with a rule, so the two types stay separate.

## Designs not chosen

- **Work the days out when a daily note is shown, and write only the reminder.** Any future day would show its events and nothing would accumulate. But the event would not be a backlink, and it would need its own line, commands and way to hold notes.
- **Write nothing, and show the reminder as a line with Done and Later.** Backlinks, rescheduling and overdue lists would not work on it.

## Existing lines

Lines kept by hand before this plugin are converted in a one-off pass, each row approved first, with no migration code in the app. A future year's line gets the occurrence type and is then left as it is; past years stay untouched.

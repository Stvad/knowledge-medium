# Benchmarks

```sh
pnpm bench                                # every suite
pnpm bench writes reads --reps 30         # some suites
pnpm bench writes --case edit --explain   # the statements behind a case
pnpm bench writes --out before.json       # keep a report
pnpm bench writes --rebuild               # on a graph built anew
pnpm bench compare before.json after.json
```

| suite | what it covers |
| --- | --- |
| `writes` | one editing gesture each, with nothing on screen: the cost of the write itself |
| `fanout` | what a write wakes once one to three pages are open |
| `daily` | what a day of use writes with two pages open: moving between panels, restructuring, dates and card reviews, the app's own telemetry, and an agent's commands |
| `reads` | the queries behind opening, searching, reviewing and completing, at two graph sizes and without planner statistics |
| `bulk` | paste, import, a quoted page's deletion, edits to a selection, sync arrivals, reopening a workspace |
| `cpu` | parsing, caches, order keys, matching open queries, one picker search, heap per block |
| `boot` | production build in Chromium: first visit, return visits, script use |
| `editing` | typing, splitting, moving focus, collapsing, completing, in Chromium |
| `navigation` | opening pages, panels and dialogs, scrolling, and leaks over repeated visits, in Chromium; what the reads of an opening page wait for |

A suite is a file in `suites/` with a default export; its name is the filename.
The browser suites need Playwright's Chromium (`pnpm exec playwright install
chromium`). `reads` compiles a small SQLite extension and needs a C compiler; it
leaves its `@x5` cases out when five times `--blocks` passes 100,000.

`sqlite.steps` in `reads` is the work SQLite did, and `sqlite.pages` how many
distinct 4 KB pages of the file a case's reads touch, starting from an empty
cache. The second is what a device pays whose page cache does not hold the graph:
a query can be fast here, with every page in memory, and slow there. `--explain`
gives both for each statement, each from an empty cache, so its pages add up to
more than the case's.

`wave/*` asks for every row of a page at once, one kind of query to a case, so
that each statement's own cost shows. `hub-row/*` asks the same for the one row
with the most backlinks. For a larger graph:
`pnpm bench reads --blocks 300000 --reps 1`. The `@x5` cases are left out there,
and `backlinks/grouped-hub` always runs once, because it takes many seconds.

`pnpm bench` runs the app's code through the React Compiler, as the build does.

## Reading a report

Each case reports the work one repetition did beside its wall clock, in two
groups split by a `·`:

- **Counts** (statements, rows read, loader runs, uploads) are the same in every
  run of the same code, on any machine. `6–9` means repetitions differed.
- **Gauges** (paint, heap, React commits, layouts, waves of reads) depend on
  frames, timers or the machine's speed, as the wall clock does.

`compare` reports a count when its least or its most over the repetitions moved
at all. **Trust those.** It lists everything else apart, and only when the median
and the lowest repetition both moved by more than 30%, and a time by more than
half a millisecond. On a busy machine that list is long and means nothing: run
the two builds again, alternating, before believing a line of it. Compare runs
made with the same suites and `--case`: some cases build on what earlier ones
left on the page.

The browser suites run the app's own timers. When a machine is so slow that a
gesture outlasts the editor's delay before a save, one more or one fewer save can
show in the counts of a single `editing` case: run that case again.

## What an opening page waits for

The cases of `navigation` that open a page follow each read through the database
connections. `pnpm bench navigation --case open-typical --explain` prints them
in order: when each was asked for, got a connection and came back, how long
SQLite ran for it, how many rows it gave, and which queries it answered. The
writes follow, then a chain of reads up to the last badge, then each query's
mean wait.

| figure | what it says |
| --- | --- |
| `paintMs`, `badgesMs` | a screen of rows painted; the last badge, thread or comment-link query of a row answered |
| `chainToPaint`, `chainToBadges` | reads on the way there, each asked for only after the one before was answered. Each step takes the read released last, so another chain may be longer, and neighbours in it need not depend on each other |
| `badgeWaitMs`, `childrenWaitMs` | mean time from a row's question to its answer |
| `badgeQueue%`, `badgeSql%` | the parts of that wait spent waiting for a connection, the read's own request for one included, and in SQLite. The rest is messages to the worker, replies waiting for the main thread, and the app's own code |
| `connectionSqlMs`, `connectionIdleMs` | up to the last badge: SQLite running, and connections held by a read while SQLite was not |
| `childrenListedTwice` | blocks whose children this opening read under two views (a count) |

A high queue share with a low `connectionSqlMs` means the main thread is the
bottleneck: a read keeps its connection until the page has answered the worker,
which it cannot do while it renders.

Chromium opens the database with a writer and one reader, and reads use both.
Browsers without the write-ahead file system have one connection, so their queues
are longer than these. The graph is small and already read once: reads from disk
are not in these figures.

## What is kept between runs

`tmp/bench-cache/` holds graphs, app builds, browser profiles and the compiled
extension. The least recently used are dropped. A run's own copies are in
`tmp/bench-cache/runs/` and go when it ends, by Ctrl-C too.

`fixture/graph.ts` builds one graph of about the requested size (`--blocks`,
20,000 by default; never under 6,500) with the production writers, and drains it
through the production sync observer. Two builds from the same source hold
identical block rows, so counts agree between checkouts.

A graph is keyed on the database schema, not on the code that writes it. After a
change to a writer, parser, processor, seed or the sync observer, a cached graph
still holds what the old code wrote: pass `--rebuild` on the first run after the
change, and again after undoing it. After a change to what `graph.ts` itself
builds, bump `SHAPE` there.

A build is keyed on its sources; a run fails if they change while it is made.

## Adding a case

Hand `run` what the UI calls. It applies `--case` and `--reps`, prefixes the id,
and keeps the result; ask `wanted` before setup that only some cases need.
`withRepo` and `withSession` open a private copy of the graph and close it, so a
case may write freely.

- Check that the operation happened, with `landed`: a case that silently measures
  nothing looks like a fast one.
- A probe's `stop` returns only figures that repeat exactly; the rest go in
  `gauges`, with a name ending in `Ms` if they are milliseconds. Where the work
  itself races a frame or a timer, say with `steady` which counts still repeat.
- Run the suite twice and `compare`: no count may change.
- Keep a suite's default run near a minute.
- `daily` counts two things the other suites do not. `emptyTxs` is the
  transactions that changed no journaled row; those of the `UiEphemeral` scope
  are left out, as their rows are not journaled. `repeatedReads` is the reads
  outside a transaction that ask what the same repetition had already asked.
- `uploads` counts upload queue entries and `uploadedRows` the rows they are
  for: entries of one row are merged before sending.
- The suites that mount the app in Node (`fanout`, `daily`) never fire a timer of
  three seconds or more, so the app's telemetry and idle checks stay out of the
  cases. A case that needs such a job must call it.
- `daily/move-up` includes the wait for the row's slide animation, and
  `daily/layout-from-url` the wait for the reconcile to land: read their counts,
  not their times.

## Sync materialization

`bench-materialize.ts`, `bench-materialize-browser.mjs`,
`materialize-page-reads.ts` and `workspace-open.ts` measure first sync and
workspace opening on their own command lines: see [materialize.md](materialize.md)
and the file headers.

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
| `reads` | the queries behind opening, searching and completing, at two graph sizes and without planner statistics |
| `bulk` | paste, import, a quoted page's deletion, edits to a selection, sync arrivals, reopening a workspace |
| `cpu` | parsing, caches, order keys, matching open queries, one picker search, heap per block |
| `boot` | production build in Chromium: first visit, return visits, script use |
| `editing` | typing, splitting, moving focus, collapsing, completing, in Chromium |
| `navigation` | opening pages, panels and dialogs, scrolling, and leaks over repeated visits, in Chromium |

A suite is a file in `suites/` with a default export; its name is the filename.
The browser suites need Playwright's Chromium (`pnpm exec playwright install
chromium`). `reads` compiles a small SQLite extension and needs a C compiler; it
leaves its `@x5` cases out when five times `--blocks` passes 100,000.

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

## Sync materialization

`bench-materialize.ts`, `bench-materialize-browser.mjs`,
`materialize-page-reads.ts` and `workspace-open.ts` measure first sync and
workspace opening on their own command lines: see [materialize.md](materialize.md)
and the file headers.

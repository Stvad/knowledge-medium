# Benchmarks

```sh
pnpm bench                                # every suite
pnpm bench writes reads --reps 30         # some suites
pnpm bench writes --case edit --explain   # the statements behind a case
pnpm bench writes --out before.json       # keep a report
pnpm bench compare before.json after.json
```

| suite | what it covers |
| --- | --- |
| `writes` | one editing gesture each, with nothing on screen: the cost of the write itself |
| `fanout` | what a write wakes once one to three pages are open |
| `reads` | the queries behind opening, searching and completing, at two graph sizes and without planner statistics |
| `bulk` | paste, import, large deletes and undo, selections, sync arrivals, reopening a workspace |
| `cpu` | markdown, parsing, caches, shortcut resolution, heap per block |
| `boot` | production build in Chromium: first visit, return visits, script use |
| `editing` | typing, splitting, moving focus, collapsing, completing, in Chromium |
| `navigation` | opening pages, panels and dialogs, scrolling, and leaks over repeated visits, in Chromium |

A suite is a file in `suites/` with a default export; its name is the filename.
The browser suites build the app once per source state (`tmp/bench-build/`) and
need Playwright's Chromium (`pnpm exec playwright install chromium`). `reads`
compiles a small SQLite extension and needs a C compiler.

`pnpm bench` runs the app's code through the React Compiler, as the build does.

## Reading a report

Each case reports the work one repetition did (statements, rows read, loader
runs, uploads, React commits) beside its wall clock.

**Trust the counts.** They are the same on a loaded machine, so `compare` checks
them exactly. Times move with whatever else the machine is doing: `compare`
reports one only when the median and the fastest repetition both moved well
outside the usual noise, and even then run the two builds again, alternating,
before believing it.

A count shown as `6 (4–9)` differed between repetitions. Something in the case
depends on timing (a coalesced reload, a debounce), so read it as a range.

## The graph

`fixture/graph.ts` builds one graph of the requested size (`--blocks`, 20,000 by
default) with the production writers, drains it through the production sync
observer, and caches it in the system temp directory, keyed on the schema. Every
derived row and index entry is what the app itself would have written. Change
what it builds and you must bump `SHAPE` there.

Suites get a private copy, so a case may write to it freely.

## Adding a case

Call what the UI calls. Assert that the operation happened: a case that silently
measures nothing looks like a fast one. Keep a suite's default run near a minute.
To compare sizes, open two graphs in one suite and give the cases different ids.

## Sync materialization

`bench-materialize.ts`, `bench-materialize-browser.mjs`,
`materialize-page-reads.ts` and `workspace-open.ts` measure first sync and
workspace opening on their own command lines: see [materialize.md](materialize.md)
and the file headers.

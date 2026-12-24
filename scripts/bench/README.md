# Benchmarks

```sh
pnpm bench                                # every suite
pnpm bench writes reads --reps 30         # some suites
pnpm bench writes --case edit --explain   # the statements behind a case
pnpm bench writes --out before.json       # keep a report
pnpm bench compare before.json after.json
```

A suite is a file in `suites/` with a default export; its name is the filename.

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

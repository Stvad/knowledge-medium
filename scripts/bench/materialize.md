# Workspace materialization benchmarks

Run from the repository root after `pnpm install --frozen-lockfile`:

```sh
pnpm exec vite-node --config vitest.config.ts scripts/bench/bench-materialize.ts --records 3000 --reps 3
node scripts/bench/bench-materialize-browser.mjs 1000 3 tmp/materialize-webkit.json
node node_modules/vite-node/dist/cli.mjs --config vitest.config.ts scripts/bench/bench-materialize.ts --records 3000 --reps 3 --workflow
```

The browser runner requires Playwright WebKit (`pnpm exec playwright install webkit`).
It serves a separate localhost origin with no environment files, creates a disposable
persistent browser profile, and never connects to a sync server. Persistent mode is
necessary because WebKit's private browsing mode does not support the OPFS backend.
The profile is removed when the runner exits normally or reports an error.

Both runners use the same deterministic records, production materializer, and
1,000-record windows with the production default read chunk size. The fixture
includes ordinary text, page aliases, exact references, field forms, properties,
and references. The Node runner uses `createTestDb`; WebKit uses PowerSync's
SQLite worker with `OPFSCoopSyncVFS`, core production indexes/triggers, and static
plugin schema contributions. WebKit also uses the real IndexedDB key store and
production key resolver; Node uses an in-memory key. The materializability policy
is fixed to copy/decrypt, excluding workspace-entry policy checks.

Each case has one discarded warmup and the requested number of measured samples:

- `initial`: empty local `blocks`, with all incoming rows staged.
- `echo-repass`: local plaintext already matches staging; flag every staged row
  again before measuring a no-op materialization pass.
- Both cases run in plaintext and encrypted modes.

Encryption, fixture staging, reset, echo setup, and validation are outside the
measured region. Validation checks all plaintext cells and every derived target
and field bit, along with row counts, cleared staging flags, and zero uploads.
The initial phase includes reads, policy/gate decisions, key lookup, and decrypt;
it is not a pure crypto timer. Transaction time includes its SQLite worker calls;
do not add SQL durations to transaction time. Key time is a subset of phase one.

This isolates materialization from network download, React rendering, observer
invalidation, and deferred alias-repair work. Desktop WebKit measurements explain
the code's costs but do not predict a particular iPad's throughput. Run comparisons
sequentially on the same machine and summarize medians, retaining raw samples.

The optional Node-only `--workflow` case adds a separate Repo-level path using the
same synthetic fixture and test database: `drainSyncWorkspace` followed by the
scheduled one-time reconciliation rescan. It uses `createSyncResolver` with an
in-memory key store and a generated workspace key, measures both phases and their
SQL/key/derivation calls, and records Repo invalidation counters. The scheduled
phase is fenced on its reconciliation-marker read before `awaitReconcileRescans`
drains the fired job. It excludes app startup, React, device storage, and network
sync; no query handles are registered, so the invalidation counter is expected to
remain zero in this harness. WebKit remains focused on the lower-level materializer
path.

## Measured comparison

Measured 2026-10-21 on the same desktop, sequentially, with one warmup and
three measured repetitions per case. Before: `be54e8e7de4`; optimized:
PR #1380, including retryable key-store failure handling. Both versions ran
the same benchmark code and validation.
WebKit reported Safari 26.4. These are local test-database results.

| Runtime / case | Records | Before median | After median | Speedup |
| --- | ---: | ---: | ---: | ---: |
| WebKit, encrypted initial | 1,000 | 4,128 ms | 216 ms | 19.1x |
| WebKit, plaintext initial | 1,000 | 694 ms | 189 ms | 3.7x |
| WebKit, encrypted echo/repass | 1,000 | 4,496 ms | 71 ms | 63.3x |
| WebKit, plaintext echo/repass | 1,000 | 31 ms | 31 ms | unchanged |
| Node, encrypted initial | 3,000 | 1,592 ms | 455 ms | 3.5x |
| Node, plaintext initial | 3,000 | 1,359 ms | 326 ms | 4.2x |
| Node, encrypted echo/repass | 3,000 | 244 ms | 156 ms | 1.6x |
| Node, plaintext echo/repass | 3,000 | 42 ms | 40 ms | similar |

WebKit encrypted-initial samples were 4,128 / 3,529 / 4,892 ms before and
216 / 216 / 243 ms after. Median key lookup time fell from 3,025 ms for
1,000 reads to 3 ms for one read. Median phase one fell from 3,225 to 47 ms.
Total SQLite calls fell from 1,398 to 425: inserts dropped from 1,000 to 27;
per-row derived-column writes and alias lookups still run. The write transaction
median fell from 678 to 171 ms.

Node isolates the database improvement because its key is already in memory.
Its 3,000-row workload reduced insert calls from 3,000 to 81 and total SQL calls
from 4,194 to 1,275. The encrypted write transaction median fell from 1,373 to
317 ms; phase one fell from 219 to 139 ms.

The WebKit echo baseline varied from 2,865 to 4,520 ms. Two samples included an
approximately one-second transaction wait outside individual SQL timings;
its cause is not established. Treat that case's ratio as noisy. The initial
materialization improvement also appears in every sample and in the Node run.
All samples validated the original values, derived targets/field bits, zero
remaining staging flags, and zero uploads.

Key lookup failures abort the materialization window before its write transaction,
leaving the delivery queued for retry. Per-row quarantine is reserved for ciphertext
decode failures. A regression test fails the first key read, verifies that the queue
and local table are untouched, then retries the same delivery successfully.

## Follow-up: batch arrival derivation and reuse a completed scan

Measured 2026-10-21 with the same machine, fixture, and three measured samples
per case. Baseline production source is `origin/master` `772111c`; optimized
source is `0acb0c4` plus the joined stamp update (`UPDATE … FROM stamps`) that
passed the final targeted plan test. Before and after captures ran sequentially
in adjacent pairs. Each table cell gives median wall time and the full sample
range. SQL counts are exact; wall time includes the local SQLite worker and is
specific to this synthetic fixture.

| Runtime / case | Records | Before ms (range) | After ms (range) | SQL calls before → after |
| --- | ---: | ---: | ---: | ---: |
| Node, plaintext initial | 3,000 | 356.44 (356.36–357.81) | 222.14 (214.66–227.51) | 1,275 → 141 |
| Node, encrypted initial | 3,000 | 492.59 (491.81–503.79) | 360.89 (358.77–361.03) | 1,275 → 141 |
| Node, plaintext echo/repass | 3,000 | 45.58 (41.39–45.73) | 47.52 (44.22–49.92) | 33 → 33 |
| Node, encrypted echo/repass | 3,000 | 177.68 (175.30–185.66) | 184.75 (177.40–203.35) | 33 → 33 |
| WebKit, plaintext initial | 1,000 | 238 (223–260) | 122 (112–124) | 425 → 47 |
| WebKit, encrypted initial | 1,000 | 266 (259–267) | 150 (142–167) | 425 → 47 |
| WebKit, plaintext echo/repass | 1,000 | 42 (39–46) | 37 (37–38) | 11 → 11 |
| WebKit, encrypted echo/repass | 1,000 | 82 (81–83) | 80 (77–81) | 11 → 11 |

The initial materialization batches now resolve alias references in one CTE
query per window and stamp derived columns in joined batches. At 3,000 Node rows,
alias lookups fell from 231 individual queries to 3 batched queries, and stamp
writes fell from 924 row updates to 6 batched statements. WebKit's 1,000-row
case fell from 77 alias queries and 308 row updates to 1 alias query and 2
batched stamp statements. The no-op echo case kept the same total SQL count.

The Repo workflow case measures the first complete `drainSyncWorkspace` and the
scheduled reconciliation job that follows it:

| Workflow phase | Before ms (range) | After ms (range) | Full scans | SQL calls | Key reads | Derivation SQL calls |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Initial drain | 624.46 (612.26–664.61) | 349.95 (347.47–353.26) | 1 → 1 | 1,277 → 144 | 6 → 6 | 1,155 → 9 |
| Scheduled rescan | 170.85 (170.72–172.54) | 1.60 (1.51–1.65) | 1 → 0 | 30 → 1 | 6 → 0 | 0 → 0 |

The clean initial drain now records the completion marker. The scheduled job
reads that marker and skips the repeated workspace scan. Both workflow versions
validated 3,000 materialized rows, zero unapplied staging rows, zero uploads,
924 derived reference targets, and 231 field forms. Invalidation counters were
zero because this benchmark registers no query handles; the Repo observer and
its invalidation path ran, but the fixture had no subscribers to notify.

One after-only 100,000-row encrypted initial sample completed in 13,023.71 ms
(7,678 rows/s), with 4,700 SQL calls and 100 key reads. Validation passed for all
100,000 rows, with zero backlog or uploads, 30,771 reference targets, and 7,692
field forms. A previous 15.85-second scale sample exists, but it was not captured
as a paired before/after run, so treat this as scale context only.

Raw paired reports are `tmp/followup-native-before-adjacent.json`,
`tmp/followup-native-after-final.json`, `tmp/followup-webkit-before-adjacent.json`,
`tmp/followup-webkit-after-final.json`, `tmp/followup-workflow-before-adjacent.json`,
and `tmp/followup-workflow-after-final.json`. The 100k report is
`tmp/followup-native-100k-after-final.json`.

The clean baseline snapshot is `tmp/followup-baseline-final`, extracted from
`772111c`; its production source files are unchanged. The baseline benchmark core
keeps that revision's original single-alias SQL and `getOptional` lookup. The
archive-only compatibility diff is retained at `tmp/followup-baseline-shim.diff`:
it exports the existing SQL instrumentation wrapper and copies `onChange` across
its wrapper so the Repo workflow can start, and allows the archive's symlinked
shared `node_modules` directory through Vite's file server. The optimized runs
use the shared production lookup factory and joined stamp SQL.

An earlier paired capture overlapped an independent full Vitest run and showed
inflated native times; those raw reports remain in `tmp/followup-*-quiet.json`
and the earlier `tmp/followup-*-before.json` files, but are not used above. The
benchmark runner could not inspect other processes, so unrelated load cannot be ruled
out for the adjacent captures either. The tight sample ranges and exact SQL
counts support the work reduction; use timings as local comparisons, not device
throughput predictions.

## Variant matrix: where the initial write transaction goes

`bench-materialize.ts` takes variant flags; with none of them its output is
unchanged.

- `--modes none,e2ee`, `--scenarios initial,echo-repass`: run a subset.
- `--window N`: drain window size (production: 1,000).
- `--random-ids`: scatter the fixture's ids across the key space, as real
  UUIDs are. The default fixture's ids are sequential, so every index insert
  appends; that is the best case and not what a device sees.
- `--drop-triggers a,b`: drop the named triggers before the run.
- `--rebuild-derived`: after the pass, time one set-based rebuild of each
  derived table (for use with the insert triggers dropped).

Measured 2026-11-19, Node test DB, 100,000 encrypted rows, `initial` scenario,
two samples each after one warmup, run sequentially. The machine was under
heavy unrelated load throughout (load average 6–10 on 12 cores), so absolute
times are inflated and two samples of one variant differ by up to 6 s. Read
the large differences; the ones of a few seconds are not resolved.

| Variant | Wall ms (two samples) | Write tx ms | Rows/s |
| --- | ---: | ---: | ---: |
| A: sequential ids (the earlier baseline) | 13,057 / 14,242 | 8,671 / 9,686 | 7,659 / 7,022 |
| B: `--random-ids` | 25,763 / 32,507 | 21,644 / 26,770 | 3,882 / 3,076 |
| C: B + drop `blocks_row_event_insert` | 26,238 / 24,360 | 20,507 / 19,570 | 3,811 / 4,105 |
| D: B + drop `blocks_fts_insert` | 23,064 / 24,390 | 18,257 / 19,563 | 4,336 / 4,100 |
| E: B + drop `blocks_alias_insert`, `blocks_type_insert` | 26,395 / 27,363 | 21,677 / 22,530 | 3,789 / 3,655 |
| F: B + drop all four, then rebuild | 17,327 / 17,632 | 12,375 / 12,797 | 5,771 / 5,672 |
| G: B + `--window 5000` | 20,343 / 20,133 | 15,854 / 15,418 | 4,916 / 4,967 |
| H: B + `--window 20000` | 18,131 / 18,243 | 13,531 / 13,388 | 5,515 / 5,482 |

Phase one (reads, gates, decrypt) stayed at 4.1–5.7 s in every variant.

F's set-based rebuild, run with the production backfill statements, took
1.1–1.3 s in total: `blocks_fts` 869 / 1,065 ms, `blocks_fts_rowids`
145 / 140 ms, `block_aliases` 50 / 49 ms, `block_types` 31 / 31 ms. Rebuilt
row counts matched a triggers-on run. The fixture has no
`$.types`, so the `block_types` rebuild ran over nothing.

What the matrix shows:

- Scattered ids roughly double the wall time and take the write transaction
  to 2–3x. Every earlier figure in this file used sequential ids; that they
  understate a real device by a similar factor is reasoned from this one
  comparison, not measured on a device.
- A larger window helps without touching the upsert: the multi-row upsert's
  summed time was the same in B, G and H (8.2–9.9 s), while the write
  transaction fell from 21.6–26.8 s to 13.4 s at 20,000. The difference is
  outside the timed statements. Per-transaction cost (commit) is the likely
  place; that was not broken down.
- No single trigger is the cost. Dropping the row-event trigger or the alias
  and type triggers is within noise. Dropping the FTS trigger took the
  multi-row upsert's summed time from 8.2–9.9 s to 5.7–6.0 s (per-statement
  timings from the run output, not in the table; the write-transaction
  column alone does not separate D from B).
- Dropping all four and rebuilding (F) is about a third faster than B, but it
  is not a like-for-like pass: reference derivation resolves through
  `block_aliases`, so with `blocks_alias_insert` gone it resolved 693 of 924
  targets in a 3,000-row check, and the rebuild does not repair them. E and F
  run with that validation skipped (`skippedDerivedReferenceValidation` in
  the output) and did less lookup work than a real pass would.

Not measured here: the WebKit/OPFS runner with these flags, windows and
dropped triggers combined, and any device.

## Cache-bound matrix: a database much larger than its page cache

A real first sync of a large workspace (Chromium, the write-ahead VFS) ran at
140–210 rows/s where the figures above say thousands: the database was 4.5 GB
against a 256 MB page cache, about 3% cached, and the browser was doing about
35 single-page reads per materialized row. Every earlier run in this file fits
its whole fixture in cache.

Flags added for this, in both runners:

- `--cache-kb N`: total page cache, split over the connections as production
  splits it. The output's `cache` block reports the pragma read back from
  writer and reader, the page count, and the cached fraction.
- `--drop-indexes`: drop every secondary index on `blocks` before the pass;
  with `--rebuild-derived`, re-create each afterwards, timed.
- Browser runner only: `--browser chromium|webkit`, `--vfs
  coop-sync|write-ahead`, and the variant flags the Node runner has.
  `summarize-materialize.mjs` prints one line per sample from either runner.

Measured 2026-11-20: headless Chromium, `OPFSWriteAheadVFS` (writer plus one
reader), 150,000 encrypted rows with scattered ids, `initial` scenario, one
sample after one warmup, variants run one at a time. The finished database is
510 MB (127,423 pages); the cap is `--cache-kb 15000`, 3% of it. The machine
was shared (load average 8–14 at each start; variant F's run overlapped
another job and ended at 33), so read differences of tens of percent, not
single percents.

| Variant | Wall s | Write tx s | Upsert s | Rows/s | Rebuild s |
| --- | ---: | ---: | ---: | ---: | ---: |
| A: cache larger than the file | 70.7 | 47.6 | 12.8 | 2,121 | |
| B: capped at 3% | 97.8 | 75.4 | 51.8 | 1,534 | |
| C: B, cache 4x larger (12%) | 77.5 | 56.3 | 15.4 | 1,934 | |
| D: B + `--window 5000` | 66.7 | 54.7 | 43.6 | 2,250 | |
| E: B + `--window 20000` | 59.2 | 50.4 | 41.6 | 2,534 | |
| F: B + drop `blocks_row_event_insert` | 75.4 | 56.1 | 36.0 | 1,989 | |
| G: B + `--drop-indexes` | 69.6 | 52.5 | 34.2 | 2,156 | 2.1 |
| H: E + drop `blocks_row_event_insert` | 49.1 | 41.4 | 33.2 | 3,053 | |
| I: G + drop `blocks_row_event_insert`, `blocks_fts_insert` | 38.8 | 25.1 | 9.7 | 3,867 | 5.9 |
| J: I + `--window 20000` | 23.5 | 15.8 | 7.9 | 6,383 | 5.3 |

"Upsert" is the summed time of the multi-row `INSERT INTO blocks` statements,
triggers included. "Rebuild" is the set-based backfill of the derived tables
plus re-creating the dropped indexes: all twelve indexes take 1.4–1.7 s
together, `blocks_fts` 3.7–3.8 s where its trigger was dropped.

What it shows:

- The cap is reproduced in the work, not in the wall clock. Capping the cache
  quadruples the upsert time (12.8 s to 51.8 s) but slows the run only 1.4x,
  where the device was slower than its in-cache rate by an order of magnitude.
  The likely reason, not measured: a miss here is a read from a fast local
  disk, and there it was a read through a sandboxed network filesystem. So
  rank the variants by upsert time; the wall-clock ratios understate what a
  slow-disk device would see.
- Each change alone is worth 20–40%, and they compound: dropping the indexes,
  the row-event trigger and the FTS trigger and using 20,000-row windows (J)
  is 3.4x faster than B including its rebuild, and faster than the uncapped
  run. Its upsert time is 6.6x lower.
- Window size and the row-event trigger alone (H) reach 2x with no rebuild
  step.
- A larger cache (C) buys back most of the upsert time, which is the direct
  evidence that the cost is misses.

Not measured: more than one sample per variant, WebKit, a database at the
device's scale, or any slow-disk machine.

## Deferred search index under the bulk hold

`--bulk-load` (either runner) runs the production bulk hold: every window
carries the bulk scope, so no row-event create is written and the search-index
insert is deferred to `blocks_fts_owed`, and `buildDeferredSearchIndex` runs
once after the last window, inside the wall time (`deferredIndexMs`).
`--per-row-fts` with it restores the per-row search trigger under the same
scope: the hold as it was before the deferral, and the baseline for it.
(`--drop-triggers blocks_row_event_insert` is not that baseline: without the
bulk scope it still logs every derived-column stamp.)

Measured 2026-11-21: headless Chromium, `OPFSWriteAheadVFS`, 150,000 encrypted
rows with scattered ids, `initial`, `--cache-kb 15000` (4% of the file),
`--window 20000`, runs interleaved, load average 8–45.

| Variant | Rows/s | Upsert s | Deferred build s |
| --- | ---: | ---: | ---: |
| `--bulk-load --per-row-fts` (the hold before) | 3,095 / 2,501 / 3,038 / 2,676 | 33.8 / 42.5 / 34.3 / 38.5 | |
| `--bulk-load` | 3,743 / 3,794 | 19.9 / 20.6 | 4.6 / 4.7 |
| `--bulk-load --drop-indexes` | 5,560 / 5,300 | 8.4 / 9.1 | 3.8 / 3.8 |

`--bulk-load`'s rows/s includes its build. The `--drop-indexes` row was taken
with an earlier build (rowids in id order, about 0.9 s faster) and has the
1.4–1.5 s of re-creating the twelve indexes added to its wall time by hand
(the runner reports it in `recreateIndexMs` only); its `--rebuild-derived`
backfills are not counted, since production would not run them.

So the deferral is worth about 1.25–1.4x, and dropping `blocks`' secondary
indexes during the load would be worth about 1.4x on top. The indexes are not
dropped: they are shared by every workspace on the device, and several
production queries name one with `INDEXED BY`, which SQLite refuses at prepare
time when the index is missing (one of them, the alias re-derive drain, is
scheduled during a first drain).

The build allocates FTS rowids in arrival order, as the per-row trigger does.
An earlier version allocated them in id order: the index came out the same
size, but FTS5 keys doclists by rowid, and a rare-term MATCH on the fixture
ran 3-4x slower at 150k and 8x slower at 1.2M (0.38 to 3.0 ms). Merging or
optimizing the segments afterwards did not recover it; arrival order did.

The build at the device's scale, on Node (better-sqlite3, a 12-core laptop,
128 MB of cache on the writer, as production gives the writer of its 256 MB;
Node also serves misses from the OS page cache): 1,200,000 owed rows build in
23.1–23.3 s, in 50,000-row transactions (one transaction took 28.7 s under the
same load). Chromium took about twice Node's time at 150k, so a 1.2M build there
is likely nearer a minute; that figure is reasoned, not measured.

## Page reads per row: the cache-bound drain by statement

Wall time on a laptop SSD understates a cache-bound drain and moves with machine
load (the runs above shared the machine at load averages of 8–45). A device whose
database outgrows its page cache is bound by page I/O, so
`materialize-page-reads.ts` counts it:

```sh
pnpm exec vite-node --config vitest.config.ts scripts/bench/materialize-page-reads.ts -- \
  --records 150000 --cache-kb 32000 --window 20000 --bulk-load
```

It runs the production materializer over the fixture above (scattered ids), as
the observer's queue drain does: windows read from `blocks_synced_changes` by
seq, consumed after each window, then the deferred search-index build. The
schema is production's (`initializeClientDatabase`). The database is
`node:sqlite` with a writer and a reader connection on one file in rollback-journal
mode, which is Chromium's setup: its write-ahead VFS opens a writer plus one
reader and refuses WAL files, keeping its own log under SQLite. Other browsers
run one connection with the whole cache, which the probe does not model. A small
extension (`page-reads/cachestat.c`, compiled on first use with the system C
compiler) reads `sqlite3_db_status`'s cache-miss and cache-write counters around
every statement, triggers included. Counts are exact and the same on every run
of the same code, so two variants compare by their counts, whatever else the
machine is doing.

The cache is scaled with the fixture: production gives about 1.2M rows 256 MB,
so 150k rows get 32 MB and 600k get 128 MB, split as `src/data/pageCacheBudget.ts`
splits it (`--writer-share` overrides). The table below predates the 3/4 split
and ran with the even one, except its last row. The finished file is about ten times the cache. Flags are listed in the file
header.

How these counts relate to #1771's device figure of about 35 reads and 12 writes
per row: that figure counted read syscalls, not pager misses; it was taken
before the bulk hold, its 20k windows and the deferred search index; its file
held about 3.8 KB per row (oplog and `row_events` included) against the
fixture's 2.1 KB; and about 6% of it was cached against 10% here. The staging
and block b-trees per row are close to the device's (`blocks_synced` 535 against
550 bytes).

Not modeled: PowerSync's download writing the staging table on the same writer
while the drain runs, the oplog's pages, the UI's live queries on the reader,
journal and log I/O (a write here is a database page), and a disk whose reads
are slow. The fixture's references point at the previous row, so alias lookups
find hot pages; and its parents repeat for eleven consecutive rows and its
timestamps rise with arrival, so `idx_blocks_parent_order` and
`idx_blocks_workspace_recent` are cheaper here than on a real workspace, and
the upsert's share below is a lower bound.

### Measured, 2026-12-02 (encrypted rows, 20k bulk windows)

Pages per materialized row: reads (cache misses) and writes (spills and
commits). `master` is the code before the staging-rowid change.

| Rows / cache | Variant | Reads (writer + reader) | Writes | Page I/O |
| --- | --- | ---: | ---: | ---: |
| 150k / 32 MB | `master` | 4.95 (4.66 + 0.29) | 2.33 | 7.28 |
| 150k / 32 MB | staging by rowid in the write tx | 3.59 (3.30 + 0.29) | 2.22 | 5.81 |
| 600k / 128 MB | `master` | 5.48 (4.78 + 0.70) | 2.78 | 8.26 |
| 600k / 128 MB | staging by rowid in the write tx | 3.97 (3.27 + 0.70) | 2.78 | 6.75 |
| 600k / 128 MB | the same, `nonempty_properties` and `workspace_recent` built after the pass (#1945) | 3.13 (2.43 + 0.70) | 1.86 | 4.99 |
| 600k / 128 MB | the same, 3/4 of the same 128 MB to the writer (#1946) | 2.62 (1.80 + 0.83) | 2.26 | 4.88 |

Where `master` reads at 600k, per row: the `blocks` upsert 1.51 (and 1.15
writes); the `needs_apply` UPDATE 1.07; the staging reads by id 0.51 on each
connection; the deferred search-index build 0.81, mostly FTS5's own segment
merges; the change-queue delete 0.33 (and 0.31 writes), which dropping
`idx_blocks_synced_changes_id_op` takes to almost nothing; the derived-column
stamps 0.32. That the upsert's cost is index maintenance on keys a random id
scatters is reasoned (the ledger is per statement, not per b-tree), backed by
dropping one index at a time at 150k, which moved the upsert most for
`idx_blocks_workspace_nonempty_properties`.

What changed and why it reads less:

- The `needs_apply` UPDATE ran after the upserts, by id. The window's staging
  pages had been read moments before, but the upserts' index writes evicted
  them, so each row's flag cost a page read again. It now runs before the
  upserts, by the rowids just read: 1.07 → under 0.01.
- The in-transaction staging re-read probed `blocks_synced`'s id index once per
  row. It now reads by the rowids Phase 1 saw: a window's rows arrived together,
  so they sit on a few contiguous table pages. 0.51 → 0.14.

The reader connection starts every read transaction with an empty cache while
anything else commits: SQLite discards a connection's whole page cache when
another connection has changed the file, whatever it changed (measured with the
same extension, native SQLite, in both rollback and WAL modes; that Chromium's
VFS behaves the same is reasoned from SQLite's pager, not measured). During a
drain the writer commits every window, so the reader's half of the budget held
about one window's reads and nothing across windows. Moving budget to the
writer saves the most reads of the two levers; in total page I/O they are even.

Production now gives the writer 3/4 of the budget all the time, not only during
a bulk load (#1946). An idle pool hands a read to the reader (measured with
PowerSync's own pool primitives: 20 reads of 20), so the UI's reads now get a
quarter of the budget where they had half. That costs only while nothing
commits: any commit empties the reader's cache, whatever its size (reasoned,
not measured). A split switched on for a
load and back off after it would leave the writer's WebAssembly heap at its
grown size, since such a heap never shrinks, while the reader grew back to half:
more than the budget in all (reasoned, not measured on a device).

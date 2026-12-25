/** Client-side SQLite schema additions on top of the PowerSync-managed
 *  `blocks` table. None of these tables are synced — they're the local
 *  mechanism for tx context, per-row audit, per-tx audit, upload routing,
 *  and local side indexes. The client-only triggers live here too —
 *  server-side Postgres has no `powersync_crud` and no need for any of
 *  them. See data-layer-redesign §4.2 / §4.3 / §4.4 / §4.5 / §4.1.1.
 *
 *  Run from `repoProvider.ts` after PowerSync's own schema initialization:
 *
 *      for (const stmt of CLIENT_SCHEMA_STATEMENTS) {
 *        await db.execute(stmt)
 *      }
 */

import { ChangeScope, UI_STATE_SCOPES } from '@/data/api/changeScope.js'
import {
  ALIAS_COLLISION_RAISE_PREFIX,
  PARENT_DELETED_RAISE_PREFIX,
  RAISE_FIELD_SEP_SQL,
} from './raiseProtocol'
import {
  BLOCK_LOCAL_COLUMN_NAMES,
  BLOCKS_TABLE_COLUMN_NAMES,
  STAGING_LOCAL_COLUMNS,
  buildBlockSnapshotJsonSql,
} from '@/data/blockSchema.js'
import { SEED_STAGING_NEEDS_APPLY_SQL } from './syncObserver/reconcile.js'
import type { LocalSchemaAnalyzeTable } from '../facets.ts'

// ============================================================================
// Tables
// ============================================================================

/** Single-row table. Triggers read it via
 *  `(SELECT … FROM tx_context WHERE id = 1)`. Why not a TEMP table:
 *  triggers in `main` schema cannot reference `temp.X` tables. The
 *  TxEngine sets all fields at the start of `writeTransaction`
 *  and clears them (back to NULL) at the end.
 *
 *  `tx_seq` is the integer tx-grouping key the upload-routing triggers
 *  copy into `ps_crud.tx_id`. PowerSync's `getNextCrudTransaction()`
 *  groups CRUD entries by `ps_crud.tx_id`; without it, a multi-row
 *  `repo.tx` uploads as N separate server-side transactions. The text
 *  `tx_id` (above) is what `row_events` records — distinct because
 *  audit doesn't need integer grouping and the text form is friendlier
 *  for log inspection. */
export const CREATE_TX_CONTEXT_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS tx_context (
    id       INTEGER PRIMARY KEY CHECK (id = 1),
    tx_id    TEXT,
    tx_seq   INTEGER,
    user_id  TEXT,
    scope    TEXT,
    source   TEXT,
    group_id TEXT
  )
`

/** Idempotent seed of the single row. Re-runs are no-ops. */
export const SEED_TX_CONTEXT_ROW_SQL = `
  INSERT OR IGNORE INTO tx_context (id) VALUES (1)
`

/** Per-row audit / change-history log. Trigger-written on every change to
 *  `blocks` — local (`repo.tx`) and sync-applied (observer materialize) alike
 *  — capturing the full before/after row state; an update that moves only the
 *  row version (`updated_at`) is not a change. `tx_id` = NULL
 *  for sync-applied writes (see the COALESCE / CASE in the row_events triggers
 *  below); `source` distinguishes 'user' from 'sync'.
 *
 *  This is the substrate for local change history / time-travel, and the ONLY
 *  place an INCOMING sync change is durably recorded — `command_events` covers
 *  local `repo.tx` operations only (mutator-grain), never sync apply. Nothing
 *  reads `row_events` for invalidation (the Layout B observer owns that); its
 *  readers are the agent-runtime history views and db-mirror's change marker.
 *
 *  Intentionally unbounded — full history is kept and never auto-trimmed. Any
 *  retention policy is a future opt-in, never a silent drop (preserving user
 *  history is paramount). Client-only; never synced. */
export const CREATE_ROW_EVENTS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS row_events (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    tx_id       TEXT,
    block_id    TEXT NOT NULL,
    kind        TEXT NOT NULL,
    before_json TEXT,
    after_json  TEXT,
    source      TEXT NOT NULL,
    created_at  INTEGER NOT NULL,
    group_id    TEXT
  )
`

export const CREATE_ROW_EVENTS_TX_INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS idx_row_events_tx
  ON row_events (tx_id)
`

export const CREATE_ROW_EVENTS_BLOCK_INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS idx_row_events_block
  ON row_events (block_id, created_at DESC)
`

export const CREATE_ROW_EVENTS_CREATED_INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS idx_row_events_created
  ON row_events (created_at DESC)
`

/** Per-tx metadata. One row per `repo.tx` invocation. Sync-applied writes
 *  don't go through `repo.tx` and therefore don't produce
 *  `command_events`. */
export const CREATE_COMMAND_EVENTS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS command_events (
    tx_id         TEXT PRIMARY KEY,
    description   TEXT,
    scope         TEXT NOT NULL,
    user_id       TEXT NOT NULL,
    workspace_id  TEXT,
    mutator_calls TEXT NOT NULL,
    source        TEXT NOT NULL,
    created_at    INTEGER NOT NULL
  )
`

export const CREATE_COMMAND_EVENTS_CREATED_INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS idx_command_events_created
  ON command_events (created_at DESC)
`

export const CREATE_COMMAND_EVENTS_WORKSPACE_INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS idx_command_events_workspace
  ON command_events (workspace_id, created_at DESC)
`

/** Trigger-maintained side index of `(workspace_id, alias) → block_id`,
 *  derived from the `alias` entry in each live block's `properties_json`.
 *
 *  Local-only: the table is fully derivable from `blocks.properties_json`
 *  so it is not synced — PowerSync's CRUD-apply path writes through
 *  `BLOCKS_RAW_TABLE.put` (an `INSERT … ON CONFLICT DO UPDATE`) which
 *  fires our INSERT/UPDATE triggers, populating this table on incoming
 *  sync the same way local writes do.
 *
 *  Soft-delete: triggers keep block_aliases empty for blocks where
 *  `deleted = 1`. Hard-delete (the DELETE row_event trigger on blocks
 *  is reserved for future purges) also clears via the DELETE trigger
 *  here. Restoring a tombstone (`UPDATE deleted = 1 → 0`) re-fires the
 *  UPDATE trigger and re-populates from `properties_json`.
 *
 *  PRIMARY KEY (block_id, alias): a value the block's list repeats is one
 *  row, so every writer deduplicates (the triggers with `SELECT DISTINCT`,
 *  the backfill with `INSERT OR IGNORE`).
 *  `alias` is stored verbatim (case preserved); `alias_lower` is the
 *  pre-computed `LOWER(alias)` so case-insensitive autocomplete doesn't
 *  re-evaluate `LOWER()` per row.
 */
export const CREATE_BLOCK_ALIASES_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS block_aliases (
    block_id     TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    alias        TEXT NOT NULL,
    alias_lower  TEXT NOT NULL,
    PRIMARY KEY (block_id, alias)
  )
`

/** Case-sensitive exact-match path: parseReferences `lookupAliasTarget`
 *  and `findBlockByAliasInWorkspace`. */
export const CREATE_BLOCK_ALIASES_WS_ALIAS_INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS idx_block_aliases_ws_alias
  ON block_aliases (workspace_id, alias)
`

/** Tiny key/value table for local, per-device schema state. Most rows are
 *  one-shot bootstrapping MARKERS whose presence is the whole payload and whose
 *  `value` is NULL; a few carry a `value` blob. Local-only either way — these
 *  describe derived state on THIS device, not anything the server cares about.
 *
 *  Why a dedicated table instead of "is block_aliases empty?": a
 *  legitimately empty workspace, or a workspace whose user removed
 *  every alias, would otherwise re-trigger the full backfill scan on
 *  every launch — which is exactly what the LIMIT 1 short-circuit was
 *  meant to avoid. The marker captures "we ran the backfill once for
 *  this schema version" directly.
 *
 *  Every marker INSERT names its columns explicitly, so adding a column here
 *  never has to touch them. */
export const CREATE_CLIENT_SCHEMA_STATE_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS client_schema_state (
    key           TEXT PRIMARY KEY,
    completed_at  INTEGER NOT NULL,
    value         TEXT
  )
`

/** Idempotent local migration adding `client_schema_state.value` on a device
 *  whose table predates it (CREATE TABLE IF NOT EXISTS above is a no-op there).
 *  Same shape as `ensureBlockUserUpdatedAtColumn` — no backfill, because an
 *  absent value reads as "no baseline recorded yet", which is the correct
 *  starting state for every existing install. */
export const ensureClientSchemaStateValueColumn = async (db: {
  execute: (sql: string) => Promise<unknown>
  getAll: <T>(sql: string) => Promise<T[]>
}): Promise<void> => {
  const columns = await db.getAll<{name: string}>('PRAGMA table_info(client_schema_state)')
  if (columns.some(column => column.name === 'value')) return
  try {
    await db.execute('ALTER TABLE client_schema_state ADD COLUMN value TEXT')
  } catch (error) {
    // PRAGMA-then-ALTER is a TOCTOU across tabs, and this DB is explicitly
    // multi-tab: both can read "no column" before either alters, and the loser
    // throws. Its boot is memoized on the rejection, so that tab stays broken
    // until a reload. The winner's column is exactly what we wanted, so treat
    // the duplicate as success — anything else still propagates.
    if (!/duplicate column/i.test(error instanceof Error ? error.message : String(error))) {
      throw error
    }
  }
}

/** Case-insensitive substring/prefix path for alias autocomplete. */
export const CREATE_BLOCK_ALIASES_WS_ALIAS_LOWER_INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS idx_block_aliases_ws_alias_lower
  ON block_aliases (workspace_id, alias_lower)
`

export const DROP_BLOCKS_WORKSPACE_TYPE_INDEX_SQL = `
  DROP INDEX IF EXISTS idx_blocks_workspace_type
`

/** Litter from the marker-based ANALYZE trigger `PRAGMA optimize` replaced. Every
 *  client that ran that build carries exactly one `analyze_index_set:<fnv1a>`
 *  row; nothing reads it any more. Swept rather than left because a future
 *  marker family reusing the prefix would otherwise inherit a stale row and read
 *  it as current. `_` is a LIKE wildcard and the prefix has two, so the match is
 *  escaped — unescaped it could reach a key like `analyzeXindexXset:…`.
 *
 *  A no-op DELETE over a table with a handful of rows, so it is cheaper to leave
 *  in the boot statements than to build a one-shot marker for. */
export const DROP_ANALYZE_INDEX_SET_MARKERS_SQL = String.raw`
  DELETE FROM client_schema_state WHERE key LIKE 'analyze\_index\_set:%' ESCAPE '\'
`

/** Trigger-maintained membership index over `properties_json.$.types`.
 *  This replaces the old scalar `$.type` expression index: SQLite
 *  cannot expression-index array membership directly, so by-type
 *  queries join through this local side table. */
export const CREATE_BLOCK_TYPES_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS block_types (
    block_id     TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    type         TEXT NOT NULL,
    PRIMARY KEY (block_id, type)
  )
`

export const CREATE_BLOCK_TYPES_TYPE_WORKSPACE_INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS idx_block_types_type_workspace
  ON block_types (type, workspace_id)
`

/** Stable integer rowids for `blocks_fts`.
 *
 *  FTS5 rows are keyed by integer `rowid`, but `blocks.id` is a string
 *  UUID. Deleting/updating by an UNINDEXED `block_id` column would scan
 *  the whole FTS table on every content edit, so this tiny local map
 *  gives each block a stable integer key that triggers can use for
 *  O(log n) lookup + rowid-targeted FTS maintenance.
 *
 *  Local-only and fully derivable. Soft-deletes keep the mapping so a
 *  later restore reuses the same FTS rowid; hard-deletes clear it. */
export const CREATE_BLOCKS_FTS_ROWIDS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS blocks_fts_rowids (
    fts_rowid  INTEGER PRIMARY KEY,
    block_id   TEXT NOT NULL UNIQUE
  )
`

/** Trigger-maintained trigram FTS5 index over live `blocks.content`.
 *
 *  `trigram` preserves the old substring-search capability of
 *  `LIKE '%query%'` while moving the search onto an index. The
 *  workspace/block id columns are stored for filtering and joining but
 *  are not indexed as text terms. */
export const CREATE_BLOCKS_FTS_TABLE_SQL = `
  CREATE VIRTUAL TABLE IF NOT EXISTS blocks_fts USING fts5(
    content,
    workspace_id UNINDEXED,
    block_id UNINDEXED,
    tokenize = 'trigram case_sensitive 0'
  )
`

/** `blocks` rows inserted by a bulk load and not yet in `blocks_fts` — see
 *  `blocks_fts_insert_deferred`. Empty outside a bulk drain.
 *
 *  No key and no index, so recording a row appends to the table's last page
 *  instead of touching a random leaf of a uuid-keyed tree, which is the cost
 *  the deferral exists to avoid. An id can appear twice (deleted and
 *  re-inserted within a load); the build de-duplicates. */
export const CREATE_BLOCKS_FTS_OWED_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS blocks_fts_owed (
    block_id TEXT NOT NULL
  )
`

/** Quarantine for `ps_crud` rows whose upload the server refused with a
 *  permanent error (FK violation, RLS denial, insufficient privilege,
 *  4xx that can't recover on retry). The PowerSync upload handler moves
 *  rejected txs here so the queue can keep draining instead of blocking
 *  on a write that will never succeed; the row preserves enough context
 *  for a later UI surface ("N changes couldn't sync") and post-hoc
 *  inspection.
 *
 *  Local-only — the server has no view of what its own rejections
 *  looked like from the client side, and these rows reference the
 *  client's `ps_crud.id` which doesn't exist on the server anyway. */
export const CREATE_PS_CRUD_REJECTED_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS ps_crud_rejected (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    original_id   INTEGER NOT NULL,
    tx_id         INTEGER NOT NULL,
    data          TEXT NOT NULL,
    error_code    TEXT,
    error_message TEXT,
    rejected_at   INTEGER NOT NULL
  )
`

export const CREATE_PS_CRUD_REJECTED_REJECTED_AT_INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS idx_ps_crud_rejected_rejected_at
  ON ps_crud_rejected (rejected_at DESC)
`

export const CREATE_PS_CRUD_REJECTED_TX_ID_INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS idx_ps_crud_rejected_tx_id
  ON ps_crud_rejected (tx_id)
`

/** Forget the last write checkpoint the sync stream showed, on every enqueue,
 *  as PowerSync's own crud path does. A remembered id from before the write
 *  could already meet the target the next upload sets, if the service's counter
 *  restarted (its storage wiped, or a new instance), and release a checkpoint
 *  cut before the upload landed. On the queue rather than its writers, so a
 *  direct enqueue (the rejected-upload retry) forgets too.
 *
 *  The keys are the core's internal state: `writeCheckpointGate.test.ts` drives
 *  the real core, so a rename fails there rather than silently disarming this.
 *  Retire it once uploads enqueue through `powersync_crud`, which does this
 *  itself. */
export const CREATE_PS_CRUD_FORGET_SEEN_CHECKPOINT_TRIGGER_SQL = `
  CREATE TRIGGER IF NOT EXISTS ps_crud_forget_seen_checkpoint
  AFTER INSERT ON ps_crud
  BEGIN
    DELETE FROM ps_kv
    WHERE key IN ('last_seen_checkpoint_request_id', 'last_applied_checkpoint_request_id');
  END
`

/** Mark a queued delivery this device has since written over. A row staged
 *  before the write cannot contain it, so the drain must not apply that row
 *  even once the upload is acknowledged; one staged after it does contain it,
 *  because the core holds every checkpoint cut before an acknowledged upload
 *  (`writeCheckpointGate.test.ts`). On the upload queue rather than on
 *  `blocks`, because only a write that uploads has the row delivered again. */
export const CREATE_PS_CRUD_MARK_WRITTEN_OVER_TRIGGER_SQL = `
  CREATE TRIGGER IF NOT EXISTS ps_crud_mark_written_over
  AFTER INSERT ON ps_crud
  BEGIN
    UPDATE blocks_synced_changes SET local_write_since = 1
    WHERE id = json_extract(NEW.data, '$.id');
  END
`

// ============================================================================
// blocks_synced change-capture queue (Layout B, design doc §9.2) — the
// observer's O(delta) detection signal, replacing an O(N) re-scan of the whole
// staging table on every startup/tick.
//
// PowerSync's sync-apply runs the raw-table put/delete statements
// (BLOCKS_SYNCED_RAW_TABLE) directly against `blocks_synced` as ordinary SQL,
// and those INSERT/DELETE statements fire the AFTER triggers below — the
// signal the observer drains to materialize each change into the live `blocks`
// table (the production sync-invalidation path).
//
// Log keyed by `seq`, append-only but for the collapse below and the
// `local_write_since` mark; drained by the Layout B observer
// (src/data/internals/syncObserver/observer.ts).
//
//   - INSERT trigger → 'upsert'. The raw put is `INSERT OR REPLACE`, and
//     PowerSync applies a *changed* synced row as this REPLACE (a DELETE then
//     an INSERT), never a bare UPDATE. Left alone, every changed block would
//     enqueue BOTH a 'delete' (the replace's implicit DELETE) and an 'upsert' —
//     two rows for one logical upsert, inflating the pending count ~2× and
//     wasting drain windows on no-op delete passes. So the INSERT trigger
//     COLLAPSES at enqueue: it drops a pending same-id 'delete' before appending
//     its 'upsert', netting a single 'upsert' per REPLACE. This is safe because
//     the REPLACE's delete-then-insert is one atomic statement and the drain
//     reads the queue only after the apply tx commits — it never sees a partial
//     (delete-without-insert) REPLACE. (No UPDATE trigger: PowerSync never
//     issues a bare UPDATE against the raw table.)
//   - DELETE trigger → 'delete'. A real stream-exit (membership revoke /
//     workspace delete) has no following INSERT, so its 'delete' survives the
//     collapse and supersedes an un-drained 'upsert'; it is captured DURABLY so
//     a removal that lands while the observer is down is still drained on next
//     startup.
//
// No source-gating: these are not upload triggers, so they fire on both sync
// and (the rare) local writes to the staging table. blocks_synced itself
// carries no upload routing, so this never enqueues a server write.
// ============================================================================

/** Set by {@link CREATE_PS_CRUD_MARK_WRITTEN_OVER_TRIGGER_SQL}. */
const LOCAL_WRITE_SINCE_COLUMN_SQL = 'local_write_since INTEGER NOT NULL DEFAULT 0'

export const CREATE_BLOCKS_SYNCED_CHANGES_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS blocks_synced_changes (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id  TEXT NOT NULL,
    op  TEXT NOT NULL CHECK (op IN ('upsert', 'delete')),
    ${LOCAL_WRITE_SINCE_COLUMN_SQL}
  )
`

/** Serves the enqueue-collapse `DELETE` in `blocks_synced_changes_insert`.
 *  Without it that per-insert delete scans the whole pending queue, and a
 *  bulk sync fills the queue within one apply tx far faster than the observer
 *  drains — turning the apply into O(n²). Also serves the by-id reads and
 *  writes of `local_write_since`; the drain itself goes by `seq` (PK). */
export const CREATE_BLOCKS_SYNCED_CHANGES_ID_OP_INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS idx_blocks_synced_changes_id_op
  ON blocks_synced_changes (id, op)
`

export const CREATE_BLOCKS_SYNCED_CHANGES_INSERT_TRIGGER_SQL = `
  CREATE TRIGGER IF NOT EXISTS blocks_synced_changes_insert
  AFTER INSERT ON blocks_synced
  BEGIN
    DELETE FROM blocks_synced_changes WHERE id = NEW.id AND op = 'delete';
    INSERT INTO blocks_synced_changes (id, op) VALUES (NEW.id, 'upsert');
  END
`

export const CREATE_BLOCKS_SYNCED_CHANGES_DELETE_TRIGGER_SQL = `
  CREATE TRIGGER IF NOT EXISTS blocks_synced_changes_delete
  AFTER DELETE ON blocks_synced
  BEGIN
    INSERT INTO blocks_synced_changes (id, op) VALUES (OLD.id, 'delete');
  END
`

// ============================================================================
// row_events triggers (3) — the per-row audit / change-history log. Fire for
// BOTH local (`repo.tx`) and sync-applied (observer materialize) writes to
// `blocks`; the COALESCE-to-'sync' tag distinguishes them. Nothing reads
// row_events for invalidation — the Layout B observer owns that — so this is a
// history substrate (local change-history / time-travel; the only durable
// record of incoming sync changes), read by the agent-runtime history views and
// db-mirror's change marker. The exceptions are a bulk load's creates and the
// derived-column stamps on its rows (`syncBulkLoadScope`), and every write of a
// `ChangeScope.UiEphemeral` transaction (`IN_UI_EPHEMERAL_TX_SQL`).
//
// Soft-delete semantics (§4.3): tx.delete sets deleted = 1 (UPDATE), so it
// fires the UPDATE trigger. The body inspects whether `deleted` transitioned
// from 0 to 1 and writes kind = 'soft-delete' instead of 'update'.
// ============================================================================

/** Belt-and-suspenders source gate for tx_context projections: the column
 *  is the active local tx's value only when source IS NOT NULL. Sync-applied
 *  writes leave source = NULL (no `repo.tx` is open during the observer's
 *  materialize); without this guard a stale tx_id / group_id left in
 *  `tx_context` from the previous local tx would leak into the sync-applied
 *  row_events row. The TxEngine clears all fields at end-of-tx; the trigger
 *  logic is the load-bearing correctness check. One template for both
 *  columns so the gate can't silently diverge between them. */
const triggerCtxColumnSql = (column: 'tx_id' | 'group_id') => `
      CASE
        WHEN (SELECT source FROM tx_context WHERE id = 1) IS NULL
          THEN NULL
        ELSE (SELECT ${column} FROM tx_context WHERE id = 1)
      END
`.trim()

const triggerTxIdSql = triggerCtxColumnSql('tx_id')

const triggerSourceSql = `COALESCE((SELECT source FROM tx_context WHERE id = 1), 'sync')`

/** Undo-group token (issue #306) — same source-gated projection as tx_id. */
const triggerGroupIdSql = triggerCtxColumnSql('group_id')

/** What the sync observer writes to `tx_context.scope`, beside a NULL
 *  `source`, for a window of a bulk load: the workspaces a gate is holding
 *  (`BlocksSyncedObserver.holdBulkLoad`).
 *  `sync-bulk:<workspace id>:<workspace id>:` — every id is followed by a
 *  colon, so a trigger finds its row's workspace as `:<id>:`; the ids are
 *  uuids and hold no colon of their own. No local transaction can carry it,
 *  since every `ChangeScope` comes with a non-NULL source. */
const SYNC_BULK_LOAD_SCOPE_PREFIX = 'sync-bulk:'
export const syncBulkLoadScope = (workspaceIds: readonly string[]): string | null =>
  workspaceIds.length === 0 ? null : `${SYNC_BULK_LOAD_SCOPE_PREFIX}${workspaceIds.map(id => `${id}:`).join('')}`

/** True for a row of a workspace the current transaction is bulk-loading.
 *  EXISTS, so it is never NULL: a WHEN that is NULL skips its trigger.
 *
 *  The `source IS NULL` half is DEFENCE IN DEPTH: a local write must be logged
 *  whatever scope string it was given. */
const IN_BULK_LOAD_SQL = `EXISTS (
    SELECT 1 FROM tx_context
    WHERE id = 1
      AND source IS NULL
      AND instr(scope, '${SYNC_BULK_LOAD_SCOPE_PREFIX}') = 1
      AND instr(scope, ':' || NEW.workspace_id || ':') > 0
  )`

/** True inside a local `ChangeScope.UiEphemeral` transaction (focus,
 *  selection, edit mode, scroll position). Its writes are not journaled: undo
 *  excludes them, and their history is per-gesture churn that would otherwise
 *  be most of the log. Layout and session state (`UiState`) is journaled. The
 *  gate is the TRANSACTION's scope; the same rows arriving by sync from another
 *  device are still logged.
 *
 *  The `source IS NOT NULL` half is DEFENCE IN DEPTH, as in
 *  {@link IN_BULK_LOAD_SQL}: a sync-applied write must be logged whatever a
 *  stale `tx_context.scope` says. */
const IN_UI_EPHEMERAL_TX_SQL = `EXISTS (
    SELECT 1 FROM tx_context
    WHERE id = 1
      AND source IS NOT NULL
      AND scope = '${ChangeScope.UiEphemeral}'
  )`

/** A row a bulk load creates gets no 'create' event: it records that the row
 *  arrived on this device, for every row of the workspace, and nothing a user
 *  did. Its later changes are logged as any other row's, each with its before
 *  state. */
export const CREATE_BLOCKS_INSERT_ROW_EVENT_TRIGGER_SQL = `
  CREATE TRIGGER IF NOT EXISTS blocks_row_event_insert
  AFTER INSERT ON blocks
  WHEN NOT ${IN_BULK_LOAD_SQL} AND NOT ${IN_UI_EPHEMERAL_TX_SQL}
  BEGIN
    INSERT INTO row_events (
      tx_id, block_id, kind, before_json, after_json, source, created_at, group_id
    ) VALUES (
      ${triggerTxIdSql},
      NEW.id,
      'create',
      NULL,
      ${buildBlockSnapshotJsonSql('NEW')},
      ${triggerSourceSql},
      CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER),
      ${triggerGroupIdSql}
    );
  END
`

const columnsChangedSql = (names: readonly string[]): string =>
  names.map(name => `OLD.${name} IS NOT NEW.${name}`).join('\n    OR ')

/** An update that moves only the row version is not logged (#1299): it would
 *  store two full snapshots of a row whose data did not change — for every row,
 *  on every device, when a workspace is re-sealed. Raw columns, not the
 *  snapshot: the snapshot normalizes some stored changes away (`json()`, the
 *  boolean CASEs, `userUpdatedAt`'s fallback to `updated_at`), and a column it
 *  lacks would otherwise go unlogged. */
const BLOCK_VERSIONLESS_COLUMN_NAMES = BLOCKS_TABLE_COLUMN_NAMES.filter(name => name !== 'updated_at')
const blockSyncedColumnsChangedSql = columnsChangedSql(
  BLOCK_VERSIONLESS_COLUMN_NAMES.filter(name => !BLOCK_LOCAL_COLUMN_NAMES.includes(name)),
)
/** The columns a device derives for itself. During a bulk load a change to
 *  these alone is not logged: it is the stamp the load puts on the rows a
 *  window wrote, later in the same transaction, and would cost two snapshots
 *  where an insert cost one. A synced change is logged before the stamp that
 *  follows it, so its event shows these columns as they were; no reader uses
 *  them. */
const blockLocalColumnsChangedSql = columnsChangedSql(
  BLOCK_VERSIONLESS_COLUMN_NAMES.filter(name => BLOCK_LOCAL_COLUMN_NAMES.includes(name)),
)

export const CREATE_BLOCKS_UPDATE_ROW_EVENT_TRIGGER_SQL = `
  CREATE TRIGGER IF NOT EXISTS blocks_row_event_update
  AFTER UPDATE ON blocks
  WHEN ((${blockSyncedColumnsChangedSql})
    OR ((${blockLocalColumnsChangedSql}) AND NOT ${IN_BULK_LOAD_SQL}))
    AND NOT ${IN_UI_EPHEMERAL_TX_SQL}
  BEGIN
    INSERT INTO row_events (
      tx_id, block_id, kind, before_json, after_json, source, created_at, group_id
    ) VALUES (
      ${triggerTxIdSql},
      NEW.id,
      CASE
        WHEN OLD.deleted = 0 AND NEW.deleted = 1 THEN 'soft-delete'
        ELSE 'update'
      END,
      ${buildBlockSnapshotJsonSql('OLD')},
      ${buildBlockSnapshotJsonSql('NEW')},
      ${triggerSourceSql},
      CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER),
      ${triggerGroupIdSql}
    );
  END
`

/** DELETE row_event writer captures hard purges. Hard deletes do not sync —
 *  PowerSync sees the row vanish locally; soft-delete via the synced
 *  `deleted` column is what propagates "this row is gone" through sync. */
export const CREATE_BLOCKS_DELETE_ROW_EVENT_TRIGGER_SQL = `
  CREATE TRIGGER IF NOT EXISTS blocks_row_event_delete
  AFTER DELETE ON blocks
  WHEN NOT ${IN_UI_EPHEMERAL_TX_SQL}
  BEGIN
    INSERT INTO row_events (
      tx_id, block_id, kind, before_json, after_json, source, created_at, group_id
    ) VALUES (
      ${triggerTxIdSql},
      OLD.id,
      'delete',
      ${buildBlockSnapshotJsonSql('OLD')},
      NULL,
      ${triggerSourceSql},
      CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER),
      ${triggerGroupIdSql}
    );
  END
`

// ============================================================================
// Upload-routing triggers (2) — fire for any LOCAL repo.tx write
// (source IS NOT NULL). Sync-applied writes leave source = NULL and so
// are skipped — those rows are already on the server. Every other write
// (BlockDefault / UiState / UserPrefs / References) enqueues; the
// upload handler's per-tx fallback + rejection quarantine handles any
// server-side refusal.
//
// v1: NO upload-routing trigger for DELETE. Hard-delete (physical removal)
// is not a v1 operation and would require a separate purge-semantics
// decision (sync hard-deletes vs. local-only purge). Soft-deletes go
// through tx.delete → UPDATE deleted = 1 → fires the UPDATE upload trigger
// below, which forwards correctly. See §4.5.
//
// The upload SQL writes PowerSync's upload queue directly:
//   ps_crud (tx_id INTEGER, data TEXT)
// where data is a JSON envelope { op, type, id, data }. PowerSync picks
// rows out of ps_crud and uploads them via the configured connector.
// Writing it directly bypasses PowerSync's own crud path. The part of that
// path these writes need is the download hold, which the SDK raises itself
// when an upload completes (`CrudTransaction.complete()` sets the core's
// `target_checkpoint_request_id`), and which a non-empty queue keeps shut
// before that. The path also forgets the last checkpoint id it saw; that part
// is the queue's own trigger: {@link CREATE_PS_CRUD_FORGET_SEEN_CHECKPOINT_TRIGGER_SQL}.
// ============================================================================

interface UploadColumnSpec {
  readonly name: string
  readonly jsonValue: (rowRef: string) => string
}

/** Column projection used by the upload-routing triggers. Anything
 *  that emits an upload envelope must source its data shape from this
 *  list. */
const BLOCK_UPLOAD_COLUMNS: readonly UploadColumnSpec[] = [
  {name: 'workspace_id', jsonValue: rowRef => `${rowRef}.workspace_id`},
  {name: 'parent_id', jsonValue: rowRef => `${rowRef}.parent_id`},
  {name: 'order_key', jsonValue: rowRef => `${rowRef}.order_key`},
  {name: 'content', jsonValue: rowRef => `${rowRef}.content`},
  {name: 'properties_json', jsonValue: rowRef => `${rowRef}.properties_json`},
  {name: 'references_json', jsonValue: rowRef => `${rowRef}.references_json`},
  {name: 'created_at', jsonValue: rowRef => `${rowRef}.created_at`},
  {name: 'updated_at', jsonValue: rowRef => `${rowRef}.updated_at`},
  {name: 'user_updated_at', jsonValue: rowRef => `${rowRef}.user_updated_at`},
  {name: 'created_by', jsonValue: rowRef => `${rowRef}.created_by`},
  {name: 'updated_by', jsonValue: rowRef => `${rowRef}.updated_by`},
  {
    name: 'deleted',
    jsonValue: rowRef => `json(CASE WHEN ${rowRef}.deleted THEN 'true' ELSE 'false' END)`,
  },
]

/** The upload payload's `data` object for the `blocks` row `rowRef`, in the
 *  encoding the upload triggers write. */
export const blockUploadJsonSql = (rowRef: string) => `
      json_object(
${BLOCK_UPLOAD_COLUMNS.map(column => `        '${column.name}', ${column.jsonValue(rowRef)}`).join(',\n')}
      )
`.trim()

const blockUploadDiffPredicateSql = BLOCK_UPLOAD_COLUMNS
  .map(column => `OLD.${column.name} IS NOT NEW.${column.name}`)
  .join('\n    OR ')

// workspace_id is emitted UNCONDITIONALLY (not gated on OLD IS NOT NEW): the
// Phase D encrypt-on-upload hook needs it on EVERY PATCH to look up the
// workspace key and build the per-column AAD, but a content-only edit wouldn't
// otherwise change workspace_id and so would omit it. A self-write of the
// unchanged workspace_id is a harmless no-op server-side. The remaining columns
// stay change-gated to keep PATCHes column-narrow.
//
// `base_updated_at` (issue #381) is a WIRE-ONLY key — not a `blocks` column, so
// it is deliberately not in BLOCK_UPLOAD_COLUMNS (which also drives the PUT
// payload and the change-gate predicate). It carries the row-version this edit
// was made AGAINST — `OLD.updated_at`, captured here inside the same SQLite
// write tx as the edit itself, which is the only place the pre-edit version is
// still available. `apply_block_patches` compares it to the server's current
// `updated_at`: unequal ⇒ the server row drifted under this edit (someone
// else's write landed in between) ⇒ the merged row is content the author has
// never seen, so its stamp must clear the author's own proposed stamp or the
// echo equal-stamp-skips and that device silently keeps stale content.
//
// Why not capture it at upload time instead: a foreign row delivered while this
// edit sat in `ps_crud` is held un-materialized by the reconcile gate's
// `hasPendingUpload` branch, so `blocks_synced` (and, once drained, `blocks`)
// would hand back the FOREIGN stamp — the server would read "no drift" and
// #381 reproduces exactly. Write time is the only correct capture point.
//
// Emitted unconditionally, like workspace_id: a drifted patch that happens to
// change no upload column never reaches this trigger at all (the change-gate
// vetoes it), but every patch that DOES reach it needs the base regardless of
// which columns it carries.
const blockUploadPatchJsonSql = () => `
      json_remove(
        json_set(
          '{}',
          '$.workspace_id', NEW.workspace_id,
          '$.base_updated_at', OLD.updated_at,
${BLOCK_UPLOAD_COLUMNS.filter(column => column.name !== 'workspace_id').map(column =>
  `          CASE WHEN OLD.${column.name} IS NOT NEW.${column.name} THEN '$.${column.name}' ELSE '$.__noop' END, ${column.jsonValue('NEW')}`,
).join(',\n')}
        ),
        '$.__noop'
      )
`.trim()

// tx_id on ps_crud is what PowerSync's `getNextCrudTransaction()` groups
// by, so a multi-row repo.tx uploads as a single server-side transaction.
// Read it from `tx_context.tx_seq` (a non-null INTEGER set by the engine
// at tx start). Without this, every row in a multi-write tx ships as its
// own CrudTransaction and atomicity intent is lost on the server.
const triggerTxSeqSql = `(SELECT tx_seq FROM tx_context WHERE id = 1)`

export const CREATE_BLOCKS_UPLOAD_INSERT_TRIGGER_SQL = `
  CREATE TRIGGER IF NOT EXISTS blocks_upload_insert
  AFTER INSERT ON blocks
  WHEN (SELECT source FROM tx_context WHERE id = 1) IS NOT NULL
  BEGIN
    INSERT INTO ps_crud (tx_id, data) VALUES (
      ${triggerTxSeqSql},
      json_object(
        'op', 'PUT',
        'type', 'blocks',
        'id', NEW.id,
        'data', ${blockUploadJsonSql('NEW')}
      )
    );
  END
`

export const CREATE_BLOCKS_UPLOAD_UPDATE_TRIGGER_SQL = `
  CREATE TRIGGER IF NOT EXISTS blocks_upload_update
  AFTER UPDATE ON blocks
  WHEN (SELECT source FROM tx_context WHERE id = 1) IS NOT NULL
    AND (
    ${blockUploadDiffPredicateSql}
    )
  BEGIN
    INSERT INTO ps_crud (tx_id, data) VALUES (
      ${triggerTxSeqSql},
      json_object(
        'op', 'PATCH',
        'type', 'blocks',
        'id', NEW.id,
        'data', ${blockUploadPatchJsonSql()}
      )
    );
  END
`

// ============================================================================
// Workspace-invariant triggers (3) — `blocks` never holds a parent edge
// between two workspaces. They gate on `source IS NOT NULL`, so they fire ONLY
// for writes made through repo.tx. Sync-applied writes leave source = NULL; for
// those the materializer enforces the rule and sets the row aside
// (`crossWorkspaceRowIds`). It does not rest on the server's foreign key: an
// encrypted workspace does not trust its server. Raw out-of-band writes (forbidden by §4.2's
// discipline rule) also leave source = NULL and would bypass — that's why
// the rule is "no third write path"; this trigger is not a safety net for
// raw writes.
//
// The `NOT EXISTS` predicate catches two failure modes in one check: dangling
// parent (id pointing to nothing) and cross-workspace parent. Does NOT filter
// on `deleted = 0` — that rule has its own trigger
// (`blocks_parent_not_deleted_check_*`) below, with a structured RAISE the
// engine translates back to `ParentDeletedError`. Splitting the two keeps
// the error messages distinguishable and each predicate one PK lookup.
// ============================================================================

export const CREATE_BLOCKS_WORKSPACE_INVARIANT_INSERT_TRIGGER_SQL = `
  CREATE TRIGGER IF NOT EXISTS blocks_parent_workspace_check_insert
  BEFORE INSERT ON blocks
  WHEN NEW.parent_id IS NOT NULL
    AND (SELECT source FROM tx_context WHERE id = 1) IS NOT NULL
  BEGIN
    SELECT RAISE(ABORT, 'parent must exist and share workspace_id')
    WHERE NOT EXISTS (
      SELECT 1 FROM blocks
      WHERE id = NEW.parent_id
        AND workspace_id = NEW.workspace_id
    );
  END
`

export const CREATE_BLOCKS_WORKSPACE_INVARIANT_UPDATE_TRIGGER_SQL = `
  CREATE TRIGGER IF NOT EXISTS blocks_parent_workspace_check_update
  BEFORE UPDATE OF parent_id, workspace_id ON blocks
  WHEN NEW.parent_id IS NOT NULL
    AND (SELECT source FROM tx_context WHERE id = 1) IS NOT NULL
  BEGIN
    SELECT RAISE(ABORT, 'parent must exist and share workspace_id')
    WHERE NOT EXISTS (
      SELECT 1 FROM blocks
      WHERE id = NEW.parent_id
        AND workspace_id = NEW.workspace_id
    );
  END
`

/** The other end of the edge: a synced child can precede its parent, so the id
 *  being created may already have one. */
export const CREATE_BLOCKS_CHILD_WORKSPACE_INVARIANT_INSERT_TRIGGER_SQL = `
  CREATE TRIGGER IF NOT EXISTS blocks_child_workspace_check_insert
  BEFORE INSERT ON blocks
  WHEN (SELECT source FROM tx_context WHERE id = 1) IS NOT NULL
  BEGIN
    SELECT RAISE(ABORT, 'a child in another workspace points at this id')
    WHERE EXISTS (
      SELECT 1 FROM blocks
      WHERE parent_id = NEW.id AND deleted = 0 AND workspace_id <> NEW.workspace_id
    ) OR EXISTS (
      SELECT 1 FROM blocks
      WHERE parent_id = NEW.id AND deleted = 1 AND workspace_id <> NEW.workspace_id
    );
  END
`

// ============================================================================
// parent-not-deleted triggers — refuse to land a live child under a
// tombstoned parent on any local write path. Mirrors the alias-uniqueness
// trigger's pattern: the invariant moves from app code (kernel mutator
// preflight) into the schema so every path — `tx.create`, `tx.move`,
// `tx.restore`, future plugins — gets the check by construction.
//
// Skipped when `tx_context.source IS NULL` so PowerSync sync-apply doesn't
// fail on the transient "child arrives before parent's tombstone" cross-
// client ordering. Spec §4.1.1: server FK accepts tombstoned parents;
// strict-local / permissive-sync is the documented asymmetry.
//
// The RAISE message is structured: `parent_deleted` followed by a
// US-separated (char(31)) parent id. The tx engine catches errors with
// this prefix and re-throws as `ParentDeletedError(parentId)` — keeping
// the existing typed error class for callers that already
// `instanceof`-check it.
//
// INSERT trigger gate: NEW.parent_id IS NOT NULL AND NEW.deleted = 0.
// `tx.create` always builds rows with `deleted = false`, so this skips
// the no-op case of a tombstone insert (sync apply, which also bypasses
// the source gate).
//
// UPDATE trigger fires on `parent_id` OR `deleted` change. The deleted
// gate matters for two cases: (a) `tx.restore` flips `deleted = 0` while
// `parent_id` stays pinned, (b) `applyRaw` (undo/redo) can change both
// columns in one statement. Both must respect the rule. Subtree-
// delete cascading is unaffected — `softDeleteSubtree` visits the parent
// first, so by the time a descendant is processed its parent is already
// tombstoned but the descendant's UPDATE has `NEW.deleted = 1`, which
// the WHEN clause excludes.
//
// Undo/redo replay does NOT rely on any mutator's first-touch snapshot
// order: `_replay` applies rows via `replayApplicationOrder`
// (txSnapshots.ts) — live targets parents-first, tombstones last — so
// a descendant's restore always sees a live parent regardless of how
// the original tx happened to touch rows (core.merge, for one, touches
// rehomed children before the from-block's tombstone).
// ============================================================================

export const CREATE_BLOCKS_PARENT_NOT_DELETED_INSERT_TRIGGER_SQL = `
  CREATE TRIGGER IF NOT EXISTS blocks_parent_not_deleted_check_insert
  BEFORE INSERT ON blocks
  WHEN NEW.parent_id IS NOT NULL
    AND NEW.deleted = 0
    AND (SELECT source FROM tx_context WHERE id = 1) IS NOT NULL
  BEGIN
    SELECT RAISE(ABORT,
      '${PARENT_DELETED_RAISE_PREFIX}' || ${RAISE_FIELD_SEP_SQL} || NEW.parent_id
    )
    WHERE EXISTS (
      SELECT 1 FROM blocks
      WHERE id = NEW.parent_id
        AND deleted = 1
    );
  END
`

export const CREATE_BLOCKS_PARENT_NOT_DELETED_UPDATE_TRIGGER_SQL = `
  CREATE TRIGGER IF NOT EXISTS blocks_parent_not_deleted_check_update
  BEFORE UPDATE OF parent_id, deleted ON blocks
  WHEN NEW.parent_id IS NOT NULL
    AND NEW.deleted = 0
    AND (SELECT source FROM tx_context WHERE id = 1) IS NOT NULL
  BEGIN
    SELECT RAISE(ABORT,
      '${PARENT_DELETED_RAISE_PREFIX}' || ${RAISE_FIELD_SEP_SQL} || NEW.parent_id
    )
    WHERE EXISTS (
      SELECT 1 FROM blocks
      WHERE id = NEW.parent_id
        AND deleted = 1
    );
  END
`

// ============================================================================
// block_aliases triggers (3) — fire for both local AND sync writes; same
// shape as the row_events triggers. Together they hold the invariant:
//
//   block_aliases ⊇ { (id, workspace_id, alias, LOWER(alias))
//                     | blocks row deleted = 0
//                     ∧ alias ∈ properties_json $.alias }
//
// `SELECT DISTINCT`, not `OR IGNORE`, is what makes a value repeated in the
// list index once: the conflict policy of the statement that fires a trigger
// overrides the trigger's own, and the sync materializer's upsert aborts on
// conflict. The `typeof(je.value) = 'text'` guard rejects malformed array elements
// (numbers, nulls, nested objects) defensively — the codec only writes
// strings, but stale data from earlier shapes shouldn't crash the
// trigger.
// ============================================================================

const INDEX_NEW_ALIASES_SQL = `
    INSERT OR IGNORE INTO block_aliases (block_id, workspace_id, alias, alias_lower)
    SELECT DISTINCT NEW.id, NEW.workspace_id, je.value, LOWER(je.value)
    FROM json_each(NEW.properties_json, '$.alias') AS je
    WHERE NEW.deleted = 0 AND typeof(je.value) = 'text';
`.trim()

export const CREATE_BLOCKS_ALIAS_INSERT_TRIGGER_SQL = `
  CREATE TRIGGER IF NOT EXISTS blocks_alias_insert
  AFTER INSERT ON blocks
  WHEN NEW.deleted = 0
  BEGIN
    ${INDEX_NEW_ALIASES_SQL}
  END
`

/** Fires only when `properties_json`, `deleted`, or `workspace_id`
 *  changes — content edits, parent moves, and order_key changes don't
 *  touch the alias index. Always wipes the row's prior aliases first
 *  (cheap: PK lookup), then re-inserts unless the row is now soft-
 *  deleted. Restoring a tombstone re-populates via the same path. */
export const CREATE_BLOCKS_ALIAS_UPDATE_TRIGGER_SQL = `
  CREATE TRIGGER IF NOT EXISTS blocks_alias_update
  AFTER UPDATE OF properties_json, deleted, workspace_id ON blocks
  BEGIN
    DELETE FROM block_aliases WHERE block_id = NEW.id;
    ${INDEX_NEW_ALIASES_SQL}
  END
`

/** Hard-delete cleanup. Soft-deletes go through the UPDATE trigger
 *  above (which sees `NEW.deleted = 1` and writes nothing back). */
export const CREATE_BLOCKS_ALIAS_DELETE_TRIGGER_SQL = `
  CREATE TRIGGER IF NOT EXISTS blocks_alias_delete
  AFTER DELETE ON blocks
  BEGIN
    DELETE FROM block_aliases WHERE block_id = OLD.id;
  END
`

/** Workspace-scoped alias uniqueness — enforced at the storage layer
 *  so the invariant holds regardless of which write path arrives at
 *  the table (local `tx.create` + `setProperty`, `tx.restore`,
 *  applyRaw from undo, future mutators). Fires BEFORE every INSERT
 *  into `block_aliases`; if any other live block already claims the
 *  same `(workspace_id, alias)`, RAISE(ABORT) rolls back the entire
 *  user tx atomically.
 *
 *  Blank aliases (`NEW.alias = ''`) are skipped to match the
 *  `tx.aliasLookup` semantics: lookup returns null for `''` because
 *  blanks aren't meaningful claims. Without the skip, two blocks
 *  each carrying an empty entry in their alias array (e.g. notes
 *  the user cleared) would spuriously collide on the second write.
 *
 *  The RAISE message is structured: `alias_collision` followed by
 *  US-separated (char(31)) HEX-encoded workspace_id, alias, and
 *  attempting block_id. Hex encoding guarantees the delimiter never
 *  appears inside a field, even if the alias text itself contains
 *  control chars — earlier comments asserted the codec rejected
 *  control chars, but `codecs.string` only checks typeof, so the
 *  encoding has to defend itself rather than relying on data-shape
 *  invariants. The tx engine hex-decodes each field and looks up
 *  the existing claimant to construct
 *  `ProcessorRejection('alias.collision', meta)`.
 *
 *  Skipped when `tx_context.source IS NULL` so PowerSync sync-apply
 *  doesn't fail on dupes propagating from other clients (mirrors the
 *  workspace-invariant trigger's policy). V1 leaves cross-client
 *  alias merges as latent; the user-facing merge flow is V2.
 *  Backfill (`BACKFILL_BLOCK_ALIASES_SQL`) also runs outside a
 *  `tx_context.source` setting, so the one-time index re-population
 *  on schema upgrade is tolerant of any latent dupes that predate
 *  this trigger.
 *
 *  Self-reclaim is handled naturally: `blocks_alias_update` DELETEs
 *  the row's prior aliases before re-inserting, so a row rewriting
 *  its own alias sees no other claimant at INSERT time. */
export const CREATE_BLOCK_ALIASES_WORKSPACE_UNIQUE_TRIGGER_SQL = `
  CREATE TRIGGER IF NOT EXISTS block_aliases_workspace_alias_unique
  BEFORE INSERT ON block_aliases
  WHEN (SELECT source FROM tx_context WHERE id = 1) IS NOT NULL
    AND NEW.alias != ''
  BEGIN
    SELECT RAISE(ABORT,
      '${ALIAS_COLLISION_RAISE_PREFIX}' || ${RAISE_FIELD_SEP_SQL} ||
      hex(NEW.workspace_id) || ${RAISE_FIELD_SEP_SQL} ||
      hex(NEW.alias) || ${RAISE_FIELD_SEP_SQL} ||
      hex(NEW.block_id)
    )
    WHERE EXISTS (
      SELECT 1 FROM block_aliases
      WHERE workspace_id = NEW.workspace_id
        AND alias = NEW.alias
        AND block_id != NEW.block_id
    );
  END
`

// ============================================================================
// block_types triggers (3) — same maintenance shape as block_aliases, but
// indexing every string in properties_json $.types.
// ============================================================================

const INDEX_NEW_TYPES_SQL = `
    INSERT OR IGNORE INTO block_types (block_id, workspace_id, type)
    SELECT DISTINCT NEW.id, NEW.workspace_id, je.value
    FROM json_each(NEW.properties_json, '$.types') AS je
    WHERE NEW.deleted = 0 AND typeof(je.value) = 'text';
`.trim()

export const CREATE_BLOCKS_TYPE_INSERT_TRIGGER_SQL = `
  CREATE TRIGGER IF NOT EXISTS blocks_type_insert
  AFTER INSERT ON blocks
  WHEN NEW.deleted = 0
  BEGIN
    ${INDEX_NEW_TYPES_SQL}
  END
`

export const CREATE_BLOCKS_TYPE_UPDATE_TRIGGER_SQL = `
  CREATE TRIGGER IF NOT EXISTS blocks_type_update
  AFTER UPDATE OF properties_json, deleted, workspace_id ON blocks
  BEGIN
    DELETE FROM block_types WHERE block_id = NEW.id;
    ${INDEX_NEW_TYPES_SQL}
  END
`

export const CREATE_BLOCKS_TYPE_DELETE_TRIGGER_SQL = `
  CREATE TRIGGER IF NOT EXISTS blocks_type_delete
  AFTER DELETE ON blocks
  BEGIN
    DELETE FROM block_types WHERE block_id = OLD.id;
  END
`

// ============================================================================
// blocks_fts triggers (4) — same derived-index maintenance shape as
// block_aliases/block_types, keyed through blocks_fts_rowids so updates
// can delete by FTS rowid instead of scanning an UNINDEXED UUID column.
// A bulk load's inserts are indexed later, in one pass, instead of per row
// (`blocks_fts_insert_deferred`).
// ============================================================================

/** True for a property definition row of a UI-state scope (`UI_STATE_SCOPES`),
 *  read from its own cell as `parsePropertyDefinitionMetadata` reads it. The
 *  key is a frozen seed name (`seedIdentityLedger.ts`). No `json_valid` guard:
 *  local writes serialize the cell themselves, and the sync materializer's
 *  upsert refuses a malformed one. */
const uiStateScopedDefinitionSql = (definitionRef: string): string =>
  `json_extract(${definitionRef}.properties_json, '$."property-schema:change-scope"')
    IN (${UI_STATE_SCOPES.map(scope => `'${scope}'`).join(', ')})`

const uiStateDefinitionSql = (fieldIdRef: string): string => `EXISTS (
      SELECT 1 FROM blocks definition
      WHERE definition.id = ${fieldIdRef} AND ${uiStateScopedDefinitionSql('definition')}
    )`

const uiStateFieldRowSql = (rowRef: string): string =>
  `(${rowRef}.is_field_form IS 1 AND ${uiStateDefinitionSql(`${rowRef}.reference_target_id`)})`

/** A UI-state property's field row, or a value row under one. Its content is an
 *  id or an encoded value (a layout setting, a focus location): never a search
 *  hit, and for per-gesture state costly to re-index on every write.
 *
 *  Never NULL (`IS 1`, EXISTS): under NOT, a NULL would drop every unmarked
 *  row from the index.
 *
 *  Read from the derived `is_field_form` / `reference_target_id` columns as they
 *  stand when the row is written. A transaction that changes them on a field row
 *  re-indexes it (`TxImpl.updateRow`). Accepted: a row that changes neither
 *  content nor deletion keeps its membership when a sync arrival stamps those
 *  columns after inserting it, when its parent becomes or stops being such a
 *  field row, or when its definition's scope changes; re-indexing on every
 *  stamp would undo the bulk load's deferred build. */
const uiStatePropertyRowSql = (rowRef: string): string => `(
    ${uiStateFieldRowSql(rowRef)}
    OR EXISTS (SELECT 1 FROM blocks field WHERE field.id = ${rowRef}.parent_id AND ${uiStateFieldRowSql('field')})
  )`

/** Which `blocks` rows `blocks_fts` holds — every writer of the index uses it,
 *  so the per-row triggers and the set-based builds cannot disagree. */
const searchIndexedRowSql = (rowRef: string): string =>
  `${rowRef}.deleted = 0 AND ${rowRef}.content != '' AND NOT ${uiStatePropertyRowSql(rowRef)}`

const blocksFtsInsertSql = (rowRef: 'NEW') => `
      INSERT INTO blocks_fts_rowids (block_id)
      SELECT ${rowRef}.id
      WHERE NOT EXISTS (
        SELECT 1 FROM blocks_fts_rowids WHERE block_id = ${rowRef}.id
      );
      INSERT INTO blocks_fts (rowid, content, workspace_id, block_id)
      SELECT fts_rowid, ${rowRef}.content, ${rowRef}.workspace_id, ${rowRef}.id
      FROM blocks_fts_rowids
      WHERE block_id = ${rowRef}.id
        AND ${searchIndexedRowSql(rowRef)};
`.trim()

export const CREATE_BLOCKS_FTS_INSERT_TRIGGER_SQL = `
  CREATE TRIGGER IF NOT EXISTS blocks_fts_insert
  AFTER INSERT ON blocks
  WHEN NOT ${IN_BULK_LOAD_SQL}
  BEGIN
    ${blocksFtsInsertSql('NEW')}
  END
`

/** The other half of `blocks_fts_insert`'s WHEN: a bulk load's insert is
 *  recorded as owed, in the statement that inserts it, so no committed row can
 *  be missing from the index without a `blocks_fts_owed` entry naming it.
 *  {@link buildDeferredSearchIndex} pays the debt.
 *
 *  Accepted on a downgrade: a build that predates this trigger keeps it
 *  (recreating only the triggers it knows), never builds what is owed, and
 *  its gate does not wait for it; re-upgrading builds it at boot. */
export const CREATE_BLOCKS_FTS_INSERT_DEFERRED_TRIGGER_SQL = `
  CREATE TRIGGER IF NOT EXISTS blocks_fts_insert_deferred
  AFTER INSERT ON blocks
  WHEN ${IN_BULK_LOAD_SQL}
  BEGIN
    INSERT INTO blocks_fts_owed (block_id) VALUES (NEW.id);
  END
`

export const CREATE_BLOCKS_FTS_UPDATE_TRIGGER_SQL = `
  CREATE TRIGGER IF NOT EXISTS blocks_fts_update
  AFTER UPDATE OF content, deleted, workspace_id ON blocks
  BEGIN
    DELETE FROM blocks_fts
    WHERE rowid = (
      SELECT fts_rowid FROM blocks_fts_rowids WHERE block_id = OLD.id
    );
    ${blocksFtsInsertSql('NEW')}
  END
`

export const CREATE_BLOCKS_FTS_DELETE_TRIGGER_SQL = `
  CREATE TRIGGER IF NOT EXISTS blocks_fts_delete
  AFTER DELETE ON blocks
  BEGIN
    DELETE FROM blocks_fts
    WHERE rowid = (
      SELECT fts_rowid FROM blocks_fts_rowids WHERE block_id = OLD.id
    );
    DELETE FROM blocks_fts_rowids WHERE block_id = OLD.id;
  END
`

// ============================================================================
// One-shot markers
// ============================================================================

/** A SINGLETON one-shot marker: one fixed key in `client_schema_state`,
 *  written once, read once per bootstrap pass.
 *
 *  Not `MarkerStore` (`./idleMarkerJobs.ts`), which is the extraction for the
 *  OTHER marker family — prefixed SETS of per-workspace keys, enumerated with
 *  `getAll` (absent from {@link ClientSchemaBootstrapDb}) and cached in memory.
 *  A single global key read once per pass can use neither the enumeration nor
 *  the cache. */
export const markerDoneSql = (key: string): string => `
  SELECT 1 FROM client_schema_state WHERE key = '${key}'
`

export const recordMarkerSql = (key: string): string => `
  INSERT OR REPLACE INTO client_schema_state (key, completed_at)
  VALUES ('${key}', strftime('%s', 'now') * 1000)
`

/** A KEYED marker — the key is bound (`?`), so these three serve every family
 *  whose keys are built at runtime (a prefix plus a workspace id or a name). */
export const RECORD_KEYED_MARKER_SQL = `
  INSERT OR REPLACE INTO client_schema_state (key, completed_at)
  VALUES (?, strftime('%s', 'now') * 1000)
`

export const SELECT_KEYED_MARKER_SQL = `
  SELECT key FROM client_schema_state WHERE key = ?
`

export const DELETE_KEYED_MARKER_SQL = `
  DELETE FROM client_schema_state WHERE key = ?
`

/** Takes the SQL rather than the key so call sites keep naming their own
 *  `SELECT_*_DONE_SQL` const, which is also what tests reach for. */
export const isMarkerSet = async (
  db: ClientSchemaBootstrapDb,
  sql: string,
): Promise<boolean> => (await db.getOptional<{1: number}>(sql)) !== null

/** One-shot backfill from `blocks.properties_json`. Called after the
 *  CLIENT_SCHEMA_STATEMENTS run, gated on a `client_schema_state` row
 *  so existing installations populate the index once on the first
 *  startup with this schema, and steady-state startups are a single
 *  cheap PK lookup. New installations also no-op (no blocks ⇒
 *  nothing to backfill, marker still recorded so subsequent starts
 *  short-circuit).
 *
 *  Marker key vs derived state: an earlier shape probed `block_aliases`
 *  for any row, treating non-empty as proof the backfill ran. That
 *  conflated "backfill complete" with "this workspace has any aliases
 *  at all", so a workspace with zero alias-bearing blocks (or one that
 *  later had every alias removed) re-ran the full table scan on every
 *  launch. The dedicated marker captures the intent directly.
 *
 *  Why not part of CLIENT_SCHEMA_STATEMENTS: the SELECT scans the
 *  blocks table, which is multi-million rows on big workspaces.
 *  Running unconditionally on every app start would defeat the index
 *  the user just paid for. */
export const ALIAS_BACKFILL_MARKER_KEY = 'block_aliases_backfill_v1'

export const SELECT_BLOCK_ALIASES_BACKFILL_DONE_SQL = markerDoneSql(ALIAS_BACKFILL_MARKER_KEY)

export const RECORD_BLOCK_ALIASES_BACKFILL_DONE_SQL = recordMarkerSql(ALIAS_BACKFILL_MARKER_KEY)

export const BACKFILL_BLOCK_ALIASES_SQL = `
  INSERT OR IGNORE INTO block_aliases (block_id, workspace_id, alias, alias_lower)
  SELECT b.id, b.workspace_id, je.value, LOWER(je.value)
  FROM blocks b, json_each(b.properties_json, '$.alias') AS je
  WHERE b.deleted = 0 AND typeof(je.value) = 'text'
`

export const BLOCK_TYPES_BACKFILL_MARKER_KEY = 'block_types_backfill_v1'

export const SELECT_BLOCK_TYPES_BACKFILL_DONE_SQL = markerDoneSql(BLOCK_TYPES_BACKFILL_MARKER_KEY)

export const RECORD_BLOCK_TYPES_BACKFILL_DONE_SQL = recordMarkerSql(BLOCK_TYPES_BACKFILL_MARKER_KEY)

export const BACKFILL_BLOCK_TYPES_SQL = `
  INSERT OR IGNORE INTO block_types (block_id, workspace_id, type)
  SELECT b.id, b.workspace_id, je.value
  FROM blocks b, json_each(b.properties_json, '$.types') AS je
  WHERE b.deleted = 0 AND typeof(je.value) = 'text'
`

export const BLOCKS_FTS_BACKFILL_MARKER_KEY = 'blocks_fts_backfill_v1'

/** Marker for the one-shot `needs_apply` seed — see
 *  {@link ensureStagingNeedsApplyColumn} for why it is not keyed on the ALTER.
 *
 *  VERSIONED, and the version is the re-run mechanism: a device that recorded
 *  the old marker would never apply a widened seed rule. Bump this whenever
 *  the seed learns to clear something it previously could not; the stale key
 *  is left in `client_schema_state` and costs a row. */
export const STAGING_NEEDS_APPLY_SEEDED_MARKER_KEY = 'staging_needs_apply_seeded_v2'

export const SELECT_STAGING_NEEDS_APPLY_SEEDED_SQL = markerDoneSql(STAGING_NEEDS_APPLY_SEEDED_MARKER_KEY)

export const RECORD_STAGING_NEEDS_APPLY_SEEDED_SQL = recordMarkerSql(STAGING_NEEDS_APPLY_SEEDED_MARKER_KEY)

export const SELECT_BLOCKS_FTS_BACKFILL_DONE_SQL = markerDoneSql(BLOCKS_FTS_BACKFILL_MARKER_KEY)

export const RECORD_BLOCKS_FTS_BACKFILL_DONE_SQL = recordMarkerSql(BLOCKS_FTS_BACKFILL_MARKER_KEY)

export const BACKFILL_BLOCKS_FTS_ROWIDS_SQL = `
  INSERT OR IGNORE INTO blocks_fts_rowids (block_id)
  SELECT b.id
  FROM blocks b
  WHERE ${searchIndexedRowSql('b')}
`

export const BACKFILL_BLOCKS_FTS_SQL = `
  INSERT INTO blocks_fts (rowid, content, workspace_id, block_id)
  SELECT r.fts_rowid, b.content, b.workspace_id, b.id
  FROM blocks b
  JOIN blocks_fts_rowids r ON r.block_id = b.id
  WHERE ${searchIndexedRowSql('b')}
    AND NOT EXISTS (
      SELECT 1 FROM blocks_fts WHERE rowid = r.fts_rowid
    )
`

const BLOCKS_FTS_UI_STATE_PRUNED_MARKER_KEY = 'blocks_fts_ui_state_pruned_v1'

const SELECT_BLOCKS_FTS_UI_STATE_PRUNED_SQL = markerDoneSql(BLOCKS_FTS_UI_STATE_PRUNED_MARKER_KEY)

const RECORD_BLOCKS_FTS_UI_STATE_PRUNED_SQL = recordMarkerSql(BLOCKS_FTS_UI_STATE_PRUNED_MARKER_KEY)

/** Drop the entries earlier builds gave the rows {@link searchIndexedRowSql}
 *  now refuses. Candidates are the rows that refer to a UI-state definition and
 *  their children, reached through indexes only (`block_types`, the partial
 *  reference-target index, the live parent index) so it reads those rows rather
 *  than the table; the predicate decides, which keeps a plain `((ref))` to a
 *  definition and its children. The definition's scope filter only narrows that
 *  read. Live referrers only, as that index holds; a tombstoned field row's
 *  values leave the index at their next write. The type id is a frozen seed id
 *  (`seedIdentityLedger.ts`). */
const PRUNE_UI_STATE_BLOCKS_FTS_SQL = `
  DELETE FROM blocks_fts WHERE rowid IN (
    WITH referrer AS (
      SELECT f.id
      FROM block_types t
      JOIN blocks definition ON definition.id = t.block_id
      JOIN blocks f
        ON f.workspace_id = definition.workspace_id
       AND f.reference_target_id = definition.id
       AND f.deleted = 0
      WHERE t.type = 'property-schema' AND ${uiStateScopedDefinitionSql('definition')}
    ),
    candidate AS (
      SELECT id FROM referrer
      UNION ALL
      SELECT child.id FROM blocks child JOIN referrer ON child.parent_id = referrer.id AND child.deleted = 0
    )
    SELECT r.fts_rowid
    FROM candidate JOIN blocks b ON b.id = candidate.id JOIN blocks_fts_rowids r ON r.block_id = b.id
    WHERE NOT (${searchIndexedRowSql('b')})
  )
`

/** The owed entries one build chunk covers: the oldest `?`, as the bound the
 *  chunk's rowid allocation and clear bind. Entries recorded after it read
 *  this get higher rowids and wait for a later chunk. On the clear the bound
 *  is correctness; on the allocation it only sizes the chunk, since a row
 *  given its rowid early is indexed in that chunk and skipped by its own. */
const SELECT_OWED_CHUNK_BOUND_SQL = `
  SELECT max(rowid) AS upTo FROM (SELECT rowid FROM blocks_fts_owed ORDER BY rowid LIMIT ?)
`

/** The rowid map's high-water mark before a chunk: every rowid the chunk
 *  allocates is above it, since an INTEGER PRIMARY KEY takes max + 1. */
const SELECT_BLOCKS_FTS_MAX_ROWID_SQL = `SELECT coalesce(max(fts_rowid), 0) AS maxRowid FROM blocks_fts_rowids`

/** The owed half of {@link BACKFILL_BLOCKS_FTS_ROWIDS_SQL}. Every owed row
 *  that still exists gets a rowid, tombstones included, as
 *  `blocks_fts_insert` gives one, and in ARRIVAL order (the owed table's), as
 *  the per-row trigger would have: FTS5 keys its doclists by rowid, so the
 *  order rowids follow is the locality every MATCH reads with. A row that
 *  already has one keeps it (`OR IGNORE`) and was indexed when it got it. */
const BUILD_OWED_BLOCKS_FTS_ROWIDS_SQL = `
  INSERT OR IGNORE INTO blocks_fts_rowids (block_id)
  SELECT b.id
  FROM blocks_fts_owed o
  JOIN blocks b ON b.id = o.block_id
  WHERE o.rowid <= ?
  ORDER BY o.rowid
`

/** Index the rows the chunk just gave a rowid: exactly those above the
 *  pre-chunk high-water mark. Ascending rowids, so FTS5 appends. */
const BUILD_OWED_BLOCKS_FTS_SQL = `
  INSERT INTO blocks_fts (rowid, content, workspace_id, block_id)
  SELECT r.fts_rowid, b.content, b.workspace_id, b.id
  FROM blocks_fts_rowids r
  JOIN blocks b ON b.id = r.block_id
  WHERE r.fts_rowid > ?
    AND ${searchIndexedRowSql('b')}
  ORDER BY r.fts_rowid
`

const CLEAR_BLOCKS_FTS_OWED_CHUNK_SQL = `DELETE FROM blocks_fts_owed WHERE rowid <= ?`

/** Owed entries per build transaction. Bounds how long one build holds the
 *  write lock and how much one transaction writes, and makes a long build's
 *  progress survive a reload. */
export const DEFERRED_SEARCH_INDEX_CHUNK = 50_000


// ============================================================================
// ANALYZE / planner stats. wa-sqlite has no automatic ANALYZE. The sharp edge
// is a MISSING sqlite_stat1 row: SQLite then assumes ~10 rows for an equality
// seek, and every hot index here leads with workspace_id (real selectivity ~1
// on a client with one or two workspaces), which inverts join order. `PRAGMA
// optimize` decides WHEN to re-analyze; one part of arming it is load-bearing
// and pinned by tests, see {@link ANALYZE_ARMING_PROBES}. Measurements and the
// alternatives considered: docs/pragma-optimize-spike/.
// ============================================================================

/** Dry run of what {@link ANALYZE_OPTIMIZE_SQL} is about to do, for logging.
 *
 *  Mask `0x03` is debug(`0x01`) + {@link ANALYZE_OPTIMIZE_SQL}'s `0x02` — so it
 *  reports exactly the work the real call will perform, verified byte-identical
 *  on the shipped build. `PRAGMA optimize(-1)` is the obvious-looking choice and
 *  is WRONG for this: it also sets `0x10000` ("analyze all tables"), so it
 *  reports work the real call declines to do. Keep the two masks in step. */
export const ANALYZE_DRY_RUN_SQL = `PRAGMA optimize(0x03)`

/** `0x02` — "analyze what might benefit" — and NOT the default mask.
 *
 *  Bare `PRAGMA optimize` is the obvious simplification and it silently
 *  re-samples: the default mask `0xfffe` carries a `0x10` bit imposing SQLite's
 *  own `SQLITE_DEFAULT_OPTIMIZE_LIMIT` of 2000, which `analysis_limit=0` does
 *  NOT clear — reinstating the fabricated selectivity of the module comment.
 *  Behaviour is version-dependent (confirmed on wa-sqlite 3.53.0), and `0xfffe`
 *  means "every bit we ever add", so naming `0x02` also opts out of bits SQLite
 *  adds later: revisit the mask on a SQLite upgrade rather than assuming. */
export const ANALYZE_OPTIMIZE_SQL = `PRAGMA optimize(0x02)`

/** ANALYZE here is UNBOUNDED, and that is load-bearing: every hot index leads
 *  with `workspace_id` (real selectivity ~1 on a client with one or two
 *  workspaces), so a SAMPLED pass records the sample size as the rows-per-value
 *  estimate — inverting join order exactly as a missing `sqlite_stat1` row
 *  does, at a magnitude that reads as plausible. No limit value avoids it: the
 *  estimate IS the limit, so an honest one would have to exceed the
 *  workspace's row count. See {@link ANALYZE_OPTIMIZE_SQL} for the other cap
 *  that has to stay off.
 *
 *  `analysis_limit` is CONNECTION state, so an ANALYZE inherits whatever was set
 *  last. Nothing in this tree sets it, so this asserts a precondition rather
 *  than winning a race — every ANALYZE here is unbounded whatever the connection
 *  carries. Paired with each statement in {@link analyzeUnbounded} for that
 *  reason, not hoisted to once per pass.
 *
 *  It is NOT a race guard, and should not be mistaken for one: the agent bridge
 *  executes arbitrary SQL on this connection outside {@link serializeAnalyze},
 *  so a deliberate `analysis_limit=400` can land between the pair. Closing that
 *  needs a lock across both statements, which {@link ClientSchemaBootstrapDb}'s
 *  execute/getOptional shape cannot express without deadlocking bootstrap shims.
 *
 *  Tabs are not the hazard: with an OPFS VFS each opens a DEDICATED worker, so
 *  they share the file, not a connection or its PRAGMA state. */
export const RESET_ANALYZE_SAMPLE_LIMIT_SQL = `PRAGMA analysis_limit=0`

export const SELECT_BLOCKS_COUNT_SQL = `SELECT COUNT(*) AS count FROM blocks`

/** The core hot tables: each `name` is what {@link runAnalyzeTables} analyzes,
 *  each `probe` a planner-visible query that ARMS the staleness check.
 *  The probes are load-bearing.
 *
 *  `PRAGMA optimize`'s stale-stats rule only considers tables the CONNECTION
 *  has planned a query against, so each hot table must be announced with an
 *  `EXPLAIN QUERY PLAN` that resolves to `SEARCH … USING INDEX` — a `SCAN`
 *  does not arm, which is why the `blocks` probe carries `deleted = 0` to
 *  match the partial index. Get that wrong and the probe is silently inert,
 *  so these and every contributed probe are pinned by a plan-reading test
 *  (`src/data/localSchema.test.ts`).
 *
 *  Param-free by design (a bound `?` would silently bind NULL through the
 *  hand-rolled bootstrap shims), and reads-only so `guardSyncedTableWrites`
 *  passes them through — a probe rewritten as a write would fail every
 *  boot's ANALYZE.
 *
 *  CORE tables only. A plugin's table is declared by that plugin, through
 *  `LocalSchemaContribution.analyzeTables` — see `resolveAnalyzeTables` in
 *  `src/data/localSchema.ts`, whose probes are what callers should pass to
 *  {@link runAnalyzeIfStale}. */
export const CORE_ANALYZE_TABLES: readonly LocalSchemaAnalyzeTable[] = [
  {name: 'blocks', probe: `SELECT id FROM blocks WHERE workspace_id = '' AND deleted = 0`},
  {name: 'block_types', probe: `SELECT block_id FROM block_types WHERE type = '' AND workspace_id = ''`},
  {name: 'block_aliases', probe: `SELECT block_id FROM block_aliases WHERE workspace_id = '' AND alias = ''`},
]

export const ANALYZE_ARMING_PROBES: readonly string[] = CORE_ANALYZE_TABLES.map(table => table.probe)

/** Per-name reprojection markers. Once `reprojectRefTypedProperties`
 *  has done a catch-up pass for property name `X`, a row keyed
 *  `reproject_ref:<X>` lands in `client_schema_state`. Subsequent
 *  cold-starts (kernel→merged delta, plugins→user-data delta) skip
 *  scanning blocks for `X` because the references processor has been
 *  maintaining `references_json` incrementally on every write since.
 *
 *  Marker is cleared (DELETE) when reprojection runs for a name whose
 *  current schema is no longer ref-typed (cleanup case): a future
 *  re-add-as-ref needs the catch-up scan again because writes during
 *  the non-ref window left properties_json values without
 *  references_json entries. */
export const REPROJECT_REF_MARKER_PREFIX = 'reproject_ref:'

export const SELECT_REPROJECT_REF_MARKERS_SQL = `
  SELECT key FROM client_schema_state WHERE key LIKE '${REPROJECT_REF_MARKER_PREFIX}%'
`

/** Completion markers for workspace-scoped repo.tx data backfills
 *  (`workspaceBackfillsFacet`). Keyed `workspace_backfill:<workspaceId>:<id>`;
 *  a row lands once a backfill has run for a workspace, so subsequent opens
 *  skip it. Local (never synced) — like the reproject markers, each device
 *  records its own completion. */
export const WORKSPACE_BACKFILL_MARKER_PREFIX = 'workspace_backfill:'

/** One-time post-upgrade marker: this client has re-scanned a workspace's
 *  staged `blocks_synced` rows under the relaxed reconcile gate, to heal
 *  deterministic-id shadows the old gate skip-staled (and whose change-queue
 *  entry it then consumed, so a normal queue-driven drain never re-evaluates
 *  them). Keyed `reconcile_rescan_v1:<workspaceId>` — once per workspace per
 *  client. */
export const RECONCILE_RESCAN_MARKER_PREFIX = 'reconcile_rescan_v1:'

/** Per-workspace, keyed `reconcile_rescan_flags_trusted_v1:<workspaceId>`: the
 *  one-time reconcile rescan may read only the workspace's flagged rows (scope
 *  'unapplied') instead of every staged row.
 *
 *  Sound because the two scopes differ only on rows whose `needs_apply` flag is
 *  cleared, and a cleared flag is the one thing a legacy device can have wrong
 *  (a shadow an old-gate drain skipped, a row the upgrade seed cleared).
 *  {@link RECORD_RECONCILE_FLAGS_TRUSTED_IF_COLD_SQL} records it only while no
 *  staged row of the workspace has one; from then on every flag is set by a
 *  delivery and cleared by a drain that judged the row. A deferred row stays
 *  flagged, so the narrow pass still re-judges it. The upgrade seed is the one
 *  other writer that clears flags, so it forgets these markers
 *  ({@link FORGET_RECONCILE_FLAGS_TRUSTED_SQL}).
 *
 *  Accepted, each costing at most a heal the repeating full pass used to give
 *  by accident: a row a pending-upload skip cleared whose upload is then
 *  rejected; a row still queued when the narrow pass reads its ids, which
 *  defers afterwards (it stays flagged, and the durable gap counts it); and, in
 *  a tab, a workspace that drained in the background before any gate mounted
 *  for it, which is not noted and keeps the full pass. */
export const RECONCILE_FLAGS_TRUSTED_MARKER_PREFIX = 'reconcile_rescan_flags_trusted_v1:'

/** The check and the write are one statement, so a drain window cannot land
 *  between them. The reconcile-marker term is cost only: it spares a workspace
 *  whose rescan is done a scan of `blocks_synced`, which no index serves.
 *  Params: flags-trusted key, reconcile key, workspace id. */
export const RECORD_RECONCILE_FLAGS_TRUSTED_IF_COLD_SQL = `
  INSERT OR IGNORE INTO client_schema_state (key, completed_at)
  SELECT ?, strftime('%s', 'now') * 1000
   WHERE NOT EXISTS (SELECT 1 FROM client_schema_state WHERE key = ?)
     AND NOT EXISTS (SELECT 1 FROM blocks_synced WHERE workspace_id = ? AND needs_apply = 0)
`

export const FORGET_RECONCILE_FLAGS_TRUSTED_SQL = `
  DELETE FROM client_schema_state WHERE key LIKE '${RECONCILE_FLAGS_TRUSTED_MARKER_PREFIX}%'
`

/** Per-workspace: this device has caught up on the workspace's first sync, so
 *  it opens without the sync gate (`workspaceFirstSync.ts`). Keyed
 *  `workspace_first_sync_v1:<workspaceId>`. */
export const WORKSPACE_FIRST_SYNC_MARKER_PREFIX = 'workspace_first_sync_v1:'

/** One-shot: workspaces this device already holds blocks for were opened here
 *  before the sync gate existed, so they are recorded as caught up rather than
 *  gated — the gate's repair pass can write a staged row over an unechoed
 *  local edit, which only a never-opened workspace is free of. A workspace
 *  mid-first-sync at the upgrade is recorded too, as it would have opened
 *  before. */
export const WORKSPACE_FIRST_SYNC_GRANDFATHERED_MARKER_KEY = 'workspace_first_sync_grandfathered_v1'

const SELECT_WORKSPACE_FIRST_SYNC_GRANDFATHERED_SQL = markerDoneSql(WORKSPACE_FIRST_SYNC_GRANDFATHERED_MARKER_KEY)

const RECORD_WORKSPACE_FIRST_SYNC_GRANDFATHERED_SQL = recordMarkerSql(WORKSPACE_FIRST_SYNC_GRANDFATHERED_MARKER_KEY)

const GRANDFATHER_WORKSPACE_FIRST_SYNC_SQL = `
  INSERT OR IGNORE INTO client_schema_state (key, completed_at)
  SELECT '${WORKSPACE_FIRST_SYNC_MARKER_PREFIX}' || w.id, strftime('%s', 'now') * 1000
    FROM workspaces w
   WHERE EXISTS (SELECT 1 FROM blocks b WHERE b.workspace_id = w.id)
`

// ============================================================================
// Bulk-apply ordered list. Run after `blocks` exists (PowerSync's schema
// initialization creates it). Idempotent (`IF NOT EXISTS`).
// ============================================================================

// A trigger created with `CREATE TRIGGER IF NOT EXISTS` is FROZEN on upgrade:
// once a trigger of that name exists, SQLite keeps the old body and silently
// ignores the new definition. So a client whose local DB was bootstrapped
// before a trigger's body changed keeps running the stale one forever.
//
// So triggers are re-applied from current source: `CLIENT_SCHEMA_STATEMENTS`
// prepends `DROP TRIGGER IF EXISTS <name>` to every CREATE TRIGGER (the
// test path), and the boot path drops + recreates only the triggers, core and
// plugin alike, whose `sqlite_master` text differs (`triggerRecreateStatements`).
// Either way a body change installs on next startup with no per-change
// migration. Only triggers are recreated — tables and indexes keep
// `IF NOT EXISTS` (dropping a table would destroy data). The bootstrap runs
// before the repo serves any write, so no write misses its trigger.
const CREATE_TRIGGER_NAME_RE = /^\s*CREATE\s+TRIGGER\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_]+)/i

const withTriggerRecreate = (statements: readonly string[]): string[] =>
  statements.flatMap(stmt => {
    const name = stmt.match(CREATE_TRIGGER_NAME_RE)?.[1]
    return name ? [`DROP TRIGGER IF EXISTS ${name}`, stmt] : [stmt]
  })

/** Run `fn` with `triggerName` temporarily dropped, then recreate it from
 *  `createSql` (its canonical definition) — even if `fn` throws. For a bulk
 *  maintenance write that must NOT fan out through a per-row
 *  side-effect trigger (e.g. a column backfill that would otherwise write one
 *  `row_events` row per block — hundreds of thousands of them). SQLite has no
 *  `DISABLE TRIGGER`, so drop+recreate is the equivalent; pass the same
 *  `CREATE` constant the bootstrap installs so the recreated trigger can't
 *  drift. This is the client analog of the server backfill's `DISABLE TRIGGER`
 *  bracketing. Bootstrap-only: there is no write-serving window in which the
 *  trigger is absent, and the boot path's drift check re-installs the
 *  trigger if this bracket dies between the DROP and the CREATE. */
const withTriggerSuspended = async (
  db: {execute: (sql: string) => Promise<unknown>},
  triggerName: string,
  createSql: string,
  fn: () => Promise<void>,
): Promise<void> => {
  await db.execute(`DROP TRIGGER IF EXISTS ${triggerName}`)
  try {
    await fn()
  } finally {
    await db.execute(createSql)
  }
}

const CLIENT_SCHEMA_BASE_STATEMENTS: readonly string[] = [
  // Tables
  CREATE_TX_CONTEXT_TABLE_SQL,
  SEED_TX_CONTEXT_ROW_SQL,
  CREATE_ROW_EVENTS_TABLE_SQL,
  CREATE_ROW_EVENTS_TX_INDEX_SQL,
  CREATE_ROW_EVENTS_BLOCK_INDEX_SQL,
  CREATE_ROW_EVENTS_CREATED_INDEX_SQL,
  CREATE_COMMAND_EVENTS_TABLE_SQL,
  CREATE_COMMAND_EVENTS_CREATED_INDEX_SQL,
  CREATE_COMMAND_EVENTS_WORKSPACE_INDEX_SQL,
  CREATE_BLOCK_ALIASES_TABLE_SQL,
  CREATE_BLOCK_ALIASES_WS_ALIAS_INDEX_SQL,
  CREATE_BLOCK_ALIASES_WS_ALIAS_LOWER_INDEX_SQL,
  CREATE_BLOCK_TYPES_TABLE_SQL,
  CREATE_BLOCK_TYPES_TYPE_WORKSPACE_INDEX_SQL,
  CREATE_BLOCKS_FTS_ROWIDS_TABLE_SQL,
  CREATE_BLOCKS_FTS_TABLE_SQL,
  CREATE_BLOCKS_FTS_OWED_TABLE_SQL,
  CREATE_CLIENT_SCHEMA_STATE_TABLE_SQL,
  CREATE_PS_CRUD_REJECTED_TABLE_SQL,
  CREATE_PS_CRUD_REJECTED_REJECTED_AT_INDEX_SQL,
  CREATE_PS_CRUD_REJECTED_TX_ID_INDEX_SQL,
  CREATE_BLOCKS_SYNCED_CHANGES_TABLE_SQL,
  CREATE_BLOCKS_SYNCED_CHANGES_ID_OP_INDEX_SQL,
  DROP_BLOCKS_WORKSPACE_TYPE_INDEX_SQL,
  // After CREATE_CLIENT_SCHEMA_STATE_TABLE_SQL above, which it deletes from.
  DROP_ANALYZE_INDEX_SET_MARKERS_SQL,
  // 3 row_events audit/history triggers
  CREATE_BLOCKS_INSERT_ROW_EVENT_TRIGGER_SQL,
  CREATE_BLOCKS_UPDATE_ROW_EVENT_TRIGGER_SQL,
  CREATE_BLOCKS_DELETE_ROW_EVENT_TRIGGER_SQL,
  // 2 upload-routing triggers, and the upload queue's own two
  CREATE_BLOCKS_UPLOAD_INSERT_TRIGGER_SQL,
  CREATE_BLOCKS_UPLOAD_UPDATE_TRIGGER_SQL,
  CREATE_PS_CRUD_FORGET_SEEN_CHECKPOINT_TRIGGER_SQL,
  CREATE_PS_CRUD_MARK_WRITTEN_OVER_TRIGGER_SQL,
  // 3 workspace-invariant triggers
  CREATE_BLOCKS_WORKSPACE_INVARIANT_INSERT_TRIGGER_SQL,
  CREATE_BLOCKS_WORKSPACE_INVARIANT_UPDATE_TRIGGER_SQL,
  CREATE_BLOCKS_CHILD_WORKSPACE_INVARIANT_INSERT_TRIGGER_SQL,
  // 2 parent-not-deleted triggers
  CREATE_BLOCKS_PARENT_NOT_DELETED_INSERT_TRIGGER_SQL,
  CREATE_BLOCKS_PARENT_NOT_DELETED_UPDATE_TRIGGER_SQL,
  // 3 block_aliases-maintenance triggers + 1 uniqueness-enforcement trigger
  CREATE_BLOCKS_ALIAS_INSERT_TRIGGER_SQL,
  CREATE_BLOCKS_ALIAS_UPDATE_TRIGGER_SQL,
  CREATE_BLOCKS_ALIAS_DELETE_TRIGGER_SQL,
  CREATE_BLOCK_ALIASES_WORKSPACE_UNIQUE_TRIGGER_SQL,
  // 3 block_types-maintenance triggers
  CREATE_BLOCKS_TYPE_INSERT_TRIGGER_SQL,
  CREATE_BLOCKS_TYPE_UPDATE_TRIGGER_SQL,
  CREATE_BLOCKS_TYPE_DELETE_TRIGGER_SQL,
  // 4 blocks_fts-maintenance triggers
  CREATE_BLOCKS_FTS_INSERT_TRIGGER_SQL,
  CREATE_BLOCKS_FTS_INSERT_DEFERRED_TRIGGER_SQL,
  CREATE_BLOCKS_FTS_UPDATE_TRIGGER_SQL,
  CREATE_BLOCKS_FTS_DELETE_TRIGGER_SQL,
  // 2 blocks_synced change-capture triggers (Layout B observer detection)
  CREATE_BLOCKS_SYNCED_CHANGES_INSERT_TRIGGER_SQL,
  CREATE_BLOCKS_SYNCED_CHANGES_DELETE_TRIGGER_SQL,
]

export const CLIENT_SCHEMA_STATEMENTS: readonly string[] = withTriggerRecreate(CLIENT_SCHEMA_BASE_STATEMENTS)

/** The same list split for the boot path: everything that is not a trigger,
 *  and the trigger CREATE statements by name. */
export const CLIENT_SCHEMA_NON_TRIGGER_STATEMENTS: readonly string[] =
  CLIENT_SCHEMA_BASE_STATEMENTS.filter(stmt => !CREATE_TRIGGER_NAME_RE.test(stmt))
export const triggerCreateSqlByName = (statements: readonly string[]): ReadonlyMap<string, string> => new Map(
  statements.flatMap(stmt => {
    const name = stmt.match(CREATE_TRIGGER_NAME_RE)?.[1]
    return name ? [[name, stmt] as const] : []
  }),
)
export const CLIENT_SCHEMA_TRIGGER_CREATE_SQL = triggerCreateSqlByName(CLIENT_SCHEMA_BASE_STATEMENTS)

/** SQLite stores a CREATE statement's text as written, except that it drops
 *  `IF NOT EXISTS`; whitespace outside string literals is ours. Compare after
 *  both normalizations. Whitespace inside a `'…'` literal is part of the
 *  trigger's behaviour (a RAISE message) and is kept. */
const normalizeTriggerSql = (sql: string): string =>
  sql
    .split(/('(?:[^']|'')*')/)
    .map((part, index) => (index % 2 === 1 ? part : part.replace(/\s+/g, ' ')))
    .join('')
    .replace(/CREATE TRIGGER IF NOT EXISTS /i, 'CREATE TRIGGER ')
    .trim()

export const triggerSqlMatches = (stored: string | null | undefined, createSql: string): boolean =>
  typeof stored === 'string' && normalizeTriggerSql(stored) === normalizeTriggerSql(createSql)

/** The SQL a database carries that runs by itself, read back from the file. */
export interface StoredSchemaObject {
  readonly type: 'trigger' | 'view'
  readonly name: string
}
export const SELECT_TRIGGERS_AND_VIEWS_SQL =
  `SELECT type, name FROM sqlite_master WHERE type IN ('trigger', 'view')`

/** A DROP for every stored trigger or view the code does not declare. The app
 *  declares no view, and PowerSync's core creates its own only for schema
 *  tables, of which the client schema has none (it uses raw tables). This
 *  retires an earlier build's triggers and tidies an imported file. It is not a
 *  defence against a crafted file, which can run SQL of its own before this and
 *  carry queued uploads: the import prompt says to use only your own backup. */
export const undeclaredSchemaDropStatements = (
  stored: readonly StoredSchemaObject[],
  declared: ReadonlyMap<string, string>,
): string[] => stored
  .filter(({name}) => !declared.has(name))
  .map(({type, name}) => `DROP ${type.toUpperCase()} IF EXISTS main."${name.replaceAll('"', '""')}"`)

/** DROP + CREATE pairs for every declared trigger whose stored definition is
 *  missing or differs from the code's. Read `stored` from `sqlite_master`, not
 *  from a version marker: a marker cannot see a trigger a crashed
 *  `withTriggerSuspended` left dropped. */
export const triggerRecreateStatements = (
  stored: ReadonlyMap<string, string>,
  declared: ReadonlyMap<string, string>,
): string[] => [...declared].flatMap(([name, createSql]) =>
  triggerSqlMatches(stored.get(name), createSql) ? [] : [`DROP TRIGGER IF EXISTS ${name}`, createSql])

export const SELECT_CLIENT_SCHEMA_TRIGGERS_SQL = `SELECT name, sql FROM sqlite_master WHERE type = 'trigger'`

export const CLIENT_SCHEMA_TRIGGER_NAMES: readonly string[] = [...CLIENT_SCHEMA_TRIGGER_CREATE_SQL.keys()]

interface ClientSchemaBootstrapDb {
  execute: (sql: string, params?: unknown[]) => Promise<unknown>
  getOptional: <T>(sql: string, params?: unknown[]) => Promise<T | null>
}

/** Run after CLIENT_SCHEMA_STATEMENTS to populate block_aliases from
 *  pre-existing blocks rows on the first app start that includes the
 *  alias-index schema. Subsequent starts are a single cheap LIMIT 1
 *  read because triggers maintain the table from then on.
 *
 *  Tests open a fresh database with no blocks → noop. Production
 *  picks up the existing PowerSync-synced blocks → one large INSERT
 *  on the first start, then noop on every start after. */
export const backfillBlockAliasesIfEmpty = async (
  db: ClientSchemaBootstrapDb,
): Promise<void> => {
  if (await isMarkerSet(db, SELECT_BLOCK_ALIASES_BACKFILL_DONE_SQL)) return
  await db.execute(BACKFILL_BLOCK_ALIASES_SQL)
  // Record completion regardless of whether any rows were inserted —
  // an empty workspace is fully backfilled too, and we don't want to
  // re-scan blocks on every start in that case.
  await db.execute(RECORD_BLOCK_ALIASES_BACKFILL_DONE_SQL)
}

export const backfillBlockTypesIfEmpty = async (
  db: ClientSchemaBootstrapDb,
): Promise<void> => {
  if (await isMarkerSet(db, SELECT_BLOCK_TYPES_BACKFILL_DONE_SQL)) return
  await db.execute(BACKFILL_BLOCK_TYPES_SQL)
  await db.execute(RECORD_BLOCK_TYPES_BACKFILL_DONE_SQL)
}

export const backfillBlocksFtsIfEmpty = async (
  db: ClientSchemaBootstrapDb,
): Promise<void> => {
  if (await isMarkerSet(db, SELECT_BLOCKS_FTS_BACKFILL_DONE_SQL)) return
  await db.execute(BACKFILL_BLOCKS_FTS_ROWIDS_SQL)
  await db.execute(BACKFILL_BLOCKS_FTS_SQL)
  await db.execute(RECORD_BLOCKS_FTS_BACKFILL_DONE_SQL)
}

/** One-shot local derivation pass: {@link PRUNE_UI_STATE_BLOCKS_FTS_SQL}. A
 *  rebuild of the index (clear it and its backfill marker) recovers anything
 *  this gets wrong. */
export const pruneUiStateSearchIndexOnce = async (
  db: ClientSchemaBootstrapDb,
): Promise<void> => {
  if (await isMarkerSet(db, SELECT_BLOCKS_FTS_UI_STATE_PRUNED_SQL)) return
  await db.execute(PRUNE_UI_STATE_BLOCKS_FTS_SQL)
  await db.execute(RECORD_BLOCKS_FTS_UI_STATE_PRUNED_SQL)
}

/** Index every row a bulk load deferred (`blocks_fts_insert_deferred`) and
 *  clear the record of the debt, a chunk of the oldest entries per
 *  transaction, so each clear commits with the rows it vouches for. Returns how
 *  many owed entries it cleared; with nothing owed it is one write transaction
 *  holding one empty read.
 *
 *  Reads each owed row as it is NOW: one updated since its insert already has
 *  a rowid from `blocks_fts_update`, which indexed it; one deleted is skipped.
 *
 *  Every read is inside the write transaction: a reader connection can lag
 *  the writer, and an owed table read there as empty would skip the build.
 *
 *  Two callers: the sync observer, at the end of each drain, and client
 *  bootstrap, for a process that died with the debt outstanding. */
export const buildDeferredSearchIndex = async (
  db: {
    writeTransaction: <T>(fn: (tx: {
      execute: (sql: string, params?: unknown[]) => Promise<unknown>
      getOptional: <R>(sql: string, params?: unknown[]) => Promise<R | null>
    }) => Promise<T>) => Promise<T>
  },
  chunkSize: number = DEFERRED_SEARCH_INDEX_CHUNK,
): Promise<number> => {
  let cleared = 0
  for (;;) {
    const chunk = await db.writeTransaction(async tx => {
      const bound = await tx.getOptional<{upTo: number | null}>(SELECT_OWED_CHUNK_BOUND_SQL, [chunkSize])
      const upTo = bound?.upTo ?? null
      if (upTo === null) return null
      const mark = await tx.getOptional<{maxRowid: number}>(SELECT_BLOCKS_FTS_MAX_ROWID_SQL)
      await tx.execute(BUILD_OWED_BLOCKS_FTS_ROWIDS_SQL, [upTo])
      await tx.execute(BUILD_OWED_BLOCKS_FTS_SQL, [mark?.maxRowid ?? 0])
      const result = await tx.execute(CLEAR_BLOCKS_FTS_OWED_CHUNK_SQL, [upTo]) as {rowsAffected?: number} | undefined
      return result?.rowsAffected ?? 0
    })
    if (chunk === null) break
    cleared += chunk
  }
  return cleared
}

export const grandfatherWorkspaceFirstSync = async (
  db: ClientSchemaBootstrapDb,
): Promise<void> => {
  if (await isMarkerSet(db, SELECT_WORKSPACE_FIRST_SYNC_GRANDFATHERED_SQL)) return
  await db.execute(GRANDFATHER_WORKSPACE_FIRST_SYNC_SQL)
  await db.execute(RECORD_WORKSPACE_FIRST_SYNC_GRANDFATHERED_SQL)
}

/**
 * Idempotent local-schema migration for the `user_updated_at` split.
 * `blocks` / `blocks_synced` are created with CREATE TABLE IF NOT EXISTS, so
 * adding the column to `BLOCK_STORAGE_COLUMNS` does NOT add it to an existing
 * device's tables — yet it immediately appears in every generated statement
 * (INSERT_SQL, the observer's upsert, the raw-table put), so an un-migrated
 * device would fail "no such column" on the first write/sync. PRAGMA
 * table_info + ALTER TABLE ADD COLUMN on BOTH tables, guarded so a fresh
 * install (column already present from CREATE) doesn't throw "duplicate column
 * name".
 *
 * When the column is newly added, backfill `blocks` once so the stored value
 * is fully populated (no lingering NULLs — `parseBlockRow` falls back to
 * `updated_at` on read, but we keep the column honest). The backfill is
 * bracketed by `withTriggerSuspended`: the only trigger that fires on a
 * `user_updated_at`-only UPDATE is `blocks_row_event_update` (AFTER UPDATE ON
 * blocks, no column scope), and a full-table backfill through it would write
 * one `row_events` row per block. The FTS/alias/type triggers are column-scoped
 * (content/properties_json/deleted/workspace_id) and the upload trigger is
 * source-gated, so neither fires here. `blocks_synced` gets the column (the
 * raw-table put binds it) but no backfill — it's a passive sync landing zone
 * overwritten by deliveries.
 */
export const ensureBlockUserUpdatedAtColumn = async (db: {
  execute: (sql: string) => Promise<unknown>
  getAll: <T>(sql: string) => Promise<T[]>
}): Promise<void> => {
  let backfillBlocks = false
  for (const table of ['blocks', 'blocks_synced'] as const) {
    const columns = await db.getAll<{name: string}>(`PRAGMA table_info(${table})`)
    if (!columns.some(c => c.name === 'user_updated_at')) {
      await db.execute(`ALTER TABLE ${table} ADD COLUMN user_updated_at INTEGER`)
      if (table === 'blocks') backfillBlocks = true
    }
  }
  // Backfill only right after the ALTER — every existing `blocks` row is NULL
  // then. On later boots the column already exists, so we skip the backfill
  // (and its full-table scan) entirely.
  if (backfillBlocks) {
    await withTriggerSuspended(
      db,
      'blocks_row_event_update',
      CREATE_BLOCKS_UPDATE_ROW_EVENT_TRIGGER_SQL,
      async () => {
        await db.execute('UPDATE blocks SET user_updated_at = updated_at')
      },
    )
  }
}

/**
 * Idempotent local-schema migration for the staging `needs_apply` flag.
 *
 * The column arrives defaulting to "unapplied", which is right for every future
 * delivery and wrong for every row already staged — so a device that upgrades
 * mid-life would read its whole workspace as behind. {@link SEED_STAGING_NEEDS_APPLY_SQL}
 * clears it once for the rows a drain demonstrably already handled; see its
 * header for why a one-shot approximation is the right tool there and would not
 * be anywhere else.
 *
 * Fresh installs skip both — `CREATE_BLOCKS_SYNCED_TABLE_SQL` carries the
 * column, so there is nothing to ALTER and nothing staged to seed. They do NOT
 * skip the marker read, which is why this runs with the other one-shot
 * backfills rather than beside the CREATEs: `client_schema_state` is created by
 * `CLIENT_SCHEMA_STATEMENTS`, and reading its marker before that exists throws
 * and aborts the whole bootstrap — on a brand-new profile, which is the one
 * case with nothing to migrate.
 */
export const ensureStagingNeedsApplyColumn = async (
  db: ClientSchemaBootstrapDb & {getAll: <T>(sql: string) => Promise<T[]>},
): Promise<void> => {
  const columns = await db.getAll<{name: string}>('PRAGMA table_info(blocks_synced)')
  if (columns.length === 0) return
  for (const column of STAGING_LOCAL_COLUMNS) {
    if (columns.some(existing => existing.name === column.name)) continue
    await db.execute(`ALTER TABLE blocks_synced ADD COLUMN ${column.definition}`)
  }
  // Marker-gated, NOT gated on "did this invocation add the column" — those two
  // are not the same claim, and the difference is the whole failure mode: a
  // crash or a throw between the ALTER and the seed leaves the column present
  // and every staged row flagged, and a run keyed on the ALTER never seeds
  // again. That reads as a permanent gap in every workspace, so every one-way
  // pass refuses for the life of the install. The marker retries instead.
  if (await isMarkerSet(db, SELECT_STAGING_NEEDS_APPLY_SEEDED_SQL)) return
  await db.execute(SEED_STAGING_NEEDS_APPLY_SQL)
  await db.execute(FORGET_RECONCILE_FLAGS_TRUSTED_SQL)
  await db.execute(RECORD_STAGING_NEEDS_APPLY_SEEDED_SQL)
}

/**
 * Idempotent local-schema migration for undo grouping (issue #306): add
 * `group_id` to `tx_context` and `row_events` on upgrading devices.
 * Both tables are created with CREATE TABLE IF NOT EXISTS, so adding the
 * column to the CREATE statements does NOT add it to an existing device's
 * tables — yet the commit pipeline's tx_context UPDATE and the recreated
 * row_events triggers reference it unconditionally, so an un-migrated
 * device would fail "no such column" on the first `repo.tx`.
 *
 * MUST run before ANY re-creation of the row_events trigger bodies from
 * the current constants — that is the `CLIENT_SCHEMA_STATEMENTS` loop AND
 * `withTriggerSuspended` inside {@link ensureBlockUserUpdatedAtColumn}
 * (its backfill bracket re-installs `blocks_row_event_update` from the
 * NEW body, which inserts into `row_events.group_id`). SQLite accepts a
 * CREATE TRIGGER referencing a missing column and fails only at fire
 * time, so a wrong ordering isn't caught at bootstrap — it surfaces as
 * "no such column: group_id" on a concurrent old-tab write.
 * A table that does not exist yet is skipped — the CREATE that follows
 * carries the column (and appends it LAST, so fresh and ALTER-upgraded
 * layouts match). No backfill: NULL group_id simply means "ungrouped",
 * which is the correct reading for all pre-existing history. No trigger
 * suspension: ALTER TABLE fires no row triggers.
 */
export const ensureUndoGroupIdColumns = async (db: {
  execute: (sql: string) => Promise<unknown>
  getAll: <T>(sql: string) => Promise<T[]>
}): Promise<void> => {
  for (const table of ['tx_context', 'row_events'] as const) {
    const columns = await db.getAll<{name: string}>(`PRAGMA table_info(${table})`)
    if (columns.length === 0) continue
    if (!columns.some(c => c.name === 'group_id')) {
      await db.execute(`ALTER TABLE ${table} ADD COLUMN group_id TEXT`)
    }
  }
}

/** Add `local_write_since` to a delivery queue an earlier build created. Its
 *  entries default to "not written over", as that build treated them. */
export const ensureLocalWriteSinceColumn = async (db: {
  execute: (sql: string) => Promise<unknown>
  getAll: <T>(sql: string) => Promise<T[]>
}): Promise<void> => {
  const columns = await db.getAll<{name: string}>('PRAGMA table_info(blocks_synced_changes)')
  if (columns.length === 0 || columns.some(column => column.name === 'local_write_since')) return
  await db.execute(`ALTER TABLE blocks_synced_changes ADD COLUMN ${LOCAL_WRITE_SINCE_COLUMN_SQL}`)
}

/** Live `blocks` row count. Only the manual command uses it, for its toast —
 *  the automatic path no longer counts anything to decide (SQLite does), which
 *  is most of why it got cheap. A covering index scan: fine for a user-initiated
 *  command, not for every boot. */
export const getBlocksCount = async (
  db: ClientSchemaBootstrapDb,
): Promise<number> => {
  const row = await db.getOptional<{count: number}>(SELECT_BLOCKS_COUNT_SQL)
  return row?.count ?? 0
}

export interface AnalyzeResult {
  /** What the dry run said `PRAGMA optimize` would do — one `ANALYZE "main"."x"`
   *  per table it decided was stale, `[]` when nothing was. `null` means the db
   *  surface returned no rows from `execute` (a bootstrap shim that discards
   *  them), NOT that nothing happened: the optimize still ran, we just can't
   *  report what it did. Observability only; nothing branches on it. */
  proposed: string[] | null
  /** Tables a bulk writer had recorded as owed ({@link recordAnalyzeOwed}),
   *  analyzed unconditionally before the optimize. */
  owed: readonly string[]
}

/** Announce interest in the hot tables so the staleness check considers them.
 *  See {@link ANALYZE_ARMING_PROBES} for why this is required.
 *
 *  Guarded per probe. A missing table must not abort the pass: the alternative
 *  failure mode is "this session gets no stats at all", which is strictly worse
 *  than one unarmed table, and is a mode this code has already been burned by.
 *  A probe that silently fails still shows up as an unrepaired table, which is
 *  what the tests assert on — so the guard doesn't blunt the pin. */
const armAnalyzeProbes = async (
  db: ClientSchemaBootstrapDb,
  probes: readonly string[],
): Promise<void> => {
  for (const probe of probes) {
    try {
      await db.execute(`EXPLAIN QUERY PLAN ${probe}`)
    } catch (error) {
      console.warn('[clientSchema] ANALYZE arming probe failed:', probe, error)
    }
  }
}

/** PowerSync's `execute` resolves to a `QueryResult` whose rows live under
 *  `rows._array`; the hand-rolled bootstrap shims resolve to nothing. Read it
 *  defensively rather than widening {@link ClientSchemaBootstrapDb} — the
 *  optimize does not depend on this, only the log line does. */
const readOptimizeRows = (result: unknown): string[] | null => {
  const rows = (result as {rows?: {_array?: unknown[]}} | undefined)?.rows?._array
  if (!Array.isArray(rows)) return null
  return rows
    .map(row => (row as {optimize?: unknown}).optimize)
    .filter((sql): sql is string => typeof sql === 'string')
}

/** Serializes the ANALYZE entry points against each other and against
 *  themselves.
 *
 *  Several schedulers point at them (repoProvider's boot and first-sync checks,
 *  the bulk writers, the manual command) and the boot/first-sync pair has
 *  overlapped before. Two concurrent passes are two multi-second parks of this
 *  tab's SQLite connection to reach one settled `sqlite_stat1`.
 *
 *  Scope, stated because it is not total: this is a module-level chain, so it
 *  coordinates one TAB. Tabs do not share a connection here (each opens a
 *  dedicated worker — see {@link RESET_ANALYZE_SAMPLE_LIMIT_SQL}), they share
 *  the database file, and `navigator.locks` keeps their writes apart. So two
 *  tabs can each run a pass: duplicated work, not a wrong result.
 *
 *  Corollary worth knowing before reasoning about staleness across connections:
 *  writing `sqlite_stat1` does NOT bump `schema_version` on its own, so an
 *  already-open connection would keep its old query plans for its lifetime.
 *  `analyzeUnbounded` therefore bumps the cookie explicitly once the pass is
 *  done — which is load-bearing now that a single tab has a reader pool, not
 *  just other tabs, reading through connections it did not analyze on. */
let analyzeChain: Promise<unknown> = Promise.resolve()
const serializeAnalyze = <T>(run: () => Promise<T>): Promise<T> => {
  // `.then(run, run)`, both arms deliberately: a throwing pass must not poison
  // the queue for every later one. The rejection still reaches this call's own
  // caller through `next` — only the chain swallows it.
  const next = analyzeChain.then(run, run)
  analyzeChain = next
  return next
}

/** Re-ANALYZE whatever SQLite considers stale — a table whose index has no
 *  `sqlite_stat1` row (a freshly created index, or one whose table was dropped
 *  and rebuilt), or whose recorded row count has drifted ~10x from the live one.
 *  Usually a no-op; measured at 0ms on a settled 347k-block client.
 *
 *  Still belongs off the first-paint critical path (deep idle / post-sync): when
 *  it DOES fire it runs a real ANALYZE on the single SQLite worker, and on a
 *  cold fresh device that can be every table at once.
 *
 *  Deliberately on the catch-up idle tier, which force-runs on a deadline. A
 *  freshly created index has NO `sqlite_stat1` row, and SQLite then assumes ~10
 *  rows for an equality seek on its leading column — the join-order inversion
 *  this module exists to prevent. So between a release adding an index and this
 *  pass running, plans are pathological. Bounding that at 30s is worth the
 *  ~0.3-1.2s the pass costs; waiting for genuine idle would trade a bounded
 *  pause for an unbounded stretch of bad plans.
 *
 *  `probes` defaults to the CORE tables. A caller that can reach the local-schema
 *  contributions should pass `installedAnalyzeArmingProbes()` instead, so
 *  plugin-owned tables are armed too; the default is what a bootstrap-time
 *  caller with no runtime yet gets.
 *
 *  Deliberately not gated on "is the observer still materializing?" (tried and
 *  reverted). A partial baseline is fine — join order turns on orders of
 *  magnitude — and every cheap probe for it is wrong: `observer.materializeWorkspace`
 *  reads `blocks_synced` directly and never touches `blocks_synced_changes`, and
 *  "staged rows not yet in blocks" stays true forever for a permanently-
 *  undecryptable workspace, wedging the gate shut. If revisited, thread the
 *  observer's own in-flight state in and fall through to ANALYZE on exhaustion
 *  rather than skipping. */
export const runAnalyzeIfStale = async (
  db: ClientSchemaBootstrapDb,
  probes: readonly string[] = ANALYZE_ARMING_PROBES,
): Promise<AnalyzeResult> => serializeAnalyze(async () => {
  // The optimize cannot see growth under ~10x, so what a writer owed goes first.
  const owed = await readAnalyzeOwed(db)
  if (owed.length > 0) await analyzeTablesUnbounded(db, owed)
  await armAnalyzeProbes(db, probes)
  // The dry run fixes `proposed` BEFORE anything analyzes, which is what makes
  // it a report of the optimize's own decision rather than of leftover state.
  const proposed = readOptimizeRows(await db.execute(ANALYZE_DRY_RUN_SQL))
  await analyzeUnbounded(db, ANALYZE_OPTIMIZE_SQL)
  return {proposed, owed}
})

/** Every ANALYZE in this module goes through here, so the reset cannot be
 *  forgotten at a fourth site. Paired, not hoisted to the top of a pass:
 *  {@link RESET_ANALYZE_SAMPLE_LIMIT_SQL} is only sound adjacent to the
 *  statement it protects. */
const analyzeUnbounded = async (
  db: ClientSchemaBootstrapDb,
  ...statements: readonly string[]
): Promise<void> => {
  for (const sql of statements) {
    await db.execute(RESET_ANALYZE_SAMPLE_LIMIT_SQL)
    await db.execute(sql)
  }

  // Writing `sqlite_stat1` does not bump `schema_version` (see the note on
  // `runAnalyzeIfStale`), so a connection that was already open keeps the old
  // plans for its lifetime. That used to cost only other TABS; with a reader
  // pool the reads of THIS tab go to a connection that would keep the
  // pre-ANALYZE plans too — losing most of the benefit until reload, on exactly
  // the queries ANALYZE was run for. A no-op DDL bumps the cookie, and every
  // connection reloads `sqlite_stat1` on its next statement.
  //
  // Both statements are idempotent because two tabs can finish ANALYZE at the
  // same time and interleave: `analyzeChain` serialises within a tab, not
  // across them, so an unconditional DROP can find the table already gone and
  // report a failure for a pass that actually succeeded. Any interleaving still
  // moves the cookie at least once, which is all this needs.
  await db.execute('CREATE TABLE IF NOT EXISTS __km_analyze_bump(x)')
  await db.execute('DROP TABLE IF EXISTS __km_analyze_bump')
}

/** A bulk writer's record that `sqlite_stat1` is behind for a table, one
 *  `client_schema_state` row per table. `PRAGMA optimize` re-analyzes a table
 *  only once its row count drifts ~10x, so one that tripled keeps its old count,
 *  and an index that was EMPTY when last analyzed keeps its `0 0` row and reads
 *  as empty however full it is.
 *
 *  Recorded BEFORE the write, so a reload, a tab that dies or a refresh that
 *  fails all leave it for the next {@link runAnalyzeIfStale}; cleared only by an
 *  ANALYZE of that table that succeeded. Local, like the stats it is about.
 *
 *  Accepted: another tab's boot check can repay a marker while the write is
 *  still going. The writer's own refresh covers the rest unless it dies too. */
export const ANALYZE_OWED_MARKER_PREFIX = 'analyze_owed:'

/** One row, so it reads through `getOptional`: the bootstrap shims' `execute`
 *  hands back no rows. */
const SELECT_ANALYZE_OWED_SQL = String.raw`
  SELECT group_concat(substr(key, ${ANALYZE_OWED_MARKER_PREFIX.length + 1}), char(31)) AS tables
    FROM client_schema_state
   WHERE key LIKE 'analyze\_owed:%' ESCAPE '\'
`

const analyzeOwedKey = (table: string): string => `${ANALYZE_OWED_MARKER_PREFIX}${table}`

export const recordAnalyzeOwed = async (
  db: ClientSchemaBootstrapDb,
  tables: readonly string[],
): Promise<void> => {
  for (const table of tables) await db.execute(RECORD_KEYED_MARKER_SQL, [analyzeOwedKey(table)])
}

export const readAnalyzeOwed = async (db: ClientSchemaBootstrapDb): Promise<string[]> => {
  const row = await db.getOptional<{tables: string | null}>(SELECT_ANALYZE_OWED_SQL)
  return row?.tables ? row.tables.split('\x1f') : []
}

/** Inside {@link serializeAnalyze} only. Settles each table's owed marker once
 *  its ANALYZE has succeeded. */
const analyzeTablesUnbounded = async (
  db: ClientSchemaBootstrapDb,
  tables: readonly string[],
): Promise<void> => {
  await analyzeUnbounded(
    db, ...tables.map(table => `ANALYZE "main"."${table.replaceAll('"', '""')}"`),
  )
  for (const table of tables) await db.execute(DELETE_KEYED_MARKER_SQL, [analyzeOwedKey(table)])
}

/** Unconditional ANALYZE of the named tables, for a bulk writer that KNOWS it
 *  grew them — see {@link ANALYZE_OWED_MARKER_PREFIX} for why the drift check
 *  cannot stand in, and for the marker a writer records first.
 *
 *  A full scan of each table on the writer (the only connection on CoopSync):
 *  keep it off the render path. */
export const runAnalyzeTables = async (
  db: ClientSchemaBootstrapDb,
  tables: readonly string[],
): Promise<void> => serializeAnalyze(() => analyzeTablesUnbounded(db, tables))

/** Unconditional `ANALYZE` for the manual command-palette command.
 *
 *  The escape hatch for the case the heuristic can't model: stats that are
 *  present and schema-current but wrong for the current query mix — where the
 *  automatic path, by design, walks away. Reports the table size so the caller
 *  can surface it.
 *
 *  A multi-second scan holding the single SQLite worker, so it stays manual and
 *  off the render path. */
export const runAnalyzeNow = async (
  db: ClientSchemaBootstrapDb,
): Promise<{count: number}> => serializeAnalyze(async () => {
  const count = await getBlocksCount(db)
  await analyzeUnbounded(db, 'ANALYZE')
  return {count}
})

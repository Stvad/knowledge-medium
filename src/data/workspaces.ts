import { PostgrestError } from '@supabase/supabase-js'
import { v5 as uuidv5 } from 'uuid'
import { supabase } from '@/services/supabase'
import type {
  Workspace,
  WorkspaceInvitation,
  WorkspaceMembership,
  WorkspaceMemberWithEmail,
  WorkspaceRole,
} from '@/types'
import type { Repo } from './repo'
import type { ParkHandle } from '@/data/internals/idleMarkerJobs'
import {
  parsePropertiesMigration,
  readIsChildBackedWorkspace,
  parseWorkspaceMemberRow,
  parseWorkspaceRow,
  type WorkspaceMemberRow,
  type WorkspaceRow,
} from '@/data/workspaceSchema'

const assertSupabase = () => {
  if (!supabase) {
    throw new Error('Supabase is not configured; workspace RPCs require remote sync')
  }
  return supabase
}

// A failed request answers with a plain object, whose message no `instanceof
// Error` check would show, so what this file throws is a PostgrestError.

const toNumber = (value: number | string): number =>
  typeof value === 'number' ? value : Number(value)

// ---------------------------------------------------------------------------
// RPC payload parsing — Postgres returns numeric bigints as strings via PostgREST.
// ---------------------------------------------------------------------------

// @projects: workspaces
type RpcWorkspaceRow = {
  id: string
  name: string
  owner_user_id: string
  create_time: number | string
  update_time: number | string
  // E2EE columns (§7). create_workspace returns the full row via to_jsonb,
  // so the projection must list them; parseRpcWorkspace carries them into
  // the domain Workspace so the optimistic prime preserves the canary.
  encryption_mode: string
  wk_canary: string | null
  // Properties-as-blocks rollout lever (docs/properties-as-blocks-migration.html §6). Optional: RPCs
  // deployed before the column exist return rows without it; absence
  // parses as 'cell' (dormant).
  properties_migration?: string | null
}

const parseRpcWorkspace = (row: RpcWorkspaceRow): Workspace => ({
  id: row.id,
  name: row.name,
  ownerUserId: row.owner_user_id,
  createTime: toNumber(row.create_time),
  updateTime: toNumber(row.update_time),
  encryptionMode: row.encryption_mode,
  wkCanary: row.wk_canary,
  propertiesMigration: parsePropertiesMigration(row.properties_migration),
})

// @projects: workspace_members
type RpcWorkspaceMemberRow = {
  id: string
  workspace_id: string
  user_id: string
  role: string
  create_time: number | string
}

const parseRpcWorkspaceMember = (row: RpcWorkspaceMemberRow): WorkspaceMembership => ({
  id: row.id,
  workspaceId: row.workspace_id,
  userId: row.user_id,
  role: row.role as WorkspaceRole,
  createTime: toNumber(row.create_time),
})

// @projects: workspace_invitations + workspace_name?, invited_by_email?
type RpcWorkspaceInvitationRow = {
  id: string
  workspace_id: string
  workspace_name?: string
  email: string
  role: string
  invited_by_user_id: string
  create_time: number | string
  invited_by_email?: string | null
}

const parseRpcWorkspaceInvitation = (row: RpcWorkspaceInvitationRow): WorkspaceInvitation => ({
  id: row.id,
  workspaceId: row.workspace_id,
  workspaceName: row.workspace_name,
  email: row.email,
  role: row.role as Exclude<WorkspaceRole, 'owner'>,
  invitedByUserId: row.invited_by_user_id,
  invitedByEmail: row.invited_by_email,
  createTime: toNumber(row.create_time),
})

// @projects: workspace_members + email
type RpcWorkspaceMemberWithEmailRow = {
  id: string
  workspace_id: string
  user_id: string
  role: string
  email: string
  create_time: number | string
}

const parseRpcWorkspaceMemberWithEmail = (
  row: RpcWorkspaceMemberWithEmailRow,
): WorkspaceMemberWithEmail => ({
  id: row.id,
  workspaceId: row.workspace_id,
  userId: row.user_id,
  role: row.role as WorkspaceRole,
  email: row.email,
  createTime: toNumber(row.create_time),
})

// ---------------------------------------------------------------------------
// RPC wrappers
// ---------------------------------------------------------------------------

// Server-side, RLS-gated access check. We use this at bootstrap to decide
// whether to trust a URL hash workspace id BEFORE relying on PowerSync's
// local replication — `waitForFirstSync` returns instantly on subsequent
// visits (first sync already done, persistent IndexedDB), so polling for
// the local row to "appear" is unreliable as an access check.
//
// Tri-state result so the caller can distinguish offline / transient
// failure from a real "no access":
//
//   - 'allowed' — RLS lets us read the row; trust the URL.
//   - 'denied'  — request succeeded with no row. RLS denial OR a
//                 deleted/non-existent workspace; both mean "fall through
//                 to the default workspace" since the user provably can't
//                 see it.
//   - 'unknown' — transport failure (offline, 5xx, JWT refresh in flight,
//                 structured PostgREST error). We can't tell allowed
//                 from denied, so the caller MUST NOT silently bump the
//                 user to a different workspace — that misroutes anyone
//                 offline with a previously-cached workspace they
//                 legitimately have access to.
export type WorkspaceAccessResult =
  | {kind: 'allowed'}
  | {kind: 'denied'}
  | {kind: 'unknown', error: unknown}

export const canAccessRemoteWorkspace = async (
  workspaceId: string,
): Promise<WorkspaceAccessResult> => {
  const client = assertSupabase()
  try {
    const {data, error} = await client
      .from('workspaces')
      .select('id')
      .eq('id', workspaceId)
      .maybeSingle()
    if (error) {
      // Structured PostgREST/auth error (JWT expired, 5xx, schema cache
      // miss, etc.). Treat as unknown rather than denied so we don't
      // misroute on a transient failure.
      return {kind: 'unknown', error}
    }
    return data ? {kind: 'allowed'} : {kind: 'denied'}
  } catch (error) {
    // Network failure thrown by fetch (TypeError: Failed to fetch,
    // AbortError, DNS, etc.) — the user is offline or the server is
    // unreachable.
    return {kind: 'unknown', error}
  }
}

// Both create_workspace and ensure_personal_workspace return a jsonb
// envelope { workspace, member [, inserted] } so the client gets the
// canonical member row in the same round-trip as the workspace. Priming
// local state with the canonical member id avoids the duplicate rows
// that used to come from a synthetic-id local prime + canonical row
// arriving via sync (the raw workspace_members table has no UNIQUE
// constraint on (workspace_id, user_id) to dedupe them).
//
// The RPCs no longer seed a workspace root block. Bootstrap creates
// today's daily note client-side via getOrCreateDailyNote, which is
// idempotent under deterministic UUIDs — no soft-lock if the client
// crashes between RPC and seed write because there's no separate seed
// step to crash between.
type WorkspaceCreationPayload = {
  workspace: RpcWorkspaceRow
  member: RpcWorkspaceMemberRow
}

type EnsurePersonalWorkspacePayload = WorkspaceCreationPayload & {
  inserted: boolean
}

export interface CreatedWorkspace {
  workspace: Workspace
  member: WorkspaceMembership
}

export interface EnsuredPersonalWorkspace {
  workspace: Workspace
  member: WorkspaceMembership
  inserted: boolean
}

const parseCreatedWorkspace = (payload: WorkspaceCreationPayload): CreatedWorkspace => ({
  workspace: parseRpcWorkspace(payload.workspace),
  member: parseRpcWorkspaceMember(payload.member),
})

export const ensurePersonalWorkspace = async (): Promise<EnsuredPersonalWorkspace> => {
  const client = assertSupabase()
  const {data, error} = await client.rpc('ensure_personal_workspace')
  if (error) throw new PostgrestError(error)
  if (!data) throw new Error('ensure_personal_workspace returned no payload')
  const payload = data as EnsurePersonalWorkspacePayload
  return {
    ...parseCreatedWorkspace(payload),
    inserted: payload.inserted,
  }
}

/** E2EE create params (§8.1). Omitted ⇒ a plaintext workspace, identical to
 *  the original single-arg call (the server defaults `p_encryption_mode` to
 *  'none' and generates the id). For e2ee, the client picks the id and mints
 *  the canary so the canary's AAD lines up with the server's stored row. */
export interface CreateWorkspaceOptions {
  readonly encryptionMode?: 'none' | 'e2ee'
  readonly workspaceId?: string
  readonly wkCanary?: string
}

export const createWorkspace = async (
  name: string,
  options: CreateWorkspaceOptions = {},
): Promise<CreatedWorkspace> => {
  const client = assertSupabase()
  const params: Record<string, unknown> = {p_name: name}
  if (options.encryptionMode) params.p_encryption_mode = options.encryptionMode
  if (options.workspaceId) params.p_workspace_id = options.workspaceId
  if (options.wkCanary) params.p_wk_canary = options.wkCanary
  const {data, error} = await client.rpc('create_workspace', params)
  if (error) throw new PostgrestError(error)
  if (!data) throw new Error('create_workspace returned no payload')
  return parseCreatedWorkspace(data as WorkspaceCreationPayload)
}

export const deleteWorkspace = async (workspaceId: string): Promise<void> => {
  const client = assertSupabase()
  const {error} = await client.rpc('delete_workspace', {p_workspace_id: workspaceId})
  if (error) throw new PostgrestError(error)
}

// Rename uses a direct UPDATE — workspaces_update RLS allows writers
// (owner + editor) to modify the row. No RPC needed.
export const renameWorkspace = async (workspaceId: string, name: string): Promise<void> => {
  const client = assertSupabase()
  const trimmed = name.trim()
  if (!trimmed) throw new Error('Workspace name cannot be empty')
  const {error} = await client
    .from('workspaces')
    .update({name: trimmed, update_time: Date.now()})
    .eq('id', workspaceId)
  if (error) throw new PostgrestError(error)
}

// The marker a `flipWorkspaceToChildBackedProperties` rejection carries when
// the server's answer could not be got at all, so the PATCH may have landed.
const UNKNOWN_FLIP = 'unknown' as const

/** Did this rejection PROVE the flip did not land?
 *
 *  True only when the confirming re-read came back and still said `cell`. False
 *  for a rejection that could not establish the outcome — which the caller must
 *  treat as "it may have landed", because the undo history it would otherwise
 *  keep is replayable over a flip that did. */
export const flipRejectionProvesNoWrite = (err: unknown): boolean =>
  (err as {flipLanded?: unknown} | null)?.flipLanded === false

/**
 * Advance a workspace to child-backed properties, then stamp the local replica
 * so the caller can act on it without waiting for sync to bring it back.
 *
 * A direct UPDATE, like `renameWorkspace`: RLS admits writers and the
 * properties_migration trigger is what narrows this to the OWNER, to the
 * 'cell' -> 'children' step.
 *
 * `.select().single()` is not decoration. An UPDATE that RLS filters to zero
 * rows SUCCEEDS, so without reading the row back a refusal we are not a writer
 * for would be indistinguishable from a completed flip.
 *
 * The local stamp is the optimistic prime `primeLocalWorkspace` does after
 * `create_workspace` (see its section banner for why that is local-only).
 *
 * `localApplied` is not decoration either. The local `workspaces` row can be
 * legitimately ABSENT — `resolveWorkspace` admits a URL-hash workspace on the
 * server's say-so before PowerSync has replicated it — and a 0-row UPDATE is not
 * an error. Silently, the flip would then be invisible to
 * `tx.isPropertyChildBackedWorkspace`, and the pass — which re-asserts it in
 * every writing transaction — would refuse a workspace that is in fact flipped.
 * Reported rather than thrown: past the PostgREST call the flip HAS committed,
 * and a throw here would be caught as "the flip failed" and reported as
 * "nothing was migrated".
 *
 * @returns whether the local replica now reflects the flip.
 */
export const flipWorkspaceToChildBackedProperties = async (
  repo: Repo,
  workspaceId: string,
): Promise<{localApplied: boolean}> => {
  const client = assertSupabase()
  const {data, error} = await client
    .from('workspaces')
    .update({properties_migration: 'children', update_time: Date.now()})
    .eq('id', workspaceId)
    .select('properties_migration, update_time')
    .single()
  let row = data
  if (error) {
    // A lost RESPONSE is not a lost WRITE. Throwing here tells the caller the
    // flip did not happen, which it turns into "nothing was migrated" — and
    // skips the committed-flip recovery, undo clear included — while the server
    // may in fact have applied it. Ask before asserting; if the read fails too
    // the original error stands, which is the honest ending.
    const {data: reread} = await client
      .from('workspaces')
      .select('properties_migration, update_time')
      .eq('id', workspaceId)
      .maybeSingle()
    // The two rejections are NOT the same news, and the caller acts on the
    // difference: one has to assume the flip may have landed and drop the undo
    // history for it, the other knows it did not and must not charge the user
    // that. Marked rather than described, because both carry the same
    // underlying PostgREST error and nothing in its text distinguishes them.
    if (reread === null) throw Object.assign(new PostgrestError(error), {flipLanded: UNKNOWN_FLIP})
    if (reread.properties_migration !== 'children') {
      throw Object.assign(new PostgrestError(error), {flipLanded: false})
    }
    row = reread
  }
  if (row === null) throw new Error('flip: no workspace row came back')
  // Everything past the PATCH is inside the catch, the READBACK included: the
  // flip has committed by now, so no local failure may surface as a rejection —
  // the caller reads that as "the flip failed" and reports a graph it has not
  // touched, skipping the recovery this return value exists to trigger.
  try {
    await repo.db.execute(
      `UPDATE workspaces SET properties_migration = ?, update_time = ? WHERE id = ?`,
      [row.properties_migration, toNumber(row.update_time), workspaceId],
    )
    // Read back rather than trusting `rowsAffected`, which PowerSync documents
    // as possibly 0 for a successful UPDATE under its view system.
    return {localApplied: await readIsChildBackedWorkspace(repo.db, workspaceId)}
  } catch (cause) {
    console.error('[workspaces] flip landed on the server but the local stamp failed:', cause)
    return {localApplied: false}
  }
}

export const updateWorkspaceMemberRole = async (
  workspaceId: string,
  userId: string,
  role: WorkspaceRole,
): Promise<WorkspaceMembership> => {
  const client = assertSupabase()
  const {data, error} = await client.rpc('update_workspace_member_role', {
    p_workspace_id: workspaceId,
    p_user_id: userId,
    p_role: role,
  })
  if (error) throw new PostgrestError(error)
  if (!data) throw new Error('update_workspace_member_role returned no row')
  return parseRpcWorkspaceMember(data as RpcWorkspaceMemberRow)
}

export const removeWorkspaceMember = async (
  workspaceId: string,
  userId: string,
): Promise<void> => {
  const client = assertSupabase()
  const {error} = await client.rpc('remove_workspace_member', {
    p_workspace_id: workspaceId,
    p_user_id: userId,
  })
  if (error) throw new PostgrestError(error)
}

export const inviteMemberByEmail = async (
  workspaceId: string,
  email: string,
  role: Exclude<WorkspaceRole, 'owner'>,
): Promise<WorkspaceInvitation> => {
  const client = assertSupabase()
  const {data, error} = await client.rpc('invite_member_by_email', {
    p_workspace_id: workspaceId,
    p_email: email,
    p_role: role,
  })
  if (error) throw new PostgrestError(error)
  if (!data) throw new Error('invite_member_by_email returned no row')
  return parseRpcWorkspaceInvitation(data as RpcWorkspaceInvitationRow)
}

export const acceptInvitation = async (invitationId: string): Promise<WorkspaceMembership> => {
  const client = assertSupabase()
  const {data, error} = await client.rpc('accept_invitation', {p_invitation_id: invitationId})
  if (error) throw new PostgrestError(error)
  if (!data) throw new Error('accept_invitation returned no row')
  return parseRpcWorkspaceMember(data as RpcWorkspaceMemberRow)
}

export const declineInvitation = async (invitationId: string): Promise<void> => {
  const client = assertSupabase()
  const {error} = await client.rpc('decline_invitation', {p_invitation_id: invitationId})
  if (error) throw new PostgrestError(error)
}

// ---------------------------------------------------------------------------
// Pending-invitation + member-with-email reads (server-joined, server-filtered).
// ---------------------------------------------------------------------------

export const listMyPendingInvitations = async (): Promise<WorkspaceInvitation[]> => {
  const client = assertSupabase()
  // The RPC filters server-side by auth.email() AND joins workspace.name, so
  // (a) inviters don't see their outgoing invites in their personal inbox
  // (the RLS owner-read policy would otherwise leak them), and (b) the
  // notification UI can render a friendly workspace name.
  const {data, error} = await client.rpc('list_my_pending_invitations')
  if (error) throw new PostgrestError(error)
  return (data as RpcWorkspaceInvitationRow[]).map(parseRpcWorkspaceInvitation)
}

export const listWorkspaceMembersWithEmails = async (
  workspaceId: string,
): Promise<WorkspaceMemberWithEmail[]> => {
  const client = assertSupabase()
  const {data, error} = await client.rpc('list_workspace_members_with_emails', {
    p_workspace_id: workspaceId,
  })
  if (error) throw new PostgrestError(error)
  return (data as RpcWorkspaceMemberWithEmailRow[]).map(parseRpcWorkspaceMemberWithEmail)
}

// ---------------------------------------------------------------------------
// Local PowerSync SQLite reads
// ---------------------------------------------------------------------------

const SELECT_LOCAL_WORKSPACES_SQL = `
  SELECT id, name, owner_user_id, create_time, update_time, encryption_mode,
         wk_canary, properties_migration
  FROM workspaces
  ORDER BY create_time ASC, id ASC
`

export const SELECT_LOCAL_WORKSPACE_BY_ID_SQL = `
  SELECT id, name, owner_user_id, create_time, update_time, encryption_mode,
         wk_canary, properties_migration
  FROM workspaces
  WHERE id = ?
  LIMIT 1
`

const SELECT_LOCAL_WORKSPACE_MEMBERS_SQL = `
  SELECT id, workspace_id, user_id, role, create_time
  FROM workspace_members
  WHERE workspace_id = ?
  ORDER BY create_time ASC, id ASC
`

const SELECT_LOCAL_MEMBERSHIPS_FOR_USER_SQL = `
  SELECT id, workspace_id, user_id, role, create_time
  FROM workspace_members
  WHERE user_id = ?
`

export const listLocalWorkspaces = async (repo: Pick<Repo, 'db'>): Promise<Workspace[]> => {
  const rows = await repo.db.getAll<WorkspaceRow>(SELECT_LOCAL_WORKSPACES_SQL)
  return rows.map(parseWorkspaceRow)
}

export const getLocalWorkspace = async (repo: Repo, id: string): Promise<Workspace | null> => {
  const row = await repo.db.getOptional<WorkspaceRow>(SELECT_LOCAL_WORKSPACE_BY_ID_SQL, [id])
  return row ? parseWorkspaceRow(row) : null
}

export const listLocalWorkspaceMembers = async (
  repo: Repo,
  workspaceId: string,
): Promise<WorkspaceMembership[]> => {
  const rows = await repo.db.getAll<WorkspaceMemberRow>(
    SELECT_LOCAL_WORKSPACE_MEMBERS_SQL,
    [workspaceId],
  )
  return rows.map(parseWorkspaceMemberRow)
}

export const listLocalMembershipsForUser = async (
  repo: Repo,
  userId: string,
): Promise<WorkspaceMembership[]> => {
  const rows = await repo.db.getAll<WorkspaceMemberRow>(
    SELECT_LOCAL_MEMBERSHIPS_FOR_USER_SQL,
    [userId],
  )
  return rows.map(parseWorkspaceMemberRow)
}

// Returns null when the membership hasn't synced locally yet (rare — happens
// only when the workspace itself just became accessible via URL hop and
// PowerSync hasn't replicated the membership row yet). Caller decides the
// default behavior in that case.
export const getLocalMemberRole = async (
  repo: Repo,
  workspaceId: string,
  userId: string,
): Promise<WorkspaceRole | null> => {
  const row = await repo.db.getOptional<{role: string}>(
    `SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ? LIMIT 1`,
    [workspaceId, userId],
  )
  return row ? (row.role as WorkspaceRole) : null
}

export interface AwaitLocalMemberRoleOptions {
  readonly signal?: AbortSignal
  /** Declares the caller parked for the duration of the SUBSCRIPTION wait — the
   *  unbounded half, entered only once the row is known to be absent. A caller
   *  running inside a `PendingIdleJobs` job passes its `ParkHandle` so a drain
   *  does not mistake this wait for work it can wait out (issue #1015). */
  readonly onPark?: ParkHandle
}

const memberRoleAbortError = (): DOMException =>
  new DOMException('Waiting for local workspace membership was aborted', 'AbortError')

/** Wait until the target membership row is present in the local replica.
 * Subscribing before the second query closes the query-before-listener race;
 * table notifications are only a wake-up signal, so every one rechecks the
 * exact workspace/user key. */
export const awaitLocalMemberRole = async (
  repo: Repo,
  workspaceId: string,
  userId: string,
  options: AwaitLocalMemberRoleOptions = {},
): Promise<WorkspaceRole> => {
  const {signal} = options
  if (signal?.aborted) throw memberRoleAbortError()

  const immediate = await getLocalMemberRole(repo, workspaceId, userId)
  if (signal?.aborted) throw memberRoleAbortError()
  if (immediate !== null) return immediate

  return new Promise<WorkspaceRole>((resolve, reject) => {
    let settled = false
    let unsubscribe: (() => void) | null = null
    // Rechecks in flight. The park says "waiting on the outside world", so it is
    // held exactly when no bounded local read is running: `check` lifts it on the
    // way in and the LAST one out re-enters it. Counting rather than re-entering
    // per check, because overlapping notifications would otherwise re-park while
    // a read was still running — which is the same lie the park exists to avoid.
    let runningChecks = 0
    // Opened before the subscription and closed on every settle path, since
    // `dispose` is what both `succeed` and `fail` run — and run SYNCHRONOUSLY,
    // before resolve/reject, so a drain racing an abort sees the job progressing
    // again rather than still parked. A mutable slot, because the region is
    // re-entered rather than opened once.
    let releasePark = options.onPark?.()
    const unpark = (): void => {
      releasePark?.()
      releasePark = undefined
    }
    const repark = (): void => {
      if (!settled && !releasePark) releasePark = options.onPark?.()
    }

    const dispose = (): unknown | null => {
      unpark()
      signal?.removeEventListener('abort', onAbort)
      if (unsubscribe) {
        const current = unsubscribe
        unsubscribe = null
        try {
          current()
        } catch (error) {
          return error
        }
      }
      return null
    }
    const succeed = (role: WorkspaceRole) => {
      if (settled) return
      settled = true
      const cleanupError = dispose()
      if (cleanupError) reject(cleanupError)
      else resolve(role)
    }
    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      dispose()
      reject(error)
    }
    const check = async () => {
      if (settled) return
      runningChecks += 1
      unpark()
      try {
        const role = await getLocalMemberRole(repo, workspaceId, userId)
        if (signal?.aborted) {
          fail(memberRoleAbortError())
        } else if (role !== null) {
          succeed(role)
        }
      } catch (error) {
        fail(error)
      } finally {
        runningChecks -= 1
        // A settled wait has already disposed, and `repark` declines then.
        if (runningChecks === 0) repark()
      }
    }
    function onAbort() {
      fail(memberRoleAbortError())
    }

    try {
      unsubscribe = repo.db.onChange(
        {onChange: check},
        {tables: ['workspace_members']},
      )
      signal?.addEventListener('abort', onAbort, {once: true})
      if (signal?.aborted) {
        onAbort()
        return
      }
      // Post-subscription recheck: a row may have arrived after the initial
      // query but before the listener was installed.
      void check()
    } catch (error) {
      fail(error)
    }
  })
}

// ---------------------------------------------------------------------------
// Optimistic local seeding (after RPC returns, before sync replicates).
//
// The workspaces / workspace_members raw tables have no powersync_crud trigger,
// so direct INSERT OR REPLACE is local-only. PowerSync will overwrite with
// the canonical row when sync replicates.
// ---------------------------------------------------------------------------

// Module-private — call sites should use primeLocalWorkspaceAndMember so
// we always prime both rows together (and don't accidentally drift back
// toward inlined two-step primes with synthesized member ids).
const primeLocalWorkspace = async (repo: Repo, workspace: Workspace): Promise<void> => {
  // Include the E2EE columns: this is INSERT OR REPLACE, so omitting them
  // would reset encryption_mode/wk_canary to their column defaults
  // (none/null) — nulling a synced canary in the RPC-before-sync window and
  // making an E2EE workspace look plaintext on a fresh create until sync
  // catches up (§7). Same reasoning for properties_migration: dropping it
  // would locally reset a flipped workspace to 'cell', silently routing
  // property writes down the cell-only path until PowerSync replays the row.
  await repo.db.execute(
    `INSERT OR REPLACE INTO workspaces
       (id, name, owner_user_id, create_time, update_time, encryption_mode, wk_canary,
        properties_migration)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      workspace.id,
      workspace.name,
      workspace.ownerUserId,
      workspace.createTime,
      workspace.updateTime,
      workspace.encryptionMode,
      workspace.wkCanary,
      workspace.propertiesMigration,
    ],
  )
}

/**
 * Mark this device's `workspaces` row e2ee with the server's canary, as the
 * flip just made the server row. The resolver reads the synced row, and until a
 * checkpoint delivers the flip it would still say plaintext and let this
 * device upload its own writes in plaintext — which the server now refuses, and
 * the device then quarantines. Marked, those writes are held instead.
 *
 * Local only: the `workspaces` table has no upload trigger, and the synced row
 * that later replaces it carries the same values. A checkpoint from before the
 * flip, still being applied, can put plaintext back; that is accepted, since
 * every run past the flip marks the row again and writes refused meanwhile are
 * quarantined, not lost.
 */
export const markLocalWorkspaceConverted = async (
  db: {execute(sql: string, params?: unknown[]): Promise<unknown>},
  workspaceId: string,
  wkCanary: string,
): Promise<void> => {
  await db.execute(
    `UPDATE workspaces SET encryption_mode = 'e2ee', wk_canary = ? WHERE id = ?`,
    [wkCanary, workspaceId],
  )
}

const primeLocalMembership = async (
  repo: Repo,
  membership: WorkspaceMembership,
): Promise<void> => {
  await repo.db.execute(
    `INSERT OR REPLACE INTO workspace_members (id, workspace_id, user_id, role, create_time)
     VALUES (?, ?, ?, ?, ?)`,
    [
      membership.id,
      membership.workspaceId,
      membership.userId,
      membership.role,
      membership.createTime,
    ],
  )
}

// Optimistic-prime convenience for "I just got a workspace + canonical
// member back from create_workspace / ensure_personal_workspace": writes
// both rows to local SQLite so the switcher renders immediately, before
// PowerSync replicates them.
//
// Both call sites (App.tsx ensure-personal-workspace bootstrap and
// CreateWorkspaceDialog create flow) used to inline this two-step prime
// independently. Keeping it in one helper means future tweaks (e.g.
// wrapping in a transaction, adding logging, retry logic) only land once.
//
// The member must be the canonical row returned by the RPC (with the
// server-generated id), NOT a synthesized one — local raw `workspace_members`
// has no (workspace_id, user_id) UNIQUE constraint, so a fake id would
// coexist with the canonical row once sync delivers it.
export const primeLocalWorkspaceAndMember = async (
  repo: Repo,
  workspace: Workspace,
  member: WorkspaceMembership,
): Promise<void> => {
  await primeLocalWorkspace(repo, workspace)
  await primeLocalMembership(repo, member)
}

// ---------------------------------------------------------------------------
// Local-only personal workspace bootstrap (used when remote sync is
// disabled — `.env.local` without VITE_SUPABASE_*). Mirrors
// `ensurePersonalWorkspace` but without an RPC: we synthesize a
// workspace + owner membership directly into local SQLite. IDs are
// derived from the user id with uuidv5 so reloads (or repeat boots in
// the same browser profile) converge on the same workspace.
// ---------------------------------------------------------------------------

const LOCAL_PERSONAL_WORKSPACE_NS = 'b13a1f4e-8a9d-4d8e-9e3a-7c2c4f5a1c80'

export const ensureLocalPersonalWorkspace = async (
  repo: Repo,
): Promise<EnsuredPersonalWorkspace> => {
  const userId = repo.user.id
  const workspaceId = uuidv5(`local-personal:${userId}`, LOCAL_PERSONAL_WORKSPACE_NS)
  const memberId = uuidv5(`local-member:${userId}`, LOCAL_PERSONAL_WORKSPACE_NS)

  const existing = await getLocalWorkspace(repo, workspaceId)
  if (existing) {
    const memberships = await listLocalWorkspaceMembers(repo, workspaceId)
    const ownerMember = memberships.find((m) => m.userId === userId)
    if (!ownerMember) {
      throw new Error(
        `Local personal workspace ${workspaceId} is missing a membership for user ${userId}`,
      )
    }
    return {workspace: existing, member: ownerMember, inserted: false}
  }

  const now = Date.now()
  const workspace: Workspace = {
    id: workspaceId,
    name: `${repo.user.name}'s Workspace`,
    ownerUserId: userId,
    createTime: now,
    updateTime: now,
    // Local-only personal workspace is always plaintext.
    encryptionMode: 'none',
    wkCanary: null,
    propertiesMigration: 'children',
  }
  const member: WorkspaceMembership = {
    id: memberId,
    workspaceId,
    userId,
    role: 'owner',
    createTime: now,
  }
  await primeLocalWorkspaceAndMember(repo, workspace, member)
  return {workspace, member, inserted: true}
}

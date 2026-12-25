-- What a member, an invitee and a removed member can reach through the
-- membership RPCs, `blocks_history` and `blocks`. Run with:
--
--   pnpm check:db
--
-- Wrapped in BEGIN/ROLLBACK, so manual psql runs leave no residue.

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SET LOCAL search_path TO public, extensions;
\ir act_as.psql

SELECT plan(25);

CREATE TEMP TABLE ctx AS
SELECT
  'test-ws-' || gen_random_uuid()::text AS shared_ws,
  'test-ws-' || gen_random_uuid()::text AS own_ws,
  gen_random_uuid()::text AS owner_id,
  gen_random_uuid()::text AS member_id,
  gen_random_uuid()::text AS newcomer_id,
  gen_random_uuid()::text AS anonymous_id,
  (extract(epoch from now()) * 1000)::bigint AS now_ms;
GRANT SELECT ON ctx TO authenticated;

INSERT INTO auth.users (id, email) SELECT owner_id::uuid, 'owner@access.test' FROM ctx
UNION ALL SELECT member_id::uuid, 'Member@access.test' FROM ctx
UNION ALL SELECT newcomer_id::uuid, 'newcomer@access.test' FROM ctx
UNION ALL SELECT anonymous_id::uuid, NULL FROM ctx;

-- The shared workspace is older than the member's own.
INSERT INTO public.workspaces (id, name, owner_user_id, create_time, update_time)
SELECT shared_ws, 'shared', owner_id, 0, now_ms FROM ctx
UNION ALL SELECT own_ws, 'own', member_id, now_ms, now_ms FROM ctx;
INSERT INTO public.workspace_members (id, workspace_id, user_id, role, create_time)
SELECT gen_random_uuid()::text, shared_ws, owner_id, 'owner', now_ms FROM ctx
UNION ALL SELECT gen_random_uuid()::text, shared_ws, member_id, 'editor', now_ms FROM ctx
UNION ALL SELECT gen_random_uuid()::text, own_ws, member_id, 'owner', now_ms FROM ctx;

INSERT INTO public.blocks (id, workspace_id, order_key, content, created_at, updated_at, created_by, updated_by)
SELECT 'access-' || shared_ws, shared_ws, 'a0', 'before', now_ms, now_ms, owner_id, owner_id FROM ctx;
UPDATE public.blocks SET content = 'after' WHERE id = (SELECT 'access-' || shared_ws FROM ctx);

CREATE FUNCTION pg_temp.invite(p_by text, p_ws text, p_email text, p_role text) RETURNS text LANGUAGE sql AS $$
  SELECT pg_temp.value_as(p_by, format('SELECT (public.invite_member_by_email(%L, %L, %L)).id', p_ws, p_email, p_role))
$$;
CREATE FUNCTION pg_temp.open_invitations(p_ws text) RETURNS int LANGUAGE sql AS $$
  SELECT count(*)::int FROM public.workspace_invitations WHERE workspace_id = p_ws
$$;

-- ── Default workspace ────────────────────────────────────────────────────────
SELECT is(
  pg_temp.value_as(member_id, 'SELECT public.ensure_personal_workspace() -> ''workspace'' ->> ''id'''),
  own_ws, 'the default workspace is the caller''s own, not an older shared one') FROM ctx;

INSERT INTO public.workspace_members (id, workspace_id, user_id, role, create_time)
SELECT gen_random_uuid()::text, shared_ws, newcomer_id, 'editor', now_ms FROM ctx;
SELECT is(
  pg_temp.value_as(newcomer_id, 'SELECT r ->> ''inserted'' || '' '' || (r -> ''workspace'' ->> ''owner_user_id'') FROM public.ensure_personal_workspace() r'),
  'true ' || newcomer_id, 'a member who owns no workspace gets one of their own') FROM ctx;
DELETE FROM public.workspace_members m USING ctx WHERE m.workspace_id = shared_ws AND m.user_id = newcomer_id;

SELECT matches(
  pg_temp.value_as(member_id, format('UPDATE public.workspaces SET create_time = 1 WHERE id = %L RETURNING ''ok''', shared_ws)),
  '^23514', 'a writer cannot backdate a workspace') FROM ctx;
SELECT is(
  pg_temp.value_as(member_id, format('UPDATE public.workspaces SET name = ''renamed'' WHERE id = %L RETURNING name', shared_ws)),
  'renamed', 'but can still rename it') FROM ctx;
UPDATE public.workspaces w SET name = 'shared' FROM ctx WHERE w.id = shared_ws;

-- ── History ──────────────────────────────────────────────────────────────────
SELECT is(pg_temp.value_as(member_id, format('SELECT count(*) FROM public.blocks_history WHERE workspace_id = %L', shared_ws)),
  '0', 'a member reads none of the server history') FROM ctx;
SELECT is(pg_temp.value_as(owner_id, format('SELECT count(*) FROM public.blocks_history WHERE workspace_id = %L', shared_ws)),
  '2', 'the owner reads all of it') FROM ctx;

-- ── Invitations ──────────────────────────────────────────────────────────────
SELECT is(pg_temp.invite(owner_id, shared_ws, ' MEMBER@access.test', 'viewer'),
  'P0001: That person is already a member; change their role in the member list',
  'an existing member cannot be invited') FROM ctx;
SELECT is(pg_temp.open_invitations(shared_ws), 0, 'and no invitation was stored') FROM ctx;

INSERT INTO public.workspaces (id, name, owner_user_id, create_time, update_time)
SELECT 'anon-' || shared_ws, 'anon', anonymous_id, now_ms, now_ms FROM ctx;
SELECT is(pg_temp.invite(anonymous_id, 'anon-' || shared_ws, 'newcomer@access.test', 'viewer'),
  'P0001: Sign in with an email address to invite members',
  'an owner without an email address cannot invite') FROM ctx;

SELECT is(length(pg_temp.invite(owner_id, shared_ws, 'newcomer@access.test', 'editor')), 36,
  'the owner invites a newcomer') FROM ctx;
SELECT is(
  pg_temp.value_as(newcomer_id, 'SELECT string_agg(workspace_name || '' from '' || invited_by_email, '','') FROM public.list_my_pending_invitations()'),
  'shared from owner@access.test', 'the invitee sees who invited them') FROM ctx;
SELECT is(
  pg_temp.value_as(member_id, 'SELECT count(*) FROM public.list_my_pending_invitations()'),
  '0', 'nobody else sees it') FROM ctx;

-- The member has an open invitation to a second workspace, which no decision
-- about the shared one withdraws.
INSERT INTO public.workspace_invitations (id, workspace_id, email, role, invited_by_user_id, create_time)
SELECT 'other-' || shared_ws, 'anon-' || shared_ws, 'member@access.test', 'editor', anonymous_id, now_ms FROM ctx;

-- ── Only the owner decides who belongs ───────────────────────────────────────
SELECT is(pg_temp.invite(member_id, shared_ws, 'stranger@access.test', 'editor'),
  'P0001: Only the workspace owner can invite members', 'an editor cannot invite') FROM ctx;
SELECT is(
  pg_temp.value_as(member_id, format('SELECT (public.update_workspace_member_role(%L, %L, ''viewer'')).role', shared_ws, owner_id)),
  'P0001: Only the workspace owner can change roles', 'an editor cannot change a role') FROM ctx;
SELECT is(
  pg_temp.value_as(newcomer_id, format('SELECT ''gone'' FROM public.remove_workspace_member(%L, %L)', shared_ws, member_id)),
  'P0001: Only the workspace owner or the target user can remove a member', 'nobody else can remove a member') FROM ctx;

-- An open invitation to someone who is already a member, which inviting refuses.
CREATE FUNCTION pg_temp.leave_open_invitation() RETURNS void LANGUAGE sql AS $$
  INSERT INTO public.workspace_invitations (id, workspace_id, email, role, invited_by_user_id, create_time)
  SELECT 'open-' || shared_ws, shared_ws, 'member@access.test', 'editor', owner_id, now_ms FROM ctx
$$;

SELECT pg_temp.leave_open_invitation();
SELECT is(
  pg_temp.value_as(owner_id, format('SELECT (public.update_workspace_member_role(%L, %L, ''viewer'')).role', shared_ws, member_id)),
  'viewer', 'the owner demotes a member') FROM ctx;
SELECT matches(
  pg_temp.value_as(member_id, format('SELECT (public.accept_invitation(%L)).role', 'open-' || shared_ws)),
  '^P0001', 'who cannot take the old role back with an open invitation') FROM ctx;

SELECT pg_temp.leave_open_invitation();
SELECT is(
  pg_temp.value_as(owner_id, format('SELECT ''gone'' FROM public.remove_workspace_member(%L, %L)', shared_ws, member_id)),
  'gone', 'the owner removes a member') FROM ctx;
SELECT matches(
  pg_temp.value_as(member_id, format('SELECT (public.accept_invitation(%L)).role', 'open-' || shared_ws)),
  '^P0001', 'who cannot rejoin with an open invitation') FROM ctx;
SELECT is(pg_temp.open_invitations(shared_ws), 1, 'the newcomer''s invitation is untouched') FROM ctx;
SELECT is(pg_temp.open_invitations('anon-' || shared_ws), 1, 'and so is the member''s to another workspace') FROM ctx;

-- ── Block stamps ─────────────────────────────────────────────────────────────
CREATE FUNCTION pg_temp.write_stamp(p_column text, p_value bigint) RETURNS text LANGUAGE sql AS $$
  SELECT left(pg_temp.value_as(owner_id, format(
    'UPDATE public.blocks SET %I = %s WHERE id = %L RETURNING ''ok''', p_column, p_value, 'access-' || shared_ws)), 5)
  FROM ctx
$$;
SELECT is(pg_temp.write_stamp('created_at', -9007199254740992), '23514', 'created_at below the safe range is refused');
SELECT is(pg_temp.write_stamp('user_updated_at', -9007199254740992), '23514', 'user_updated_at below the safe range is refused');
SELECT is(pg_temp.write_stamp('created_at', -1), 'ok', 'a date before 1970 is kept');
SELECT is(
  left(pg_temp.value_as(owner_id, format(
    'INSERT INTO public.blocks (id, workspace_id, order_key, created_at, updated_at, user_updated_at, created_by, updated_by)
     VALUES (%L, %L, ''a1'', 0, -9223372036854775808, 0, ''x'', ''x'') RETURNING ''ok''', 'low-' || shared_ws, shared_ws)), 5),
  '23514', 'a new row with updated_at below the safe range is refused') FROM ctx;

SELECT * FROM finish();
ROLLBACK;

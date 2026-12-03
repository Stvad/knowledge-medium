-- Membership changes only through the membership RPCs: a direct write to
-- `workspace_members`, even by the workspace owner, is refused.
-- Run with:
--
--   pnpm check:db
--
-- Wrapped in BEGIN/ROLLBACK, so manual psql runs leave no residue.

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SET LOCAL search_path TO public, extensions;

SELECT plan(9);

CREATE TEMP TABLE members_rpc_only_ctx AS
SELECT
  'test-ws-' || extensions.gen_random_uuid()::text AS workspace_id,
  extensions.gen_random_uuid()::text             AS owner_id,
  extensions.gen_random_uuid()::text             AS editor_id,
  extensions.gen_random_uuid()::text             AS stranger_id,
  (extract(epoch from now()) * 1000)::bigint AS now_ms;

INSERT INTO public.workspaces (id, name, owner_user_id, create_time, update_time)
SELECT workspace_id, 'test', owner_id, now_ms, now_ms
FROM members_rpc_only_ctx;

INSERT INTO public.workspace_members (id, workspace_id, user_id, role, create_time)
SELECT extensions.gen_random_uuid()::text, workspace_id, owner_id, 'owner', now_ms
FROM members_rpc_only_ctx
UNION ALL
SELECT extensions.gen_random_uuid()::text, workspace_id, editor_id, 'editor', now_ms
FROM members_rpc_only_ctx;

-- Runs `p_sql` as `p_role` with a JWT whose `sub` is `p_sub`, and returns
-- 'ok' or the SQLSTATE it raised (same helper as blocks_refuse_anon).
CREATE FUNCTION pg_temp.outcome_as(p_role text, p_sub text, p_sql text)
RETURNS text
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', coalesce(p_sub, ''), true);
  PERFORM set_config(
    'request.jwt.claims',
    json_build_object('sub', p_sub, 'role', p_role)::text,
    true
  );
  EXECUTE format('SET LOCAL ROLE %I', p_role);
  EXECUTE p_sql;
  RESET ROLE;
  RETURN 'ok';
EXCEPTION WHEN OTHERS THEN
  RETURN SQLSTATE;
END;
$$;

SELECT is(
  pg_temp.outcome_as('authenticated', (SELECT owner_id FROM members_rpc_only_ctx),
    format(
      'INSERT INTO public.workspace_members (id, workspace_id, user_id, role, create_time) VALUES (%L, %L, %L, %L, %s)',
      extensions.gen_random_uuid()::text,
      (SELECT workspace_id FROM members_rpc_only_ctx),
      (SELECT stranger_id FROM members_rpc_only_ctx),
      'editor',
      (SELECT now_ms FROM members_rpc_only_ctx))),
  '42501',
  'the owner cannot add a user to their workspace by a direct insert'
);

-- With no UPDATE or DELETE policy, RLS filters every row: the statement succeeds
-- and touches nothing.
SELECT is(
  pg_temp.outcome_as('authenticated', (SELECT owner_id FROM members_rpc_only_ctx),
    format('UPDATE public.workspace_members SET role = %L WHERE workspace_id = %L AND user_id = %L',
      'viewer',
      (SELECT workspace_id FROM members_rpc_only_ctx),
      (SELECT editor_id FROM members_rpc_only_ctx))),
  'ok',
  'a direct update of a member row runs without error'
);
SELECT is(
  (SELECT role FROM public.workspace_members m, members_rpc_only_ctx c
   WHERE m.workspace_id = c.workspace_id AND m.user_id = c.editor_id),
  'editor',
  'a direct update of a member row changes nothing'
);

SELECT is(
  pg_temp.outcome_as('authenticated', (SELECT owner_id FROM members_rpc_only_ctx),
    format('DELETE FROM public.workspace_members WHERE workspace_id = %L AND user_id = %L',
      (SELECT workspace_id FROM members_rpc_only_ctx),
      (SELECT editor_id FROM members_rpc_only_ctx))),
  'ok',
  'a direct delete of a member row runs without error'
);
SELECT is(
  (SELECT count(*)::int FROM public.workspace_members m, members_rpc_only_ctx c
   WHERE m.workspace_id = c.workspace_id AND m.user_id = c.editor_id),
  1,
  'a direct delete of a member row removes nothing'
);

-- The RPCs still manage membership.
SELECT is(
  pg_temp.outcome_as('authenticated', (SELECT owner_id FROM members_rpc_only_ctx),
    format('SELECT public.update_workspace_member_role(%L, %L, %L)',
      (SELECT workspace_id FROM members_rpc_only_ctx),
      (SELECT editor_id FROM members_rpc_only_ctx),
      'viewer')),
  'ok',
  'update_workspace_member_role runs'
);

SELECT is(
  (SELECT role FROM public.workspace_members m, members_rpc_only_ctx c
   WHERE m.workspace_id = c.workspace_id AND m.user_id = c.editor_id),
  'viewer',
  'update_workspace_member_role still changes a role'
);

SELECT is(
  pg_temp.outcome_as('authenticated', (SELECT owner_id FROM members_rpc_only_ctx),
    format('SELECT public.remove_workspace_member(%L, %L)',
      (SELECT workspace_id FROM members_rpc_only_ctx),
      (SELECT editor_id FROM members_rpc_only_ctx))),
  'ok',
  'remove_workspace_member runs'
);

SELECT is(
  (SELECT count(*)::int FROM public.workspace_members m, members_rpc_only_ctx c
   WHERE m.workspace_id = c.workspace_id AND m.user_id = c.editor_id),
  0,
  'remove_workspace_member still removes a member'
);

SELECT * FROM finish();
ROLLBACK;

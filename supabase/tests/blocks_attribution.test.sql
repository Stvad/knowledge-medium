-- Attribution tests for `blocks.created_by` / `updated_by` and
-- `blocks_history.actor` (`blocks_stamp_attribution_trg`,
-- `blocks_record_history`). Run with:
--
--   pnpm check:db
--
-- pgTAP, self-wrapped in BEGIN/ROLLBACK so manual psql runs leave no residue.
--
-- A signed-in writer can only attribute a write to themselves: a forged
-- author lands as the caller's own id, and history records the caller. The
-- writes that legitimately carry some other value keep it on the row:
-- bookkeeping creates (''), the insert-or-touch of an id collision, patches
-- that send neither `updated_by` nor `user_updated_at` (E2EE conversion,
-- bookkeeping), and superuser / service-role writes.
--
-- Each assertion reads `<write outcome> | <created_by> / <updated_by> |
-- <latest history actor>`, so a refused write cannot pass on a seeded row.

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SET LOCAL search_path TO public, extensions;

SELECT plan(11);

CREATE TEMP TABLE attribution_test_ctx AS
SELECT
  'test-ws-' || extensions.gen_random_uuid()::text AS workspace_id,
  extensions.gen_random_uuid()::text             AS owner_id,
  extensions.gen_random_uuid()::text             AS editor_id,
  -- One minute in the past so `blocks_clamp_updated_at` never clamps.
  (extract(epoch from now()) * 1000)::bigint - 60000 AS then_ms,
  (extract(epoch from now()) * 1000)::bigint AS now_ms;

INSERT INTO public.workspaces (id, name, owner_user_id, create_time, update_time)
SELECT workspace_id, 'test', owner_id, now_ms, now_ms
FROM attribution_test_ctx;

INSERT INTO public.workspace_members (id, workspace_id, user_id, role, create_time)
SELECT extensions.gen_random_uuid()::text, workspace_id, owner_id, 'owner', now_ms
FROM attribution_test_ctx
UNION ALL
SELECT extensions.gen_random_uuid()::text, workspace_id, editor_id, 'editor', now_ms
FROM attribution_test_ctx;

-- Runs `p_sql` as the `authenticated` role with a JWT whose `sub` is
-- `p_sub`, and returns 'ok' or the SQLSTATE and message it raised. A raise
-- rolls back the block's subtransaction, which also reverts the role and
-- claims it set. Both claim settings are set because `auth.uid()` reads the
-- legacy per-claim one in the test image and the JSON one on the hosted
-- project.
CREATE FUNCTION pg_temp.outcome_as(p_sub text, p_sql text)
RETURNS text
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', p_sub, true);
  PERFORM set_config(
    'request.jwt.claims',
    json_build_object('sub', p_sub, 'role', 'authenticated')::text,
    true
  );
  SET LOCAL ROLE authenticated;
  EXECUTE p_sql;
  RESET ROLE;
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claims', '', true);
  RETURN 'ok';
EXCEPTION WHEN OTHERS THEN
  RETURN SQLSTATE || ': ' || SQLERRM;
END;
$$;

-- `apply_block_creates` for one row with the given authors.
CREATE FUNCTION pg_temp.create_sql(p_id text, p_created_by text, p_updated_by text)
RETURNS text
LANGUAGE sql
AS $$
  SELECT format('SELECT public.apply_block_creates(%L::jsonb)', jsonb_build_array(jsonb_build_object(
    'id', p_id, 'workspace_id', workspace_id, 'parent_id', NULL,
    'order_key', 'n0', 'content', 'NEW', 'properties_json', '{}',
    'references_json', '[]', 'created_at', then_ms, 'updated_at', then_ms,
    'user_updated_at', then_ms, 'created_by', p_created_by, 'updated_by', p_updated_by,
    'deleted', false
  )))
  FROM attribution_test_ctx;
$$;

-- `apply_block_patches` for one row: a content change, with `p_cols`
-- merged over it.
CREATE FUNCTION pg_temp.patch_sql(p_id text, p_cols jsonb)
RETURNS text
LANGUAGE sql
AS $$
  SELECT format('SELECT public.apply_block_patches(%L::jsonb)', jsonb_build_array(
    jsonb_build_object(
      'id', p_id, 'workspace_id', workspace_id,
      'content', 'patched', 'updated_at', then_ms + 1, 'base_updated_at', then_ms
    ) || p_cols
  ))
  FROM attribution_test_ctx;
$$;

-- A block the owner wrote, seeded directly (as the table owner).
CREATE FUNCTION pg_temp.seed_owner_block(p_id text)
RETURNS void
LANGUAGE sql
AS $$
  INSERT INTO public.blocks (
    id, workspace_id, parent_id, order_key, content,
    properties_json, references_json, created_at, updated_at,
    user_updated_at, created_by, updated_by, deleted
  )
  SELECT p_id, workspace_id, NULL, 'a0', 'A',
         '{}', '[]', then_ms, then_ms, then_ms, owner_id, owner_id, false
  FROM attribution_test_ctx;
$$;

-- `<created_by> / <updated_by> | <latest history actor>`.
CREATE FUNCTION pg_temp.attribution(p_id text)
RETURNS text
LANGUAGE sql
AS $$
  SELECT coalesce((SELECT created_by || ' / ' || updated_by FROM public.blocks WHERE id = p_id), '(no row)')
    || ' | ' ||
    coalesce((SELECT actor FROM public.blocks_history
               WHERE block_id = p_id ORDER BY event_id DESC LIMIT 1), '(no history)');
$$;

-- Runs `p_sql` as `p_sub`, then reads `p_id`'s attribution.
CREATE FUNCTION pg_temp.write_as(p_sub text, p_id text, p_sql text)
RETURNS text
LANGUAGE sql
AS $$
  SELECT pg_temp.outcome_as(p_sub, p_sql) || ' | ' || pg_temp.attribution(p_id);
$$;

SELECT pg_temp.seed_owner_block(id)
FROM unnest(ARRAY['attr-collision', 'attr-patch-own', 'attr-patch-forged',
                  'attr-patch-omitted', 'attr-patch-content-only', 'attr-delete']) AS id;

-------------------------------------------------------------------------
-- Creates.
-------------------------------------------------------------------------
SELECT is(
  pg_temp.write_as(editor_id, 'attr-own', pg_temp.create_sql('attr-own', editor_id, editor_id)),
  'ok | ' || editor_id || ' / ' || editor_id || ' | ' || editor_id,
  'a create attributed to the caller keeps that attribution'
) FROM attribution_test_ctx;

SELECT is(
  pg_temp.write_as(editor_id, 'attr-forged-create', pg_temp.create_sql('attr-forged-create', owner_id, owner_id)),
  'ok | ' || editor_id || ' / ' || editor_id || ' | ' || editor_id,
  'a create attributed to another member is written as the caller'
) FROM attribution_test_ctx;

SELECT is(
  pg_temp.write_as(editor_id, 'attr-bookkeeping', pg_temp.create_sql('attr-bookkeeping', '', '')),
  'ok |  /  | ' || editor_id,
  'a bookkeeping create keeps its empty authors and history records the caller'
) FROM attribution_test_ctx;

-- Insert-or-touch: the editor races a create onto the owner's row. The
-- server row, attribution included, is preserved, and the no-op touch
-- records no history.
SELECT is(
  pg_temp.write_as(editor_id, 'attr-collision', pg_temp.create_sql('attr-collision', editor_id, editor_id)),
  'ok | ' || owner_id || ' / ' || owner_id || ' | ' || owner_id,
  'the collision touch keeps the original authors'
) FROM attribution_test_ctx;

-------------------------------------------------------------------------
-- Patches.
-------------------------------------------------------------------------
SELECT is(
  pg_temp.write_as(editor_id, 'attr-patch-own', pg_temp.patch_sql('attr-patch-own',
    jsonb_build_object('updated_by', editor_id, 'user_updated_at', then_ms + 1))),
  'ok | ' || owner_id || ' / ' || editor_id || ' | ' || editor_id,
  'a user edit records the caller as updater'
) FROM attribution_test_ctx;

SELECT is(
  pg_temp.write_as(owner_id, 'attr-patch-forged', pg_temp.patch_sql('attr-patch-forged',
    jsonb_build_object('created_by', editor_id, 'updated_by', editor_id))),
  'ok | ' || owner_id || ' / ' || owner_id || ' | ' || owner_id,
  'a patch with forged authors keeps created_by and records the caller as updater'
) FROM attribution_test_ctx;

-- A user edit that leaves `updated_by` out (a client whose local row already
-- names it as updater) still records the caller.
SELECT is(
  pg_temp.write_as(editor_id, 'attr-patch-omitted', pg_temp.patch_sql('attr-patch-omitted',
    jsonb_build_object('user_updated_at', then_ms + 1))),
  'ok | ' || owner_id || ' / ' || editor_id || ' | ' || editor_id,
  'a user edit without updated_by records the caller as updater'
) FROM attribution_test_ctx;

-- E2EE conversion and bookkeeping writes send neither `updated_by` nor
-- `user_updated_at`: the row keeps its last user editor, history records
-- who sent the write.
SELECT is(
  pg_temp.write_as(editor_id, 'attr-patch-content-only', pg_temp.patch_sql('attr-patch-content-only', '{}'::jsonb)),
  'ok | ' || owner_id || ' / ' || owner_id || ' | ' || editor_id,
  'a non-user write keeps the previous authors and history records the caller'
) FROM attribution_test_ctx;

-------------------------------------------------------------------------
-- Hard delete. Members have no DELETE; history still names the caller of one
-- made by a function that runs as the owner.
-------------------------------------------------------------------------
CREATE FUNCTION pg_temp.definer_delete() RETURNS void LANGUAGE sql SECURITY DEFINER
AS 'DELETE FROM public.blocks WHERE id = ''attr-delete''';

SELECT matches(
  pg_temp.write_as(editor_id, 'attr-delete', 'DELETE FROM public.blocks WHERE id = ''attr-delete'''),
  '^42501',
  'a member cannot hard-delete a block'
) FROM attribution_test_ctx;

SELECT is(
  pg_temp.write_as(editor_id, 'attr-delete', 'SELECT pg_temp.definer_delete()'),
  'ok | (no row) | ' || editor_id,
  'a hard delete records the caller in history'
) FROM attribution_test_ctx;

-------------------------------------------------------------------------
-- Superuser and service-role writes are outside the rule.
-------------------------------------------------------------------------
INSERT INTO public.blocks (
  id, workspace_id, parent_id, order_key, content,
  properties_json, references_json, created_at, updated_at,
  user_updated_at, created_by, updated_by, deleted
)
SELECT 'attr-admin', workspace_id, NULL, 'z0', 'Z',
       '{}', '[]', then_ms, then_ms, then_ms, owner_id, editor_id, false
FROM attribution_test_ctx;

-- The last signed-in write above was the editor's, so an actor leaking from
-- it would read as the editor here.
SELECT is(
  pg_temp.attribution('attr-admin'),
  owner_id || ' / ' || editor_id || ' | ' || owner_id,
  'a superuser write keeps the authors it was given'
) FROM attribution_test_ctx;

SELECT * FROM finish();

ROLLBACK;

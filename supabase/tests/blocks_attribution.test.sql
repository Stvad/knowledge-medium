-- Attribution tests for `blocks.created_by` / `updated_by`
-- (`blocks_stamp_attribution_trg`). Run with:
--
--   pnpm check:db
--
-- pgTAP, self-wrapped in BEGIN/ROLLBACK so manual psql runs leave no residue.
--
-- A signed-in writer can only attribute a write to themselves: a forged
-- author lands as the caller's own id. The writes that legitimately carry
-- some other value must keep it: bookkeeping creates (''), the
-- insert-or-touch of an id collision, patches that never send `updated_by`
-- (E2EE conversion, bookkeeping), and service-role writes.

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SET LOCAL search_path TO public, extensions;

SELECT plan(14);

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
-- `p_sub`, and returns 'ok' or the SQLSTATE it raised. Both claim settings
-- are set because `auth.uid()` reads the legacy per-claim one in the test
-- image and the JSON one on the hosted project.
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

-- `apply_block_patches` for one row: `p_cols` is merged over the id,
-- workspace and a content change.
CREATE FUNCTION pg_temp.patch_sql(p_id text, p_cols jsonb)
RETURNS text
LANGUAGE sql
AS $$
  SELECT format('SELECT public.apply_block_patches(%L::jsonb)', jsonb_build_array(
    jsonb_build_object(
      'id', p_id, 'workspace_id', workspace_id,
      'content', 'patched', 'updated_at', then_ms + 1, 'user_updated_at', then_ms + 1,
      'base_updated_at', then_ms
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

CREATE FUNCTION pg_temp.authors(p_id text)
RETURNS text
LANGUAGE sql
AS $$
  SELECT created_by || ' / ' || updated_by FROM public.blocks WHERE id = p_id;
$$;

-------------------------------------------------------------------------
-- Creates.
-------------------------------------------------------------------------
SELECT is(
  pg_temp.outcome_as(editor_id, pg_temp.create_sql('attr-own', editor_id, editor_id)),
  'ok',
  'a create attributed to the caller is accepted'
) FROM attribution_test_ctx;

SELECT is(
  pg_temp.authors('attr-own'),
  editor_id || ' / ' || editor_id,
  'a create attributed to the caller keeps that attribution'
) FROM attribution_test_ctx;

SELECT is(
  pg_temp.outcome_as(editor_id, pg_temp.create_sql('attr-forged-create', owner_id, owner_id)),
  'ok',
  'a create attributed to another member is still written'
) FROM attribution_test_ctx;

SELECT is(
  pg_temp.authors('attr-forged-create'),
  editor_id || ' / ' || editor_id,
  'a create attributed to another member lands as the caller'
) FROM attribution_test_ctx;

SELECT is(
  pg_temp.outcome_as(editor_id, pg_temp.create_sql('attr-bookkeeping', '', '')),
  'ok',
  'a bookkeeping create with no author is accepted'
) FROM attribution_test_ctx;

SELECT is(
  pg_temp.authors('attr-bookkeeping'),
  ' / ',
  'a bookkeeping create keeps its empty authors'
) FROM attribution_test_ctx;

-- Insert-or-touch: the editor races a create onto the owner's row. The
-- server row, attribution included, is preserved.
SELECT pg_temp.seed_owner_block('attr-collision');

SELECT is(
  pg_temp.outcome_as(editor_id, pg_temp.create_sql('attr-collision', editor_id, editor_id)),
  'ok',
  'a create that collides with another member''s row is accepted'
) FROM attribution_test_ctx;

SELECT is(
  pg_temp.authors('attr-collision'),
  owner_id || ' / ' || owner_id,
  'the collision touch keeps the original authors'
) FROM attribution_test_ctx;

-------------------------------------------------------------------------
-- Patches.
-------------------------------------------------------------------------
SELECT pg_temp.seed_owner_block('attr-patch-own');

SELECT is(
  pg_temp.outcome_as(editor_id, pg_temp.patch_sql('attr-patch-own',
    jsonb_build_object('updated_by', editor_id))),
  'ok',
  'a patch attributed to the caller is accepted'
) FROM attribution_test_ctx;

SELECT is(
  pg_temp.authors('attr-patch-own'),
  owner_id || ' / ' || editor_id,
  'a patch attributed to the caller records the caller as updater'
) FROM attribution_test_ctx;

SELECT pg_temp.seed_owner_block('attr-patch-forged');

SELECT is(
  pg_temp.outcome_as(owner_id, pg_temp.patch_sql('attr-patch-forged',
    jsonb_build_object('created_by', editor_id, 'updated_by', editor_id))),
  'ok',
  'a patch with forged authors is still written'
) FROM attribution_test_ctx;

SELECT is(
  pg_temp.authors('attr-patch-forged') || ' | ' ||
    (SELECT content FROM public.blocks WHERE id = 'attr-patch-forged') || ' | ' ||
    (SELECT actor FROM public.blocks_history
      WHERE block_id = 'attr-patch-forged' ORDER BY event_id DESC LIMIT 1),
  owner_id || ' / ' || owner_id || ' | patched | ' || owner_id,
  'a forged patch keeps created_by and records the caller as updater, in history too'
) FROM attribution_test_ctx;

-- A patch with no `updated_by` (E2EE conversion, bookkeeping writes) leaves
-- the last author in place, even when another member sends it.
SELECT pg_temp.seed_owner_block('attr-patch-content-only');

SELECT is(
  pg_temp.outcome_as(editor_id, pg_temp.patch_sql('attr-patch-content-only', '{}'::jsonb))
    || ' | ' || pg_temp.authors('attr-patch-content-only'),
  'ok | ' || owner_id || ' / ' || owner_id,
  'a patch without updated_by keeps the previous authors'
) FROM attribution_test_ctx;

-------------------------------------------------------------------------
-- Service-role and superuser writes are outside the rule.
-------------------------------------------------------------------------
INSERT INTO public.blocks (
  id, workspace_id, parent_id, order_key, content,
  properties_json, references_json, created_at, updated_at,
  user_updated_at, created_by, updated_by, deleted
)
SELECT 'attr-admin', workspace_id, NULL, 'z0', 'Z',
       '{}', '[]', then_ms, then_ms, then_ms, editor_id, owner_id, false
FROM attribution_test_ctx;

SELECT is(
  pg_temp.authors('attr-admin'),
  editor_id || ' / ' || owner_id,
  'a superuser write keeps the authors it was given'
) FROM attribution_test_ctx;

SELECT * FROM finish();

ROLLBACK;

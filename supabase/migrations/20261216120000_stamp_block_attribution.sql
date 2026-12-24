-- Tie `blocks.created_by` / `updated_by` and `blocks_history.actor` to the
-- signed-in caller.
--
-- Both block columns arrive verbatim from the client, through
-- `apply_block_creates` / `apply_block_patches` or a direct table write the
-- `blocks_write` policy admits, so the rule is a row trigger rather than RPC
-- code. For a caller in the
-- `authenticated` role, `blocks_stamp_attribution` makes them either the
-- caller's own id or a value the row already had:
--   * INSERT: an author that is not '' becomes the caller. '' is what a
--     bookkeeping (`skipMetadata`) create uploads; it names nobody.
--   * UPDATE: `created_by` is immutable. A write that changes `updated_by` or
--     advances `user_updated_at` is a user edit and records the caller. Any
--     other write keeps the previous `updated_by`: the insert-or-touch of an
--     id collision, E2EE conversion's content-only patches, bookkeeping writes.
--
-- The row columns are what the client declares; the server cannot tell a
-- bookkeeping write from a user edit that leaves `user_updated_at` alone. The
-- history actor does not depend on that: it is `auth.uid()` for every write a
-- signed-in user makes, and the row's author only for a write with no user
-- (superuser, service role).
--
-- Rewrites instead of refusing: a refused upload quarantines a legitimate
-- write, while a rewrite only re-attributes it to the user who sent it.
-- Gated on the role, like `blocks_refuse_anon_trg`: superuser and
-- service-role writes carry no user id and keep the authors they are given.

CREATE OR REPLACE FUNCTION public.blocks_stamp_attribution()
    RETURNS trigger
    LANGUAGE plpgsql
    SET search_path = ''
    AS $$
DECLARE
    v_caller text := auth.uid()::text;
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.created_by <> '' THEN
            NEW.created_by := v_caller;
        END IF;
        IF NEW.updated_by <> '' THEN
            NEW.updated_by := v_caller;
        END IF;
    ELSE
        NEW.created_by := OLD.created_by;
        IF NEW.updated_by IS DISTINCT FROM OLD.updated_by
            OR NEW.user_updated_at IS DISTINCT FROM OLD.user_updated_at THEN
            NEW.updated_by := v_caller;
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER blocks_stamp_attribution_trg
    BEFORE INSERT OR UPDATE ON public.blocks
    FOR EACH ROW
    WHEN (current_user = 'authenticated')
    EXECUTE FUNCTION public.blocks_stamp_attribution();

-- `blocks_record_history` as defined in 20260522062437_add_blocks_history.sql,
-- except for the actor.
CREATE OR REPLACE FUNCTION public.blocks_record_history()
  RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path TO ''
AS $$
DECLARE
  v_op             text;
  v_semantic_op    text;
  v_changed_cols   text[];
  v_before_diff    jsonb;
  v_after_diff     jsonb;
  v_actor          text;
  v_workspace_id   text;
  v_block_id       text;
  v_before_full    jsonb;
  v_after_full     jsonb;
BEGIN
  -- The signed-in caller; NULL for a superuser or service-role write, which
  -- falls back to the author the row carries (NULL for a hard DELETE).
  v_actor := auth.uid()::text;

  IF TG_OP = 'INSERT' THEN
    v_op           := 'I';
    v_semantic_op  := 'create';
    v_changed_cols := NULL;
    v_before_diff  := NULL;
    v_after_diff   := to_jsonb(NEW);
    v_actor        := coalesce(v_actor, NEW.created_by);
    v_workspace_id := NEW.workspace_id;
    v_block_id     := NEW.id;

  ELSIF TG_OP = 'UPDATE' THEN
    v_op           := 'U';
    v_actor        := coalesce(v_actor, NEW.updated_by);
    v_workspace_id := NEW.workspace_id;
    v_block_id     := NEW.id;

    IF OLD.deleted IS FALSE AND NEW.deleted IS TRUE THEN
      v_semantic_op := 'soft_delete';
    ELSIF OLD.deleted IS TRUE AND NEW.deleted IS FALSE THEN
      v_semantic_op := 'undelete';
    ELSE
      v_semantic_op := 'update';
    END IF;

    v_before_full := to_jsonb(OLD);
    v_after_full  := to_jsonb(NEW);

    SELECT array_agg(key ORDER BY key)
      INTO v_changed_cols
      FROM jsonb_object_keys(v_after_full) AS key
      WHERE v_before_full -> key IS DISTINCT FROM v_after_full -> key;

    -- Identical UPDATEs (PowerSync occasionally re-applies an unchanged
    -- row; the BEFORE clamp trigger can also leave OLD == NEW). Skip
    -- recording — history rows would be noise.
    IF v_changed_cols IS NULL OR array_length(v_changed_cols, 1) IS NULL THEN
      RETURN NULL;
    END IF;

    SELECT jsonb_object_agg(key, v_before_full -> key)
      INTO v_before_diff
      FROM unnest(v_changed_cols) AS key;
    SELECT jsonb_object_agg(key, v_after_full -> key)
      INTO v_after_diff
      FROM unnest(v_changed_cols) AS key;

  ELSIF TG_OP = 'DELETE' THEN
    v_op           := 'D';
    v_semantic_op  := 'delete';
    v_changed_cols := NULL;
    v_before_diff  := to_jsonb(OLD);
    v_after_diff   := NULL;
    v_workspace_id := OLD.workspace_id;
    v_block_id     := OLD.id;
  END IF;

  INSERT INTO public.blocks_history (
    block_id, workspace_id, op, semantic_op, changed_columns,
    actor, before_diff, after_diff
  ) VALUES (
    v_block_id, v_workspace_id, v_op, v_semantic_op, v_changed_cols,
    v_actor, v_before_diff, v_after_diff
  );

  RETURN NULL;  -- AFTER trigger: return value is ignored.
END $$;

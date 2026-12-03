-- Tie `blocks.created_by` / `updated_by` to the signed-in caller.
--
-- Both columns arrive verbatim from the client through `apply_block_creates`
-- and `apply_block_patches`, and `blocks_record_history` copies them into
-- `blocks_history.actor`. For a caller in the `authenticated` role this
-- trigger makes an author value either the caller's own id or one the row
-- already had:
--   * INSERT: an author that is not the caller and not '' becomes the
--     caller. '' is what a bookkeeping (`skipMetadata`) create uploads; it
--     names nobody, so it is kept.
--   * UPDATE: `created_by` is immutable. `updated_by` is checked only when the
--     write changes it, so a write that leaves it alone keeps the previous
--     author: the insert-or-touch of an id collision, patches that never send
--     the column (E2EE conversion, bookkeeping writes).
--
-- Rewrites instead of refusing: a refused upload quarantines a legitimate
-- write, while a rewrite only re-attributes it to the user who actually sent
-- it.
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
        IF NEW.updated_by IS DISTINCT FROM OLD.updated_by THEN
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

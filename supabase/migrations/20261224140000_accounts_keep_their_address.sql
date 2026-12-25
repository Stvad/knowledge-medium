-- Every stored stamp is in range, so the whole table can be held to it. First,
-- so that the scan holds no lock on the tables below.
alter table public.blocks validate constraint blocks_stamps_are_safe_integers;

-- ── An account's address can't be changed ───────────────────────────────────
-- SECURITY: an address identifies the person who signs in with a code sent to
-- it. Moved onto an existing account, it would bring its owner into an account
-- whose earlier sessions belong to whoever asked for the change, and the mailed
-- link that completes the change needs only to be fetched, not understood.
--
-- The app offers no such change. It is refused where it is requested; dropping
-- the value instead would let a confirmation store an empty address.
create or replace function private.refuse_email_change() returns trigger
    language plpgsql
    set search_path to ''
    as $$
begin
  raise exception 'An account''s email address can''t be changed' using errcode = '42501';
end $$;

alter function private.refuse_email_change() owner to postgres;
revoke execute on function private.refuse_email_change() from public;

create trigger refuse_email_change_trg
  before update on auth.users
  for each row
  when (NEW.email_change is distinct from OLD.email_change and coalesce(NEW.email_change, '') <> '')
  execute function private.refuse_email_change();

-- A change requested before this could still be completed, or asked for again
-- unnoticed by the trigger, so none stays pending. Its tokens go too: one would
-- otherwise store the emptied address. The token table is GoTrue's own, and
-- absent where these migrations run before it starts.
do $$
begin
  if to_regclass('auth.one_time_tokens') is not null then
    execute $sql$
      delete from auth.one_time_tokens
      where token_type::text in ('email_change_token_new', 'email_change_token_current')
    $sql$;
  end if;
end $$;
update auth.users set email_change = '' where email_change <> '';

-- ── An invitation withdrawn during its acceptance adds nobody ───────────────
-- As before, except that the invitation is read `for update`: an acceptance
-- waits for a withdrawal in progress and then finds no invitation.
create or replace function public.accept_invitation(p_invitation_id text) returns public.workspace_members
    language plpgsql security definer
    set search_path to 'public'
    as $$
declare
  v_user_id text := auth.uid()::text;
  v_email text := lower(trim(coalesce(auth.email(), '')));
  v_invitation public.workspace_invitations;
  v_member public.workspace_members;
  v_now bigint := (extract(epoch from now()) * 1000)::bigint;
begin
  if v_user_id is null then raise exception 'Not authenticated'; end if;
  if v_email = '' then raise exception 'Sign in with an email to accept invitations'; end if;

  select * into v_invitation
  from public.workspace_invitations
  where id = p_invitation_id
  for update;

  if not found then
    raise exception 'Invitation not found';
  end if;

  if lower(v_invitation.email) <> v_email then
    raise exception 'Invitation is for a different email';
  end if;

  insert into public.workspace_members (
    id, workspace_id, user_id, role, create_time
  )
  values (
    gen_random_uuid()::text,
    v_invitation.workspace_id,
    v_user_id,
    v_invitation.role,
    v_now
  )
  on conflict (workspace_id, user_id) do update
    set role = excluded.role
  returning * into v_member;

  delete from public.workspace_invitations where id = p_invitation_id;

  return v_member;
end $$;

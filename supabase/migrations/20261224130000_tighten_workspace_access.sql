-- SECURITY: what a member, an invitee and a removed member can reach.

-- ── The workspace a new device opens is one the caller owns ─────────────────
-- Oldest-membership-first let any shared workspace become a member's default:
-- one older than their own, or one whose `create_time` a writer had set back.
-- Notes written there sync to everyone in it.
create or replace function public.ensure_personal_workspace() returns jsonb
    language plpgsql security definer
    set search_path to 'public'
    as $$
declare
  v_user_id text := auth.uid()::text;
  v_workspace public.workspaces;
  v_member public.workspace_members;
  v_default_name text;
  v_email text;
  v_create_result jsonb;
begin
  if v_user_id is null then
    raise exception 'Not authenticated';
  end if;

  select w.* into v_workspace
  from public.workspaces w
  join public.workspace_members m on m.workspace_id = w.id
  where m.user_id = v_user_id
    and w.owner_user_id = v_user_id
  order by w.create_time asc, w.id asc
  limit 1;

  if found then
    select m.* into v_member
    from public.workspace_members m
    where m.workspace_id = v_workspace.id and m.user_id = v_user_id
    limit 1;

    return jsonb_build_object(
      'workspace', to_jsonb(v_workspace),
      'member', to_jsonb(v_member),
      'inserted', false
    );
  end if;

  v_email := nullif(trim(coalesce(auth.email(), '')), '');
  if v_email is not null then
    v_default_name := split_part(v_email, '@', 1) || '''s workspace';
  else
    v_default_name := 'Personal';
  end if;

  v_create_result := public.create_workspace(v_default_name);
  return v_create_result || jsonb_build_object('inserted', true);
end $$;

-- The order above, and every workspace list, trusts create_time, so it joins
-- owner_user_id as a column only the server sets.
create or replace function public.workspaces_prevent_owner_change()
    returns trigger
    language plpgsql
    set search_path = ''
    as $$
begin
    if current_user in ('postgres', 'service_role') then
        return new;
    end if;

    -- errcode 23514 (check_violation) is PERMANENT, so a stale or buggy client
    -- PATCH quarantines instead of retrying forever. Same convention as
    -- workspaces_prevent_e2ee_field_change.
    if old.owner_user_id is distinct from new.owner_user_id then
        raise exception 'workspaces.owner_user_id is not client-writable (% -> %)',
            old.owner_user_id, new.owner_user_id
            using errcode = 'check_violation';
    end if;
    if old.create_time is distinct from new.create_time then
        raise exception 'workspaces.create_time is not client-writable'
            using errcode = 'check_violation';
    end if;

    return new;
end;
$$;

-- ── Server history is the owner's ───────────────────────────────────────────
-- It holds every earlier version of a block and the content of hard-deleted
-- ones, from before a member joined too. Its only reader is the owner's
-- encryption conversion.
drop policy if exists blocks_history_read on public.blocks_history;
create policy blocks_history_read on public.blocks_history
  for select
  using (private.is_workspace_owner(workspace_id, (auth.uid())::text));

-- ── Removing or demoting a member withdraws their open invitation ───────────
-- accept_invitation re-adds the member at the invitation's role, so one left
-- open would undo the owner's decision.
create or replace function private.withdraw_invitations(p_workspace_id text, p_user_id text) returns void
    language sql security definer
    set search_path to ''
    as $$
  delete from public.workspace_invitations i
  using auth.users u
  where i.workspace_id = p_workspace_id
    and u.id::text = p_user_id
    and lower(i.email) = lower(u.email);
$$;

alter function private.withdraw_invitations(text, text) owner to postgres;
revoke execute on function private.withdraw_invitations(text, text) from public, anon, authenticated;

create or replace function public.remove_workspace_member(p_workspace_id text, p_user_id text) returns void
    language plpgsql security definer
    set search_path to 'public'
    as $$
declare
  v_caller text := auth.uid()::text;
  v_is_owner boolean;
begin
  if v_caller is null then raise exception 'Not authenticated'; end if;

  v_is_owner := private.is_workspace_owner(p_workspace_id, v_caller);

  if not v_is_owner and p_user_id <> v_caller then
    raise exception 'Only the workspace owner or the target user can remove a member';
  end if;

  if exists (
    select 1 from public.workspace_members
    where workspace_id = p_workspace_id
      and user_id = p_user_id
      and role = 'owner'
  ) then
    raise exception 'Cannot remove the workspace owner; delete the workspace instead';
  end if;

  delete from public.workspace_members
  where workspace_id = p_workspace_id and user_id = p_user_id;

  perform private.withdraw_invitations(p_workspace_id, p_user_id);
end $$;

create or replace function public.update_workspace_member_role(p_workspace_id text, p_user_id text, p_role text)
    returns public.workspace_members
    language plpgsql security definer
    set search_path to 'public'
    as $$
declare
  v_caller text := auth.uid()::text;
  v_member public.workspace_members;
begin
  if v_caller is null then raise exception 'Not authenticated'; end if;
  if not private.is_workspace_owner(p_workspace_id, v_caller) then
    raise exception 'Only the workspace owner can change roles';
  end if;
  if p_role not in ('owner', 'editor', 'viewer') then
    raise exception 'Invalid role: %', p_role;
  end if;

  if p_user_id = v_caller and p_role <> 'owner' then
    raise exception 'Owner cannot demote themselves';
  end if;

  update public.workspace_members
  set role = p_role
  where workspace_id = p_workspace_id and user_id = p_user_id
  returning * into v_member;

  if not found then
    raise exception 'Member not found';
  end if;

  perform private.withdraw_invitations(p_workspace_id, p_user_id);

  return v_member;
end $$;

-- The same for the ones already open to a current member.
delete from public.workspace_invitations i
using public.workspace_members m, auth.users u
where m.workspace_id = i.workspace_id
  and u.id::text = m.user_id
  and lower(u.email) = lower(i.email);

-- ── Who can invite whom ─────────────────────────────────────────────────────
-- An inviter needs an email address, so the invitee can be told who is asking.
-- An existing member's role changes through update_workspace_member_role.
create or replace function public.invite_member_by_email(p_workspace_id text, p_email text, p_role text)
    returns public.workspace_invitations
    language plpgsql security definer
    set search_path to 'public'
    as $$
declare
  v_caller text := auth.uid()::text;
  v_email text := lower(trim(coalesce(p_email, '')));
  v_invitation public.workspace_invitations;
  v_now bigint := (extract(epoch from now()) * 1000)::bigint;
begin
  if v_caller is null then raise exception 'Not authenticated'; end if;
  if trim(coalesce(auth.email(), '')) = '' then
    raise exception 'Sign in with an email address to invite members';
  end if;
  if not private.is_workspace_owner(p_workspace_id, v_caller) then
    raise exception 'Only the workspace owner can invite members';
  end if;
  if v_email = '' then raise exception 'Email is required'; end if;
  if p_role not in ('editor', 'viewer') then
    raise exception 'Role must be editor or viewer';
  end if;
  if exists (
    select 1
    from public.workspace_members m
    join auth.users u on u.id::text = m.user_id
    where m.workspace_id = p_workspace_id and lower(u.email) = v_email
  ) then
    raise exception 'That person is already a member; change their role in the member list';
  end if;

  insert into public.workspace_invitations (
    id, workspace_id, email, role, invited_by_user_id, create_time
  )
  values (
    gen_random_uuid()::text,
    p_workspace_id,
    v_email,
    p_role,
    v_caller,
    v_now
  )
  on conflict (workspace_id, email) do update
    set role = excluded.role,
        invited_by_user_id = excluded.invited_by_user_id,
        create_time = excluded.create_time
  returning * into v_invitation;

  return v_invitation;
end $$;

-- A new result column needs a drop, which takes the grants with it.
drop function public.list_my_pending_invitations();
-- @projects: workspace_invitations + workspace_name, invited_by_email
create function public.list_my_pending_invitations()
    RETURNS TABLE(id text, workspace_id text, workspace_name text, email text, role text, invited_by_user_id text, create_time bigint, invited_by_email text)
    language sql stable security definer
    set search_path to 'public'
    as $$
  select
    i.id,
    i.workspace_id,
    w.name as workspace_name,
    i.email,
    i.role,
    i.invited_by_user_id,
    i.create_time,
    u.email::text as invited_by_email
  from public.workspace_invitations i
  join public.workspaces w on w.id = i.workspace_id
  left join auth.users u on u.id::text = i.invited_by_user_id
  where auth.email() is not null
    and lower(i.email) = lower(auth.email())
  order by i.create_time desc, i.id asc;
$$;
alter function public.list_my_pending_invitations() owner to postgres;
revoke execute on function public.list_my_pending_invitations() from public, anon;
grant execute on function public.list_my_pending_invitations() to authenticated, service_role;

-- ── A member can't hard-delete a block ──────────────────────────────────────
-- The client only soft-deletes. A row removed outright refuses the whole upload
-- transaction of anyone with an unsent edit to it (P0002), and has no undo.
-- `anon` keeps the grant, so blocks_refuse_anon still answers it with PT401.
revoke delete on public.blocks from authenticated;

-- ── Stamps stay inside what JavaScript reads as a number ────────────────────
-- The clamp trigger bounds them from above. A lower value reaches the browser as
-- a BigInt, which no client arithmetic accepts. Left unvalidated: every new
-- write is checked, and scanning the existing rows here would hold the table's
-- exclusive lock.
alter table public.blocks add constraint blocks_stamps_are_safe_integers check (
  created_at >= -9007199254740991
  and updated_at >= -9007199254740991
  and user_updated_at >= -9007199254740991
) not valid;

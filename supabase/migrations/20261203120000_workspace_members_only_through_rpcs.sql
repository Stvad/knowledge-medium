-- SECURITY: workspace membership changes only through the membership RPCs.
--
-- `workspace_members_manage` was FOR ALL with an owner check on the row's
-- workspace, so an owner could INSERT any user id into their own workspace by a
-- direct PostgREST write: membership without the added user's consent, which
-- syncs that workspace to every one of their devices and exposes their email
-- through list_workspace_members_with_emails.
--
-- No client writes this table directly. Every membership change goes through a
-- SECURITY DEFINER RPC that runs as `postgres` and so is not subject to RLS:
-- create_workspace / ensure_personal_workspace (the owner row), accept_invitation
-- (the invitee's own consent), update_workspace_member_role and
-- remove_workspace_member. Dropping the policy leaves `workspace_members_read`
-- as the only client access.

drop policy if exists "workspace_members_manage" on public.workspace_members;

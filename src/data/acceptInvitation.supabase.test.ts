import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { connectStackDb, signedInUser, supabaseStack, type StackDb } from '@/test/supabaseStack'

const stack = supabaseStack()
let db: StackDb
beforeAll(async () => { db = await connectStackDb(stack) })
afterAll(() => db.end())

it('adds nobody when the invitation is withdrawn while it is being accepted', async () => {
  const [owner, invitee] = [await signedInUser(stack), await signedInUser(stack)]
  const workspaceId = randomUUID()
  await db.insertWorkspace({id: workspaceId, name: 'shared', at: Date.now(), members: [[owner.id, 'owner']]})
  await db.query(
    `insert into public.workspace_invitations (id, workspace_id, email, role, invited_by_user_id, create_time)
     select $1, $1, email, 'editor', $2, 0 from auth.users where id::text = $3`,
    [workspaceId, owner.id, invitee.id],
  )

  await db.query('begin')
  await db.query('delete from public.workspace_invitations where id = $1', [workspaceId])
  const accepting = invitee.client.rpc('accept_invitation', {p_invitation_id: workspaceId}).then(result => result)
  // Commit only once the acceptance is waiting on the deleted row.
  await vi.waitFor(async () => {
    const waiting = await db.query(
      'select 1 from pg_locks where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))')
    expect(waiting).toHaveLength(1)
  }, {timeout: 3000})
  await db.query('commit')

  expect((await accepting).error?.message).toBe('Invitation not found')
  expect(await db.query('select user_id from public.workspace_members where workspace_id = $1', [workspaceId]))
    .toEqual([{user_id: owner.id}])
})

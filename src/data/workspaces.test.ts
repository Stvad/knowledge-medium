// @vitest-environment node
import { expect, it, vi } from 'vitest'
import {
  acceptInvitation,
  createWorkspace,
  declineInvitation,
  deleteWorkspace,
  ensurePersonalWorkspace,
  inviteMemberByEmail,
  listMyPendingInvitations,
  removeWorkspaceMember,
} from '@/data/workspaces'

// What supabase-js returns for a refusal: a plain object, not an Error.
const refusal = {message: 'That person is already a member', code: 'P0001', details: null, hint: null}
vi.mock('@/services/supabase', () => ({supabase: {rpc: async () => ({data: null, error: refusal})}}))

it.each([
  ['inviteMemberByEmail', () => inviteMemberByEmail('ws', 'a@example.test', 'editor')],
  ['acceptInvitation', () => acceptInvitation('inv')],
  ['declineInvitation', () => declineInvitation('inv')],
  ['listMyPendingInvitations', () => listMyPendingInvitations()],
  ['removeWorkspaceMember', () => removeWorkspaceMember('ws', 'user')],
  ['createWorkspace', () => createWorkspace('name')],
  ['deleteWorkspace', () => deleteWorkspace('ws')],
  ['ensurePersonalWorkspace', () => ensurePersonalWorkspace()],
])("%s throws the server's refusal as an Error carrying its words and code", async (_name, call) => {
  const thrown = await call().then(() => null, (error: unknown) => error)
  expect(thrown).toBeInstanceOf(Error)
  expect(thrown).toMatchObject({message: refusal.message, code: refusal.code})
})

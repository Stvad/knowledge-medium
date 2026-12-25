import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { connectStackDb, signedInUser, stackClient, supabaseStack, type StackDb } from '@/test/supabaseStack'

const stack = supabaseStack()
let db: StackDb
beforeAll(async () => { db = await connectStackDb(stack) })
afterAll(() => db.end())

const storedPassword = async (email: string) =>
  (await db.query<{encrypted_password: string | null}>(
    'select encrypted_password from auth.users where email = $1', [email]))[0]

it('gives no session for the password an account was signed up with', async () => {
  const credentials = {email: `user-${randomUUID()}@example.test`, password: randomUUID()}
  const signUp = await stackClient(stack).auth.signUp(credentials)
  expect(signUp.error).toBeNull()
  expect(await storedPassword(credentials.email)).toEqual({encrypted_password: null})

  const signIn = await stackClient(stack).auth.signInWithPassword(credentials)
  expect(signIn.error?.code).toBe('invalid_credentials')
  expect(signIn.data.session).toBeNull()
})

it('drops the password of a new account before anything updates it', async () => {
  const email = `user-${randomUUID()}@example.test`
  await db.query("insert into auth.users (id, email, encrypted_password) values (gen_random_uuid(), $1, 'hash')", [email])
  expect(await storedPassword(email)).toEqual({encrypted_password: null})
})

it('drops a password set after sign-up', async () => {
  const {id, client} = await signedInUser(stack)

  const {error} = await client.auth.updateUser({password: randomUUID()})

  expect(error).toBeNull()
  expect(await db.query('select encrypted_password from auth.users where id = $1', [id]))
    .toEqual([{encrypted_password: null}])
})

it("never moves an account to another person's address", async () => {
  const {id, client} = await signedInUser(stack)
  const account = () => db.query('select email, email_change from auth.users where id = $1', [id])
  const before = await account()

  const {error} = await client.auth.updateUser({email: `victim-${randomUUID()}@example.test`})

  expect(error).not.toBeNull()
  expect(await account()).toEqual(before)
})

it("leaves an administrator able to correct an account's address", async () => {
  const {id} = await signedInUser(stack)
  const email = `corrected-${randomUUID()}@example.test`

  const {error} = await stackClient(stack, stack.serviceKey).auth.admin.updateUserById(id, {email})

  expect(error).toBeNull()
  expect(await db.query('select email from auth.users where id = $1', [id])).toEqual([{email}])
})

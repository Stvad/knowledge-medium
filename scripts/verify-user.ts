/** Shared by the scripts that check the live contracts as real gotrue users. */
import type { SupabaseClient } from '@supabase/supabase-js'

/** Creates a confirmed user and signs `client` in as them, returning their id.
 *  By a one-time token: accounts here can't hold a password. */
export const signInAsNewUser = async (
  admin: SupabaseClient, client: SupabaseClient, email: string,
): Promise<string> => {
  const created = await admin.auth.admin.createUser({email, email_confirm: true})
  if (created.error) throw new Error(`createUser: ${created.error.message}`)
  const {id} = created.data.user
  try {
    const link = await admin.auth.admin.generateLink({type: 'magiclink', email})
    if (link.error) throw new Error(`generateLink: ${link.error.message}`)
    const signedIn = await client.auth.verifyOtp({type: 'email', token_hash: link.data.properties.hashed_token})
    if (signedIn.error) throw new Error(`verifyOtp: ${signedIn.error.message}`)
  } catch (error) {
    // The caller never learns this id, so its own cleanup can't delete the user.
    await admin.auth.admin.deleteUser(id)
    throw error
  }
  return id
}

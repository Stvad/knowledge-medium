import type { Session, SupabaseClient } from '@supabase/supabase-js'

/** `userId`'s own session, or null when nobody or another account is signed in.
 *
 *  `client` always holds whichever account is signed in to this browser NOW,
 *  while a per-account database, queue or listing outlives a switch. Work done
 *  for one account pins this session's token on its request; the client's
 *  default token could belong to somebody else by the time it is sent. */
export const sessionOfUser = async (client: SupabaseClient, userId: string): Promise<Session | null> => {
  const {session} = (await client.auth.getSession()).data
  return session?.user.id === userId ? session : null
}

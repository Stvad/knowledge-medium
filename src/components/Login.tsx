import { createContext, useContext, useEffect, useRef, useState, ReactNode, FormEvent } from 'react'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import useLocalStorage from 'react-use/esm/useLocalStorage'
import { User } from '@/types.js'
import { hasSupabaseAuthConfig, readPersistedSession, sessionUserToAppUser, supabase } from '@/services/supabase.js'
import { hasRemoteSyncConfig } from '@/services/powersync.js'
import { Session } from '@supabase/supabase-js'

interface UserContextType {
  user: User
  setUser: (user?: User) => void
  signOut: () => Promise<void>
  // True when this session is running without remote sync — either because
  // VITE_SUPABASE_*/VITE_POWERSYNC_URL aren't configured (LocalLogin is the
  // only path), or because the user explicitly chose "Use without sync" on
  // the Supabase login screen. Consumers gate Supabase-dependent UI/RPCs on
  // this so they don't blow up when the client isn't reachable.
  localOnly: boolean
}

const UserContext = createContext<UserContextType | undefined>(undefined)

export const useUser = () => {
  const context = useContext(UserContext)
  if (!context) throw new Error('useUser must be used within a Login component')
  return context.user
}

export const useSignOut = () => {
  const context = useContext(UserContext)
  if (!context) throw new Error('useSignOut must be used within a Login component')
  return context.signOut
}

/** True when the active session has remote sync disabled. Use this to gate
 *  Supabase RPC calls and UI that only makes sense with a remote backend
 *  (member management, invitations, etc.). */
export const useIsLocalOnly = () => {
  const context = useContext(UserContext)
  if (!context) throw new Error('useIsLocalOnly must be used within a Login component')
  return context.localOnly
}

const LOCAL_ONLY_STORAGE_KEY = 'ftm.localOnly'

const clearLocalOnlyOptIn = () => {
  try {
    window.localStorage.removeItem(LOCAL_ONLY_STORAGE_KEY)
  } catch {
    // ignore (incognito, quota, etc.)
  }
}

export function Login({children}: { children: ReactNode }) {
  const [localOnlyOptIn, setLocalOnlyOptIn] = useLocalStorage<boolean>(
    LOCAL_ONLY_STORAGE_KEY,
    false,
  )
  const supabaseAvailable = hasSupabaseAuthConfig && supabase

  if (supabaseAvailable && !localOnlyOptIn) {
    return (
      <SupabaseLogin onContinueLocally={() => setLocalOnlyOptIn(true)}>
        {children}
      </SupabaseLogin>
    )
  }

  return (
    <LocalLogin
      // When Supabase is configured but the user opted into local-only,
      // sign-out should drop the opt-in so they land back on the email
      // login on their next render — not stay locked in local-only forever.
      clearLocalOnlyOnSignOut={Boolean(supabaseAvailable)}
    >
      {children}
    </LocalLogin>
  )
}

interface LocalLoginProps {
  children: ReactNode
  // True when Supabase is wired up but the user opted into local-only.
  // Drives sign-out behavior (also clear the opt-in + reload) and the
  // "Back to sign in" escape hatch on the name-entry screen.
  clearLocalOnlyOnSignOut?: boolean
}

function LocalLogin({children, clearLocalOnlyOnSignOut}: LocalLoginProps) {
  const [user, setUser, clearUser] = useLocalStorage<User | undefined>('ftm.user', undefined)
  const [name, setName] = useState('')

  if (user) {
    const signOut = async () => {
      clearUser()
      setName('')
      if (clearLocalOnlyOnSignOut) {
        clearLocalOnlyOptIn()
        // Reload so the top-level Login re-reads localStorage and falls back
        // to SupabaseLogin. Without the reload, useLocalStorage's in-memory
        // copy stays at `true` for this tab.
        window.location.reload()
      }
    }
    return (
      <UserContext value={{user, setUser, signOut, localOnly: true}}>
        {children}
      </UserContext>
    )
  }

  const userName = name.trim()

  const updateUser = () => {
    if (userName) {
      setUser({id: userName, name: userName})
    }
  }

  const cancelLocalOnly = () => {
    clearLocalOnlyOptIn()
    window.location.reload()
  }

  return (
    <div className="flex flex-col items-center justify-center min-h-screen px-6">
      <div className="w-full max-w-sm space-y-4">
        <h1 className="text-2xl font-bold text-center">Thought Medium</h1>
        <div className="space-y-2">
          <Input
            placeholder="Enter your name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') updateUser()
            }}
          />
          <Button
            className="w-full"
            onClick={() => updateUser()}
          >
            Enter
          </Button>
          {clearLocalOnlyOnSignOut && (
            <Button
              variant="ghost"
              className="w-full"
              onClick={cancelLocalOnly}
            >
              Back to sign in
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}

type Stage = 'enter-email' | 'enter-code'

interface SupabaseLoginProps {
  children: ReactNode
  onContinueLocally: () => void
}


function SupabaseLogin({children, onContinueLocally}: SupabaseLoginProps) {
  const client = supabase!
  // `onAuthStateChange` is the single source of truth for the session.
  // auth-js emits INITIAL_SESSION once it has recovered/refreshed from
  // storage (online, with the real session), SIGNED_IN after an OTP code
  // is verified, and SIGNED_OUT on sign-out or a
  // genuinely-revoked refresh token. We deliberately do NOT call
  // getSession(): when the stored access token is past its refresh margin,
  // getSession() (and INITIAL_SESSION) try to refresh before resolving, and
  // offline that fails and reports a null session — which would freeze
  // startup and bounce the user to the login screen despite a usable local
  // database. Seeding from storage lets us paint immediately; the listener
  // upgrades the token in the background once we're back online.
  // Seeded from the persisted session for an instant offline paint.
  const [session, setSession] = useState<Session | null>(readPersistedSession)
  // If we seeded a session we can render right away. Otherwise wait for the
  // first auth event. Derived from the seed once via the lazy initializer so
  // it can't diverge from `session`.
  const [initializing, setInitializing] = useState(() => session === null)
  // The account this page has opened. Its database, sync and memoized repo are
  // set up once per page, so another account starts a new page.
  const openedUserId = useRef(session?.user.id)
  const [stage, setStage] = useState<Stage>('enter-email')
  const [submitting, setSubmitting] = useState(false)
  const [email, setEmail] = useState('')
  const [code, setCode] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [info, setInfo] = useState<string | null>(null)

  useEffect(() => {
    let isMounted = true

    const {data: listener} = client.auth.onAuthStateChange((event, next) => {
      if (!isMounted) return
      // The first event of any kind means auth-js has finished its
      // storage/URL recovery — we now have a definitive answer.
      setInitializing(false)

      if (next) {
        openedUserId.current ??= next.user.id
        if (openedUserId.current !== next.user.id) {
          window.location.reload()
          return
        }
        setSession(next)
        setError(null)
        setCode('')
        return
      }
      // A null session is only a real logout when it's an explicit
      // SIGNED_OUT (sign-out, or a non-retryable refresh failure where
      // auth-js clears storage). Offline, auth-js also emits INITIAL_SESSION
      // with null after the refresh fails while LEAVING the session in
      // storage — honoring that would wipe the session we seeded and bounce
      // the user to the login screen. Keep the seeded session in that case.
      if (event === 'SIGNED_OUT') {
        setSession(null)
      }
    })

    return () => {
      isMounted = false
      listener.subscription.unsubscribe()
    }
  }, [client])

  if (initializing) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <div className="text-sm text-muted-foreground">Loading…</div>
      </div>
    )
  }

  if (session) {
    const user = sessionUserToAppUser(session)
    const signOut = async () => {
      const {error: err} = await client.auth.signOut()
      if (err) {
        // The default (all devices) sign-out keeps the stored session when the
        // server cannot be reached, so the reload below would sign back in.
        // 'local' drops it either way, and reports the same error.
        console.error('Sign-out everywhere failed; signing out on this device only', err)
        await client.auth.signOut({scope: 'local'})
      }
      // We DON'T wipe the local PowerSync database. Per-user databases
      // (see src/data/repoInstance.ts) mean this user's local SQLite is
      // already isolated from any other user's; signing back in as the
      // same user reopens it and unsynced edits resume uploading. A
      // different user signs into a fresh database.
      window.location.reload()
    }
    // Even with a Supabase session, the runtime can still be in local-only
    // mode if VITE_POWERSYNC_URL is missing — `hasRemoteSyncConfig` covers
    // both env-var holes; consumers should gate on it.
    return (
      <UserContext
        value={{user, setUser: () => {}, signOut, localOnly: !hasRemoteSyncConfig}}
      >
        {children}
      </UserContext>
    )
  }

  const requestCode = async (event: FormEvent) => {
    event.preventDefault()
    const trimmed = email.trim()
    if (!trimmed) return

    setError(null)
    setInfo(null)
    setSubmitting(true)

    const {error: err} = await client.auth.signInWithOtp({
      email: trimmed,
      options: {shouldCreateUser: true},
    })

    setSubmitting(false)

    if (err) {
      setError(err.message)
      return
    }

    setStage('enter-code')
    setInfo(`We sent a 6-digit code to ${trimmed}.`)
  }

  const verifyCode = async (event: FormEvent) => {
    event.preventDefault()
    const trimmedCode = code.trim()
    const trimmedEmail = email.trim()
    if (!trimmedCode || !trimmedEmail) return

    setError(null)
    setSubmitting(true)

    const {error: err} = await client.auth.verifyOtp({
      email: trimmedEmail,
      token: trimmedCode,
      type: 'email',
    })

    setSubmitting(false)

    if (err) {
      setError(err.message)
      return
    }
  }

  const continueAnonymously = async () => {
    setError(null)
    setInfo(null)
    setSubmitting(true)

    const {error: err} = await client.auth.signInAnonymously()

    setSubmitting(false)

    if (err) {
      setError(err.message)
    }
  }

  const useDifferentEmail = () => {
    setStage('enter-email')
    setCode('')
    setError(null)
    setInfo(null)
  }

  return (
    <div className="flex flex-col items-center justify-center min-h-screen px-6">
      <div className="w-full max-w-sm space-y-6">
        <h1 className="text-2xl font-bold text-center">Thought Medium</h1>

        {stage === 'enter-code' ? (
          <form onSubmit={verifyCode} className="space-y-3">
            {info && (
              <p className="text-sm text-muted-foreground text-center">{info}</p>
            )}
            <Input
              autoFocus
              inputMode="numeric"
              pattern="[0-9]*"
              placeholder="6-digit code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              disabled={submitting}
            />
            <Button type="submit" className="w-full" disabled={submitting || !code.trim()}>
              {submitting ? 'Verifying…' : 'Verify'}
            </Button>
            <Button
              type="button"
              variant="ghost"
              className="w-full"
              onClick={useDifferentEmail}
              disabled={submitting}
            >
              Use a different email
            </Button>
          </form>
        ) : (
          <form onSubmit={requestCode} className="space-y-3">
            <Input
              autoFocus
              type="email"
              placeholder="you@example.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              disabled={submitting}
            />
            <Button
              type="submit"
              className="w-full"
              disabled={submitting || !email.trim()}
            >
              {submitting ? 'Sending…' : 'Send sign-in code'}
            </Button>
          </form>
        )}

        {error && (
          <p className="text-sm text-destructive text-center">{error}</p>
        )}

        <div className="space-y-2">
          <div className="text-xs text-muted-foreground text-center uppercase tracking-wide">
            or
          </div>
          <Button
            type="button"
            variant="outline"
            className="w-full"
            onClick={continueAnonymously}
            disabled={submitting}
          >
            Continue without an account
          </Button>
          <p className="text-xs text-muted-foreground text-center">
            Anonymous sessions are per-device. Sign in with email to invite collaborators.
          </p>
          <Button
            type="button"
            variant="ghost"
            className="w-full"
            onClick={onContinueLocally}
            disabled={submitting}
          >
            Use without sync (local-only)
          </Button>
        </div>
      </div>
    </div>
  )
}

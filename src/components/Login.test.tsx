// @vitest-environment happy-dom
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AuthChangeEvent, Session } from '@supabase/supabase-js'

// Drives the SupabaseLogin bootstrap, which uses onAuthStateChange as the
// single source of truth and seeds the first render from the persisted
// session for an instant offline paint. Covers: offline boot survives a null
// INITIAL_SESSION (the seed must not be wiped), and explicit SIGNED_OUT tears
// the app down.

type AuthCallback = (event: AuthChangeEvent, session: Session | null) => void

const fakeSession = {
  access_token: 'token',
  refresh_token: 'refresh',
  expires_at: 1,
  user: {id: 'user-1'},
} as unknown as Session

const mocks = vi.hoisted(() => ({
  persisted: null as Session | null,
  authCallback: null as AuthCallback | null,
  signOut: vi.fn(),
}))

vi.mock('@/services/supabase.js', () => ({
  hasSupabaseAuthConfig: true,
  supabase: {
    auth: {
      onAuthStateChange: (cb: AuthCallback) => {
        mocks.authCallback = cb
        return {data: {subscription: {unsubscribe: vi.fn()}}}
      },
      signOut: mocks.signOut,
    },
  },
  readPersistedSession: () => mocks.persisted,
  sessionUserToAppUser: (session: Session) => ({id: session.user.id, name: session.user.id}),
}))

vi.mock('@/services/powersync.js', () => ({
  hasRemoteSyncConfig: true,
}))

const emit = (event: AuthChangeEvent, session: Session | null) => {
  act(() => {
    mocks.authCallback?.(event, session)
  })
}

const renderLogin = async () => {
  const {Login} = await import('./Login.tsx')
  render(
    <Login>
      <div>APP CONTENT</div>
    </Login>,
  )
  await act(async () => {})
}

describe('SupabaseLogin bootstrap', () => {
  beforeEach(() => {
    mocks.persisted = fakeSession
    mocks.authCallback = null
    mocks.signOut.mockResolvedValue({error: null})
    window.localStorage.clear()
  })

  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it('paints immediately from the persisted session (offline, no auth event yet)', async () => {
    await renderLogin()
    // No getSession() round-trip and no auth event emitted yet — the seeded
    // session alone renders the app.
    expect(screen.getByText('APP CONTENT')).toBeInTheDocument()
  })

  it('keeps the seeded session when a null INITIAL_SESSION arrives offline', async () => {
    await renderLogin()
    expect(screen.getByText('APP CONTENT')).toBeInTheDocument()

    // auth-js emits this after the offline refresh fails while leaving the
    // session in storage — it must not log us out.
    emit('INITIAL_SESSION', null)

    expect(screen.getByText('APP CONTENT')).toBeInTheDocument()
  })

  describe('signing out', () => {
    const reload = vi.fn()
    beforeEach(() => { vi.stubGlobal('location', {...window.location, reload}) })
    afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

    const signOut = async () => {
      const {Login, useSignOut} = await import('./Login.tsx')
      const Button = () => {
        const run = useSignOut()
        return <button onClick={() => { void run() }}>Sign out</button>
      }
      render(<Login><Button/></Login>)
      await act(async () => { screen.getByText('Sign out').click() })
      await vi.waitFor(() => expect(reload).toHaveBeenCalled())
    }

    it('drops this device\'s session when the server cannot be reached', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      mocks.signOut.mockResolvedValue({error: new Error('offline')})
      await signOut()
      expect(mocks.signOut.mock.calls).toEqual([[], [{scope: 'local'}]])
    })

    it('signs out everywhere, once, when it can', async () => {
      await signOut()
      expect(mocks.signOut.mock.calls).toEqual([[]])
    })
  })

  it('starts a new page for another account, and only for another', async () => {
    const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {})
    await renderLogin()
    emit('SIGNED_OUT', null)
    emit('SIGNED_IN', fakeSession)
    expect(screen.getByText('APP CONTENT')).toBeTruthy()
    expect(reload).not.toHaveBeenCalled()

    emit('SIGNED_OUT', null)
    emit('SIGNED_IN', {...fakeSession, user: {id: 'user-2'}} as unknown as Session)
    expect(reload).toHaveBeenCalledOnce()
    expect(screen.queryByText('APP CONTENT')).toBeNull()
  })

  it('clears the session on an explicit SIGNED_OUT', async () => {
    await renderLogin()
    expect(screen.getByText('APP CONTENT')).toBeInTheDocument()

    emit('SIGNED_OUT', null)

    expect(screen.queryByText('APP CONTENT')).not.toBeInTheDocument()
  })
})

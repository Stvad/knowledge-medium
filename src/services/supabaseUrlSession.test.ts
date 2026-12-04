// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// No sign-in flow in the app delivers a session through the URL (sign-in is a
// typed OTP code), so a link carrying tokens must never replace the stored
// session: that would sign the visitor into whatever account the link's
// author chose.
describe('a session in the URL', () => {
  const storageKey = 'sb-proj-auth-token'
  const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.endsWith('/auth/v1/user')) {
      return new Response(JSON.stringify({id: 'link-author', aud: 'authenticated', role: 'authenticated'}), {
        status: 200,
        headers: {'content-type': 'application/json'},
      })
    }
    return new Response('{}', {status: 404, headers: {'content-type': 'application/json'}})
  })

  beforeEach(() => {
    vi.resetModules()
    vi.stubEnv('VITE_SUPABASE_URL', 'https://proj.supabase.co')
    vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'anon-key')
    vi.stubGlobal('fetch', fetchSpy)
    fetchSpy.mockClear()
    window.localStorage.clear()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    window.localStorage.clear()
    window.history.replaceState({}, '', '/')
  })

  it('is not adopted as the signed-in session', async () => {
    window.history.replaceState(
      {},
      '',
      '/#access_token=planted&refresh_token=planted-refresh&expires_in=3600&token_type=bearer',
    )
    const {supabase} = await import('./supabase.ts')
    await supabase!.auth.initialize()

    expect(window.localStorage.getItem(storageKey)).toBeNull()
    expect((await supabase!.auth.getSession()).data.session).toBeNull()
  })
})

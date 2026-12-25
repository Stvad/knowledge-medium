import type { SupabaseClient } from '@supabase/supabase-js'
import { describe, expect, it, vi } from 'vitest'
import { ATTACHMENTS_BUCKET, BlobPutError, createSupabaseBlobStore, sessionAccessToken } from './blobStore.js'

/** A bucket API over `api`, whose `setHeader` applies to later calls as storage-js's does. */
const bucketOf = <T extends object>(api: T) => {
  const bucket = {
    ...api,
    headers: {'X-Client-Info': 't'} as Record<string, string>,
    setHeader(name: string, value: string) {
      bucket.headers = {...bucket.headers, [name.toLowerCase()]: value}
      return bucket
    },
  }
  return bucket
}

/** A StorageApiError-shaped result error, as supabase-js surfaces it. */
type UploadResult = { error: { status?: number; statusCode?: string; message?: string } | null }
type UploadFn = (path: string, body: unknown, opts: unknown) => Promise<UploadResult>

/** Minimal client exposing just `storage.from(bucket).upload(...)` — put() never
 *  touches anything else. Returns the captured upload spy for assertions. */
const makeStore = (upload: UploadFn, token: string | null = 'tok-123') => {
  const from = vi.fn(() => bucketOf({ upload }))
  const client = { storage: { from } } as unknown as SupabaseClient
  const store = createSupabaseBlobStore({ client, getAccessToken: async () => token })
  return { store, from }
}

const ok = async (): Promise<UploadResult> => ({ error: null })
// Mirror the supabase-js StorageApiError: `.statusCode` is the body `statusCode`
// (numeric string) OR the body `code` (a word), and `.status` is the HTTP status.
// `fail(code)` models the NUMERIC shape (statusCode '403', .status flattened to
// 400; 500 stays 500). `fail(code, httpStatus)` models the SYMBOLIC shape
// (statusCode 'AccessDenied', .status the real code). A statusless error models
// an offline StorageUnknownError.
const fail = (statusCode?: string, httpStatus?: number): UploadFn => async () => ({
  error: {
    status: httpStatus ?? (statusCode == null ? undefined : statusCode === '500' ? 500 : 400),
    statusCode,
    message: `code ${statusCode ?? 'network'}`,
  },
})

/** Await a put expected to reject, returning the typed BlobPutError. */
const putError = async (p: Promise<'written' | 'exists'>): Promise<BlobPutError> => {
  try {
    await p
  } catch (e) {
    if (e instanceof BlobPutError) return e
    throw e
  }
  throw new Error('expected put to reject with a BlobPutError, but it resolved')
}

describe('SupabaseBlobStore.put', () => {
  it('uploads directly to <ws>/<contentKey> in the attachments bucket, first-write-wins', async () => {
    const upload = vi.fn<UploadFn>(ok)
    const bytes = new Uint8Array([1, 2, 3])
    const { store, from } = makeStore(upload)
    await store.put('ws-A', 'deadbeef', bytes)

    expect(from).toHaveBeenCalledWith(ATTACHMENTS_BUCKET)
    expect(upload).toHaveBeenCalledOnce()
    const [path, body, opts] = upload.mock.calls[0]
    expect(path).toBe('ws-A/deadbeef')
    expect(body).toBe(bytes)
    expect(opts).toMatchObject({ upsert: false, contentType: 'application/octet-stream' })
  })

  it('resolves "written" on a fresh 200 upload', async () => {
    await expect(makeStore(ok).store.put('ws', 'k', new Uint8Array())).resolves.toBe('written')
  })

  it('resolves "exists" on a 409 (existing path) as idempotent first-write-wins dedup', async () => {
    // The duplicate's HTTP line is the flattened 400; the '409' is in the body
    // statusCode — so detection must key on statusCode, not the numeric status.
    // 'exists' (not 'written') is what tells the drain to hash-verify before clearing.
    await expect(makeStore(fail('409')).store.put('ws', 'k', new Uint8Array())).resolves.toBe('exists')
  })

  it('treats 403 (not a writer), 404 (no bucket), 413 (too large) as PERMANENT', async () => {
    for (const code of ['403', '404', '413']) {
      const err = await putError(makeStore(fail(code)).store.put('ws', 'k', new Uint8Array()))
      expect(err.permanent, `code ${code} should be permanent`).toBe(true)
      expect(err.status).toBe(Number(code)) // the semantic code, not the flattened 400
    }
  })

  it('treats an expired/invalid JWT (body code 400) as TRANSIENT, not quarantined', async () => {
    // Storage surfaces an expired token as statusCode '400'; it must retry after
    // a session refresh, NOT burn the §9 record to `failed`.
    const err = await putError(makeStore(fail('400')).store.put('ws', 'k', new Uint8Array()))
    expect(err.permanent).toBe(false)
  })

  // The SYMBOLIC error shape (newer storage-api): statusCode is a word, .status
  // is the real HTTP code. Classification must stay correct under it too.
  it('treats symbolic permanent codes (AccessDenied/NoSuchBucket/EntityTooLarge) as PERMANENT', async () => {
    for (const [code, http] of [
      ['AccessDenied', 403],
      ['NoSuchBucket', 404],
      ['EntityTooLarge', 413],
    ] as const) {
      const err = await putError(makeStore(fail(code, http)).store.put('ws', 'k', new Uint8Array()))
      expect(err.permanent, `${code} should be permanent`).toBe(true)
      expect(err.status).toBe(http)
    }
  })

  it('still classifies a symbolic permanent code PERMANENT even if .status is flattened to 400', async () => {
    // Worst case: the word is in statusCode AND the HTTP line is flattened, so
    // only the symbolic-code set can catch it.
    const err = await putError(makeStore(fail('AccessDenied', 400)).store.put('ws', 'k', new Uint8Array()))
    expect(err.permanent).toBe(true)
  })

  it('resolves "exists" on a symbolic duplicate code (ResourceAlreadyExists / KeyAlreadyExists)', async () => {
    for (const code of ['ResourceAlreadyExists', 'KeyAlreadyExists']) {
      await expect(makeStore(fail(code, 409)).store.put('ws', 'k', new Uint8Array())).resolves.toBe('exists')
    }
  })

  it('treats a symbolic auth error (InvalidJWT, real 401) as TRANSIENT', async () => {
    const err = await putError(makeStore(fail('InvalidJWT', 401)).store.put('ws', 'k', new Uint8Array()))
    expect(err.permanent).toBe(false)
  })

  it('treats 401, 5xx, and an unknown/network error as TRANSIENT (retryable)', async () => {
    for (const code of ['401', '500', '503']) {
      const err = await putError(makeStore(fail(code)).store.put('ws', 'k', new Uint8Array()))
      expect(err.permanent, `code ${code} should be transient`).toBe(false)
    }
    // A statusless error (e.g. an offline StorageUnknownError) is transient.
    const networkErr = await putError(makeStore(fail()).store.put('ws', 'k', new Uint8Array()))
    expect(networkErr.permanent).toBe(false)
    expect(networkErr.status).toBeUndefined()
  })

  it('treats an unexpected throw from upload as a transient network error', async () => {
    const upload = vi.fn<UploadFn>(async () => {
      throw new Error('offline')
    })
    const err = await putError(makeStore(upload).store.put('ws', 'k', new Uint8Array()))
    expect(err.permanent).toBe(false)
    expect(err.code).toBe('network')
  })

  it('treats a missing session as transient and never attempts the upload', async () => {
    const upload = vi.fn<UploadFn>(ok)
    const err = await putError(makeStore(upload, null).store.put('ws', 'k', new Uint8Array()))
    expect(err.permanent).toBe(false)
    expect(err.code).toBe('no_session')
    expect(upload).not.toHaveBeenCalled()
  })
})

type DownloadResult = { data: { arrayBuffer(): Promise<ArrayBuffer> } | null; error: unknown }
/** A client exposing `storage.from(bucket).download`, for get() and probe(). */
const makeRwStore = (impl: {
  download?: (path: string) => Promise<DownloadResult>
}) => {
  const download = vi.fn(impl.download ?? (async () => ({ data: null, error: null })))
  const from = vi.fn(() => bucketOf({ download }))
  const client = { storage: { from } } as unknown as SupabaseClient
  const store = createSupabaseBlobStore({ client, getAccessToken: async () => 'tok' })
  return { store, from, download }
}

describe('SupabaseBlobStore.get', () => {
  it('downloads <ws>/<key> from the attachments bucket and returns the bytes', async () => {
    const bytes = new Uint8Array([9, 8, 7])
    const { store, from, download } = makeRwStore({
      download: async () => ({ data: new Blob([bytes]), error: null }),
    })
    expect(await store.get('ws-A', 'deadbeef')).toEqual(bytes)
    expect(from).toHaveBeenCalledWith(ATTACHMENTS_BUCKET)
    expect(download).toHaveBeenCalledWith('ws-A/deadbeef')
  })

  it('throws the storage error when the download is denied/absent', async () => {
    const boom = new Error('denied')
    const { store } = makeRwStore({ download: async () => ({ data: null, error: boom }) })
    await expect(store.get('ws', 'k')).rejects.toBe(boom)
  })

  it('throws on an empty body (no error, no data)', async () => {
    const { store } = makeRwStore({ download: async () => ({ data: null, error: null }) })
    await expect(store.get('ws', 'k')).rejects.toThrow(/empty body/)
  })
})

describe('SupabaseBlobStore.probe (the §9 recovery presence probe)', () => {
  it('returns the bytes when the content path is occupied (→ decode + hash-verify)', async () => {
    const bytes = new Uint8Array([4, 5, 6])
    const { store, download } = makeRwStore({ download: async () => ({ data: new Blob([bytes]), error: null }) })
    expect(await store.probe('ws', 'ck')).toEqual(bytes)
    expect(download).toHaveBeenCalledWith('ws/ck')
  })

  it('returns null on a DEFINITIVE 404 (numeric statusCode shape) — the path is free to re-drive', async () => {
    // supabase flattens the HTTP line to 400 and puts the semantic code in statusCode.
    const { store } = makeRwStore({
      download: async () => ({ data: null, error: { status: 400, statusCode: '404', message: 'Object not found' } }),
    })
    expect(await store.probe('ws', 'ck')).toBeNull()
  })

  it('returns null on a symbolic not-found code (NoSuchKey / real 404)', async () => {
    for (const [statusCode, status] of [['NoSuchKey', 404], ['NotFound', 404]] as const) {
      const { store } = makeRwStore({ download: async () => ({ data: null, error: { status, statusCode } }) })
      expect(await store.probe('ws', 'ck')).toBeNull()
    }
  })

  it('THROWS on an ambiguous error (offline / 5xx / denied) so recovery defers, never re-drives', async () => {
    for (const error of [
      { status: 503, statusCode: '503', message: '5xx' }, // server down
      { status: 403, statusCode: 'AccessDenied' }, // a genuine 403 defers (a denied READ is 404-shaped — see probe doc)
      { message: 'network' }, // statusless offline error
    ]) {
      const { store } = makeRwStore({ download: async () => ({ data: null, error }) })
      await expect(store.probe('ws', 'ck')).rejects.toBe(error)
    }
  })

  it('treats no-error + no-body as absent (null), not a throw', async () => {
    const { store } = makeRwStore({ download: async () => ({ data: null, error: null }) })
    expect(await store.probe('ws', 'ck')).toBeNull()
  })
})

describe('SupabaseBlobStore.delete', () => {
  /** The bucket API's own url and authed fetch, which delete() rides. */
  const makeDeleteStore = (status: number, body: string | null = null) => {
    const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => new Response(body, {status}))
    const remove = vi.fn()
    const from = vi.fn(() => bucketOf({url: 'https://x.supabase.co/storage/v1', fetch, remove}))
    const client = {storage: {from}} as unknown as SupabaseClient
    return {store: createSupabaseBlobStore({client, getAccessToken: async () => 'tok'}), fetch, remove}
  }

  it('deletes one object through the single-object route, never the bulk remove', async () => {
    const {store, fetch, remove} = makeDeleteStore(200)
    await expect(store.delete('ws-A', 'dir/dead beef', undefined)).resolves.toBeUndefined()
    expect(fetch).toHaveBeenCalledWith('https://x.supabase.co/storage/v1/object/attachments/ws-A/dir/dead%20beef', {
      method: 'DELETE',
      headers: {'X-Client-Info': 't', authorization: 'Bearer tok'},
    })
    expect(remove).not.toHaveBeenCalled()
  })

  it('aborts the request itself with the signal, so a stopped delete is never sent late', async () => {
    const {store, fetch} = makeDeleteStore(200)
    fetch.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      const abort = () => reject(init.signal?.reason)
      if (init.signal?.aborted) abort()
      else init.signal?.addEventListener('abort', abort)
    }))
    const stop = new AbortController()

    const deleting = store.delete('ws', 'k', stop.signal)
    let settled = false
    void deleting.catch(() => {}).finally(() => { settled = true })
    stop.abort(new DOMException('stopped', 'AbortError'))

    await vi.waitFor(() => expect(settled).toBe(true))
    await expect(deleting).rejects.toThrow('stopped')
  })

  it('throws unless Storage confirms the delete, naming the code its body gives', async () => {
    for (const status of [404, 403, 500]) {
      const {store} = makeDeleteStore(status)
      await expect(store.delete('ws', 'k', undefined)).rejects.toThrow(`(${status})`)
    }
    await expect(makeDeleteStore(400, 'null').store.delete('ws', 'k', undefined)).rejects.toThrow('blob delete failed (400) for ws/k')
    // Storage's shape for an absent object; a denial differs only in the code.
    const {store} = makeDeleteStore(400, JSON.stringify({statusCode: '404', error: 'not_found', code: 'NoSuchKey'}))
    await expect(store.delete('ws', 'k', undefined)).rejects.toThrow('blob delete failed (400 NoSuchKey) for ws/k')
  })
})

describe('a store bound to one account', () => {
  const requests: [string, (store: ReturnType<typeof createSupabaseBlobStore>) => Promise<unknown>][] = [
    ['put', store => store.put('ws', 'k', new Uint8Array())],
    ['get', store => store.get('ws', 'k')],
    ['probe', store => store.probe('ws', 'k')],
    ['delete', store => store.delete('ws', 'k', undefined)],
  ]
  /** A browser signed in as `signedIn`; records the token each request carried. */
  const setup = (signedIn: string) => {
    const sent: (string | undefined)[] = []
    const from = () => {
      const send = <T,>(result: T) => async () => { sent.push(bucket.headers.authorization); return result }
      const bucket = bucketOf({
        url: 'https://x.supabase.co/storage/v1',
        upload: send({error: null}),
        download: send({data: new Blob([]), error: null}),
        fetch: send(new Response(null, {status: 200})),
      })
      return bucket
    }
    const client = {
      auth: {getSession: async () => ({data: {session: {user: {id: signedIn}, access_token: `token-${signedIn}`}}})},
      storage: {from},
    } as unknown as SupabaseClient
    return {store: createSupabaseBlobStore({client, getAccessToken: () => sessionAccessToken(client, 'user-a')}), sent}
  }

  it.each(requests)('sends %s under that account, and nothing once another is signed in', async (_name, run) => {
    const own = setup('user-a')
    await run(own.store)
    expect(own.sent).toEqual(['Bearer token-user-a'])

    const switched = setup('user-b')
    // Transient: a permanent error would give the upload up for good.
    await expect(run(switched.store)).rejects.toMatchObject({code: 'no_session', permanent: false})
    expect(switched.sent).toEqual([])
  })
})

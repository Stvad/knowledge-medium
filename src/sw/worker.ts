/**
 * The service worker's orchestration — ledger I/O, install precache, activate
 * GC, and fetch routing — as a factory parameterized by its globals
 * (`caches` / `fetch` / origin) instead of reaching for `self`. The worker
 * entry (src/sw/sw.ts) constructs one of these with the real globals + injected
 * build config and wires it to the SW events; tests construct one with an
 * in-memory CacheStorage and a stub fetch and drive install/activate/fetch
 * directly. Keeping this file free of `self` / ServiceWorkerGlobalScope is what
 * makes it importable + unit-testable outside a worker.
 *
 * The versioning model this implements is documented in the sw.ts header.
 */
import {contentDigest, isCacheableAsset, type PrecacheManifest} from './assets'
// Relative, not `@/`: the SW is built by vite.sw.config.ts, which has no alias.
import {SQLITE_JOURNAL_SUFFIXES, WRITE_AHEAD_SIDECAR_SUFFIXES} from '../data/dbFileSiblings'
import {
  computeExpiredIds,
  computeKeepIds,
  computeReapableCaches,
  type LedgerEntry,
  normalizeLedger,
  type ScopeLedger,
} from './ledger'
import { bootKey, bootKeyPrefix, type BootEntry, type BootStore } from './bootStore'
import {isForeignPreviewRequest, PREVIEW_SUBTREE} from './preview'
import {
  SERVICE_WORKER_META_CACHE,
  previewDatabaseRecordInfo,
} from './previewDatabases'

const CACHE_PREFIX = 'km-'
const VENDOR_HOSTS = new Set(['esm.sh'])
interface PreviewDatabaseRecord {
  scopeUrl: string
  recordUrl: string
  name: string
  updatedAt: number | undefined
}

export interface SwConfig {
  /** Per-deploy id namespacing this generation's caches (injected at build). */
  buildId: string
  /** self.registration.scope as a URL — the base every path resolves against. */
  scopeURL: URL
  /** How many generations to retain on activate (current + previous). */
  keepGenerations: number
  /**
   * How long a PR-preview scope may sit untouched before its leaked generation
   * caches are reaped from the shared origin (never applies to production).
   */
  staleScopeMs: number
  /**
   * A preview scope that's actively USED (not just deployed) refreshes its own
   * ledger timestamp at most this often, so a long-lived preview that hasn't
   * redeployed isn't mistaken for abandoned and reaped. Must be well under
   * staleScopeMs. Ignored for production (never reaped).
   */
  touchIntervalMs: number
  /** The HTML shell + icons (build-injected), fetched into the shell cache. */
  precacheShell: PrecacheManifest
  /** First-paint assets (build-injected), the offline-boot-critical set. */
  precacheAssets: PrecacheManifest
  /** The rest of the emitted graph (build-injected) — everything minus first-paint. */
  precacheRestAssets: PrecacheManifest
}

export interface SwEnv {
  caches: CacheStorage
  fetch: typeof fetch
  /** self.location.origin — for the same-origin check. */
  origin: string
  /** Injected clock (Date.now) — stamps ledger writes / drives the stale sweep. */
  now: () => number
  /** navigator.storage, injected so OPFS cleanup stays testable. */
  storage?: {
    getDirectory?: () => Promise<{
      removeEntry: (name: string) => Promise<void>
    }>
  }
  /** Boot-timeline probe (sw.ts BOOT_MARKS): stamps a named point once. */
  mark?: (name: string) => void
  /** IndexedDB copy of the boot set, answered before Cache Storage is touched
   *  (see bootStore.ts). Absent → every request goes cache-first as before. */
  bootStore?: BootStore
  /** indexedDB, injected so legacy IndexedDB-backed database cleanup is testable. */
  indexedDB?: {
    databases?: () => Promise<Array<{name?: string | null}>>
    deleteDatabase?: (name: string) => IDBOpenDBRequest
  }
}

export const createServiceWorker = (config: SwConfig, env: SwEnv) => {
  const {buildId, scopeURL, keepGenerations} = config
  const {caches, fetch, now} = env

  const SHELL_CACHE = `${CACHE_PREFIX}shell-${buildId}`
  const ASSET_CACHE = `${CACHE_PREFIX}assets-${buildId}`
  const VENDOR_CACHE = `${CACHE_PREFIX}vendor`
  const META_CACHE = SERVICE_WORKER_META_CACHE

  const toScopeUrl = (p: string) => new URL(p, scopeURL).toString()
  const resolveManifest = (manifest: PrecacheManifest): Array<readonly [url: string, digest: string]> =>
    Object.entries(manifest).map(([path, digest]) => [toScopeUrl(path), digest] as const)
  const SHELL_ENTRIES = resolveManifest(config.precacheShell)
  const PRECACHE_ENTRIES = resolveManifest(config.precacheAssets)
  const PRECACHE_REST_ENTRIES = resolveManifest(config.precacheRestAssets)
  const PRECACHE_ASSETS = PRECACHE_ENTRIES.map(([url]) => url)
  const SHELL_URL = toScopeUrl('./index.html')
  // What a cold launch needs before first paint, by the cache install fills:
  // the shell and the first-paint assets. Served from the boot store when
  // present.
  const BOOT_SET: ReadonlyArray<readonly [cacheName: string, urls: readonly string[]]> = [
    [SHELL_CACHE, [SHELL_URL]],
    [ASSET_CACHE, PRECACHE_ASSETS],
  ]
  const BOOT_URLS = new Set<string>(BOOT_SET.flatMap(([, urls]) => urls))

  // Everything a generation occupies: its two caches and its boot-store entries.
  const deleteGeneration = (id: string) => [
    caches.delete(`${CACHE_PREFIX}shell-${id}`),
    caches.delete(`${CACHE_PREFIX}assets-${id}`),
    env.bootStore?.deletePrefix(bootKeyPrefix(id)).catch(() => undefined),
  ]

  // A production/root SW's scope (…/knowledge-medium/) is a PREFIX of every
  // PR-preview path; see src/sw/preview.ts for why a SW refuses to serve/cache
  // a preview subtree it doesn't own.
  const OWN_SCOPE_IS_PREVIEW = PREVIEW_SUBTREE.test(scopeURL.pathname)

  // --- generation ledger ----------------------------------------------------
  // An install-ordered list of BUILD_IDs (newest last), stored as a JSON
  // Response under a synthetic per-scope key in the shared META_CACHE. Retention
  // math is the pure computeKeepIds / computeExpiredIds in ./ledger.
  const LEDGER_BASENAME = '__km_generations__'
  const LEDGER_KEY = toScopeUrl(`./${LEDGER_BASENAME}`)

  const readLedgerEntry = async (): Promise<LedgerEntry> => {
    try {
      const cache = await caches.open(META_CACHE)
      const res = await cache.match(LEDGER_KEY)
      if (!res) return {ids: [], updatedAt: undefined}
      return normalizeLedger(await res.json())
    } catch {
      return {ids: [], updatedAt: undefined}
    }
  }

  const readLedger = async (): Promise<string[]> => (await readLedgerEntry()).ids

  // Stamp every write with the current time. updatedAt is what the cross-scope
  // sweep reads to tell an ABANDONED preview (SW stopped running after merge) from
  // a live one — and it's refreshed on this scope's install/activate, so the
  // current scope's own ledger always looks fresh and is never self-reaped.
  const writeLedgerEntry = async (entry: LedgerEntry): Promise<void> => {
    const cache = await caches.open(META_CACHE)
    const nextEntry: LedgerEntry = {...entry, updatedAt: now()}
    await cache.put(
      LEDGER_KEY,
      new Response(JSON.stringify(nextEntry), {headers: {'content-type': 'application/json'}}),
    )
  }

  let ledgerMutationChain: Promise<void> = Promise.resolve()
  const mutateLedgerEntry = async (
    mutate: (entry: LedgerEntry) => LedgerEntry | Promise<LedgerEntry>,
  ): Promise<void> => {
    const run = ledgerMutationChain.then(async () => {
      const entry = await readLedgerEntry()
      await writeLedgerEntry(await mutate(entry))
    })
    ledgerMutationChain = run.catch(() => {})
    await run
  }

  const recordGeneration = async (id: string): Promise<void> => {
    await mutateLedgerEntry((entry) => {
      const ids = entry.ids.filter((x) => x !== id)
      ids.push(id)
      return {...entry, ids}
    })
  }

  const forgetGeneration = async (id: string): Promise<void> => {
    await mutateLedgerEntry((entry) => ({...entry, ids: entry.ids.filter((x) => x !== id)}))
  }

  const writeLedger = async (ids: string[]): Promise<void> => {
    await mutateLedgerEntry((entry) => ({...entry, ids}))
  }

  const trimLedger = async (): Promise<void> => {
    await mutateLedgerEntry((entry) => ({
      ...entry,
      ids: computeKeepIds(entry.ids, keepGenerations),
    }))
  }

  // Touch-on-use: the cross-scope sweep reaps a preview whose ledger `updatedAt`
  // is older than staleScopeMs, but install/activate (deploys) are the only
  // writers — an actively-used preview that simply hasn't REDEPLOYED in 14 days
  // would be misread as abandoned and have its live caches reaped. So a preview
  // scope re-stamps its OWN ledger on use (any fetch its SW handles is proof a
  // controlled tab is alive), throttled to touchIntervalMs via an in-memory
  // guard so it's ~one write per interval of activity, not one per request.
  // Production never touches (it's never reaped). The write must not delay the
  // response, but it IS tied to the fetch event via waitUntil (see below) so the
  // browser can't terminate the worker mid-write; a failure just retries next
  // interval.
  let lastTouchAt = 0
  const maybeTouchOwnLedger = (waitUntil?: (p: Promise<unknown>) => void): void => {
    if (!OWN_SCOPE_IS_PREVIEW) return
    const t = now()
    if (t - lastTouchAt <= config.touchIntervalMs) return
    lastTouchAt = t // set optimistically so concurrent fetches don't pile on writes
    const touch = (async () => {
      try {
        await mutateLedgerEntry((entry) => entry)
      } catch {
        // best-effort — a missed touch just means the next fetch after the
        // interval tries again; worst case the sweep reaps a genuinely idle scope.
      }
    })()
    // Hand the write to event.waitUntil so it's tied to the fetch event's
    // lifetime: a quick cache-hit response can settle in microseconds, and a
    // DETACHED write (`void touch`) lets the browser kill the worker before the
    // `cache.put` lands — silently dropping the heartbeat that keeps a live
    // preview from being reaped. `waitUntil` keeps the worker alive until the
    // write finishes. Detached fallback keeps the factory usable off a
    // FetchEvent (tests / non-event callers).
    if (waitUntil) waitUntil(touch)
    else void touch
  }

  const install = async (): Promise<void> => {
    try {
      await precache()
    } catch (err) {
      // Throwing fails the install, so the browser discards this worker and the
      // previous generation keeps serving; the next update check installs
      // whichever build is live then (on a first visit there is no previous
      // one: the registration goes too, and the next page load registers
      // again). Our half-filled caches and the ledger slot precache() recorded
      // go too, so no later activate keeps them in place of a generation an
      // open tab still reads. The build id is content-derived, so this is never
      // a generation an earlier install filled.
      await Promise.allSettled(deleteGeneration(buildId))
      await forgetGeneration(buildId).catch(() => {})
      throw err
    }
  }

  const precache = async (): Promise<void> => {
    // Record this generation up front so its cache stays ledger-tracked (and
    // therefore GC-eligible) even if the heavy precache below is interrupted.
    // An interrupted install then leaves at worst a PHANTOM id that ages out of
    // the keep-window like any other and gets swept — never an UNTRACKED
    // km-assets-<id> the scoped GC can't reach (which recording-at-the-end
    // would strand permanently on the shared origin). The keep-window cost of a
    // phantom is bounded and self-clearing; a cleaner fix (provisional ledger
    // entries that don't consume a keep slot) is a possible follow-up.
    await recordGeneration(buildId)
    const [shell, assets] = await Promise.all([
      caches.open(SHELL_CACHE),
      caches.open(ASSET_CACHE),
    ])
    // Cache mode: the shell → 'reload' (always fresh HTML/icons). Both asset
    // lists → 'no-cache', a CONDITIONAL revalidate against the origin. The
    // unhashed URLs are served by Pages with max-age=600 + a content ETag, so
    // the browser HTTP cache can hold a PRIOR generation's bytes within that
    // window: 'default' would copy those stale bytes into this generation
    // (persistently poisoning it — the cross-generation export-skew this whole
    // precache exists to kill); 'reload' would re-download every asset every
    // deploy. 'no-cache' revalidates — a stale entry's ETag mismatches → 200
    // with current bytes; an unchanged asset → 304 → warm HTTP-cache bytes are
    // reused (so a redeploy doesn't re-download unchanged files).
    // Per-URL failures (network error, 404, a body that breaks off, a
    // `cache.put` quota rejection) are swallowed so one can't strand install.
    // Caveat: the cache is self-contained only if the precache SUCCEEDS — a
    // swallowed failure leaves a hole, and `assetCacheFirst`'s network fallback
    // then grafts the newest deploy's bytes on that miss (self-healing only
    // while this IS the newest deploy; a per-generation guard to refuse
    // cross-gen bytes is a follow-up). The one failure NOT swallowed is bytes
    // that aren't this build's (see the sw.ts header).
    const fetchInto = async (cache: Cache, url: string, digest: string, mode: RequestCache): Promise<void> => {
      const res = await fetch(new Request(url, {cache: mode})).catch(() => null)
      if (!res || !res.ok) return
      const body = await res.clone().arrayBuffer().catch(() => null)
      if (!body) return
      if (await contentDigest(body) !== digest) {
        throw new Error(`[sw] ${url} differs from build ${buildId}'s copy; another deploy is being served`)
      }
      await cache.put(url, res).catch(() => {})
    }
    // The rest list is the full module graph, so fan every fetch through a
    // bounded pool instead of opening that many connections at once. A failure
    // stops the pool taking new URLs; Promise.all still waits for the ones in
    // flight, so nothing is put after install's cleanup.
    const runPooled = async (
      entries: ReadonlyArray<readonly [url: string, digest: string]>,
      limit: number,
      task: (url: string, digest: string) => Promise<void>,
    ) => {
      let next = 0
      let failure: {err: unknown} | undefined
      const worker = async () => {
        while (!failure && next < entries.length) {
          const [url, digest] = entries[next++]
          try {
            await task(url, digest)
          } catch (err) {
            failure ??= {err}
          }
        }
      }
      await Promise.all(Array.from({length: Math.min(limit, entries.length)}, worker))
      if (failure) throw failure.err
    }
    // ALWAYS precache the whole graph so the current generation is fully
    // offline-capable — we never skip it for storage (footprint is bounded by
    // keepGenerations and reclaimed by the activate GC, not by dropping offline
    // coverage). First-paint first: it's the offline-boot-critical set, so it
    // lands before the lazy tail.
    await runPooled(SHELL_ENTRIES, SHELL_ENTRIES.length, (u, d) => fetchInto(shell, u, d, 'reload'))
    await runPooled(PRECACHE_ENTRIES, 16, (u, d) => fetchInto(assets, u, d, 'no-cache'))
    // Seed before the rest pass: the boot set is ~7 MB of bodies held in
    // memory for one write, and install's memory peaks after the full graph.
    await seedBootStore()
    await runPooled(PRECACHE_REST_ENTRIES, 16, (u, d) => fetchInto(assets, u, d, 'no-cache'))
  }

  // Copy the boot set out of the just-filled caches, one transaction per
  // source cache so no more than one cache's bodies are in memory at once.
  // Best effort: a hole here means that URL boots cache-first, exactly as
  // before the store existed.
  const seedBootStore = async (): Promise<void> => {
    const store = env.bootStore
    if (!store) return
    try {
      for (const [cacheName, urls] of BOOT_SET) {
        const cache = await caches.open(cacheName)
        const entries: Array<readonly [string, BootEntry]> = []
        for (const url of urls) {
          const cached = await cache.match(url)
          if (!cached) continue
          entries.push([bootKey(buildId, url), {
            status: cached.status,
            contentType: cached.headers.get('content-type') ?? 'application/octet-stream',
            body: await cached.arrayBuffer(),
          }])
        }
        await store.putAll(entries)
      }
    } catch {
      // Cache-first still serves every URL; the store is only the fast path.
    }
  }

  const bootStoreFirst = async (url: string, fallback: () => Promise<Response>): Promise<Response> => {
    const store = env.bootStore
    if (store && BOOT_URLS.has(url)) {
      try {
        const entry = await store.get(bootKey(buildId, url))
        if (entry) {
          env.mark?.('bootStoreHitAt')
          return new Response(entry.body, {status: entry.status, headers: {'content-type': entry.contentType}})
        }
      } catch {
        // fall through to the caches
      }
    }
    return fallback()
  }

  const activate = async (): Promise<void> => {
    const ledger = await readLedger()
    const keepIds = new Set(computeKeepIds(ledger, keepGenerations))

    // Delete only THIS deploy's own now-expired generations. Cache Storage is
    // per-ORIGIN, so caches.keys() also lists the production deploy's caches
    // and every sibling PR preview's — all sharing the km- prefix, all live
    // (production + previews are served from the same origin). Blanket-deleting
    // km-* not in a keep-set would wipe THEIR caches. We instead map only OUR
    // expired ledger ids to cache names. That targets exactly our own — never a
    // sibling's — because a build id starts with the built commit's sha, and a preview's
    // HEAD carries the PR's own commits, so no two live scopes ever build the
    // same commit (the one case they'd match, a fast-forward merge, tears the
    // preview down). If build-id derivation ever changed to allow collisions,
    // this path would need the same cross-scope shared-id guard the preview
    // sweep already applies (computeReapableCaches's keptIds). The current
    // build's id is the last ledger entry (recorded on install) so it's never
    // expired; an unreadable/empty ledger yields no deletions (safe);
    // vendor/meta and this build's caches are simply never named here.
    const expiredIds = computeExpiredIds(ledger, keepGenerations)
    // Free space FIRST, then trim the ledger. The ledger write is a
    // `cache.put`, which throws `QuotaExceededError` exactly when the origin
    // is full — i.e. the moment GC matters most. Doing it before the deletes
    // (the old order) let that throw abort activate and skip the deletes, so
    // no space was ever reclaimed. Deletes don't depend on the trimmed ledger
    // (expiredIds comes from the original), and a failed ledger trim is benign
    // (a few stale ids that the next activate re-trims), so guard it.
    await Promise.all(expiredIds.flatMap(deleteGeneration))
    if (ledger.length > keepIds.size) {
      try {
        await trimLedger()
      } catch {
        // benign — the ledger keeps a few extra ids; next activate re-trims.
      }
    }
    // Then reclaim OTHER scopes' leaked preview caches (best-effort — a sweep
    // failure must never break activation).
    try {
      await sweepStalePreviewGenerations()
    } catch {
      // benign — leaked previews just persist to the next activate.
    }
    // NB: intentionally no clients.claim() — see the sw.ts header. Taking over
    // already-open pages is exactly what would let a new chunk land in an old
    // page mid-session.
  }

  // Cache Storage is shared per-ORIGIN, so a client accumulates the caches of
  // every PR preview it ever opened. Production's activate GC only ever names
  // its OWN generations (by ledger id), and a merged preview's SW never runs
  // again to clean up after itself — so those preview caches (shell + assets +
  // ledger entry) leak on the origin forever. This sweep, run from any active
  // SW, reclaims them: it reads every scope's ledger out of the shared meta
  // cache and deletes the caches of preview scopes untouched for staleScopeMs.
  // computeReapableCaches enforces the safety rails (preview-only — production
  // is structurally unreapable; timestamped-and-stale only; never a cache a
  // surviving scope still references). See src/sw/ledger.ts.
  //
  // Best-effort + snapshot-based: it reads a snapshot of ledgers/database records
  // and deletes anything that is already stale in that snapshot. Preview-local
  // data is disposable, so a preview opened concurrently with this sweep can lose
  // its stale local DB; the next preview load will recreate local state.
  const sweepStalePreviewGenerations = async (): Promise<void> => {
    const meta = await caches.open(META_CACHE)
    const ledgers: ScopeLedger[] = []
    const databaseRecords: PreviewDatabaseRecord[] = []
    for (const req of await meta.keys()) {
      // Only <scope>/__km_generations__ keys are scope ledgers. META_CACHE holds
      // database-name records too, but guard structurally so any other future
      // entry under a /pr-preview/ path can never be misread as a reapable scope.
      if (req.url.endsWith(`/${LEDGER_BASENAME}`)) {
        const res = await meta.match(req)
        if (!res) continue
        const raw: unknown = await res.json().catch(() => null)
        const {ids, updatedAt} = normalizeLedger(raw)
        ledgers.push({scopeUrl: req.url, ids, updatedAt})
        continue
      }

      const recordInfo = previewDatabaseRecordInfo(req.url, LEDGER_BASENAME)
      if (recordInfo) {
        const res = await meta.match(req)
        const raw: unknown = res ? await res.json().catch(() => null) : null
        databaseRecords.push({
          ...recordInfo,
          recordUrl: req.url,
          updatedAt: databaseRecordUpdatedAt(raw),
        })
      }
    }
    const sweepNow = now()
    const plan = computeReapableCaches({
      ledgers,
      now: sweepNow,
      staleMs: config.staleScopeMs,
      selfScopeUrl: LEDGER_KEY,
    })
    await Promise.all([
      sweepStalePreviewDatabases(meta, {
        ledgerScopeUrls: plan.ledgerScopeUrls,
        knownLedgerScopeUrls: ledgers.map(({scopeUrl}) => scopeUrl),
        databaseRecords,
        sweepNow,
        staleMs: config.staleScopeMs,
      }),
      // Caches and boot-store entries alike: the store is one per-origin
      // database shared by every scope, and a merged preview's worker never
      // runs again to reap its own.
      ...plan.reapIds.flatMap(deleteGeneration),
      ...plan.ledgerScopeUrls.map((url) => meta.delete(url)),
    ])
  }

  const databaseRecordUpdatedAt = (raw: unknown): number | undefined => {
    if (!raw || typeof raw !== 'object') return undefined
    const {updatedAt} = raw as {updatedAt?: unknown}
    return typeof updatedAt === 'number' ? updatedAt : undefined
  }

  const previewIdForScopeUrl = (scopeUrl: string): string | null => {
    try {
      return new URL(scopeUrl).pathname.match(/\/pr-preview\/(pr-[^/]+)\//)?.[1] ?? null
    } catch {
      return null
    }
  }

  const isDatabaseNameForPreviewScope = (databaseName: string, scopeUrl: string): boolean => {
    const previewId = previewIdForScopeUrl(scopeUrl)
    if (!previewId) return false
    const escapedPreviewId = previewId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`^kmp-v\\d+~${escapedPreviewId}~[A-Za-z0-9_-]*\\.db$`).test(databaseName)
  }

  const databaseRecordsToSweep = (
    ledgerScopeUrls: string[],
    knownLedgerScopeUrls: string[],
    databaseRecords: PreviewDatabaseRecord[],
    sweepNow: number,
    staleMs: number,
  ): PreviewDatabaseRecord[] => {
    const reapedScopes = new Set(ledgerScopeUrls)
    const knownScopes = new Set(knownLedgerScopeUrls)
    const records: PreviewDatabaseRecord[] = []
    const seen = new Set<string>()
    for (const record of databaseRecords) {
      const staleRecord =
        typeof record.updatedAt === 'number' && sweepNow - record.updatedAt > staleMs
      const orphanedStaleRecord = staleRecord && !knownScopes.has(record.scopeUrl)
      if (!reapedScopes.has(record.scopeUrl) && !orphanedStaleRecord) continue
      if (!isDatabaseNameForPreviewScope(record.name, record.scopeUrl)) continue
      const key = `${record.scopeUrl}\n${record.name}`
      if (seen.has(key)) continue
      seen.add(key)
      records.push(record)
    }
    return records
  }

  const sweepStalePreviewDatabases = async (
    meta: Cache,
    {
      ledgerScopeUrls,
      knownLedgerScopeUrls,
      databaseRecords,
      sweepNow,
      staleMs,
    }: {
      ledgerScopeUrls: string[]
      knownLedgerScopeUrls: string[]
      databaseRecords: PreviewDatabaseRecord[]
      sweepNow: number
      staleMs: number
    },
  ): Promise<void> => {
    const databases = databaseRecordsToSweep(
      ledgerScopeUrls,
      knownLedgerScopeUrls,
      databaseRecords,
      sweepNow,
      staleMs,
    )
    await Promise.all(
      databases.map(async ({name, recordUrl}) => {
        try {
          await deleteOpfsSqliteDatabase(name)
          await deleteIndexedDatabase(name).catch(() => {})
        } catch {
          // Keep the database record as the retry marker; generation caches and
          // the stale ledger can still be reaped independently.
          return
        }
        await meta.delete(recordUrl).catch(() => false)
      }),
    )
  }

  const deleteOpfsSqliteDatabase = async (
    databaseName: string,
  ): Promise<void> => {
    if (typeof env.storage?.getDirectory !== 'function') return
    const root = await env.storage.getDirectory()
    // Same ordering as `deleteLocalSqliteDb`: SQLite's journals before the main
    // file, because beside a fresh database of this name they get replayed onto
    // it — and the write-ahead pair after it, because deleting a log while its
    // `.db` survives strips committed frames from a database this sweep may
    // then fail to remove.
    const journalResults = await Promise.allSettled(
      SQLITE_JOURNAL_SUFFIXES.map((suffix) => removeOpfsEntryIfExists(root, databaseName + suffix)),
    )
    const journalFailure = journalResults.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    )
    if (journalFailure) throw journalFailure.reason
    await removeOpfsEntryIfExists(root, databaseName)
    await Promise.allSettled(
      WRITE_AHEAD_SIDECAR_SUFFIXES.map((suffix) => removeOpfsEntryIfExists(root, databaseName + suffix)),
    )
  }

  const removeOpfsEntryIfExists = async (
    root: {removeEntry: (name: string) => Promise<void>},
    name: string,
  ): Promise<void> => {
    try {
      await root.removeEntry(name)
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'NotFoundError')) throw err
    }
  }

  const deleteIndexedDatabase = async (databaseName: string): Promise<void> => {
    const idb = env.indexedDB
    if (typeof idb?.deleteDatabase !== 'function') return
    if (typeof idb.databases === 'function') {
      const existing = await idb.databases().catch(() => null)
      if (existing && !existing.some((db) => db.name === databaseName)) return
    }
    await new Promise<void>((resolve, reject) => {
      const request = idb.deleteDatabase!(databaseName)
      let settled = false
      const settle = (fn: () => void) => {
        if (settled) return
        settled = true
        fn()
      }
      request.onsuccess = () => settle(resolve)
      request.onerror = () => settle(() => reject(request.error))
      request.onblocked = () => settle(() =>
        reject(new Error(`IndexedDB delete blocked for ${databaseName}`)),
      )
    })
  }

  const isNavigationRequest = (request: Request): boolean =>
    request.mode === 'navigate' ||
    (request.method === 'GET' && (request.headers.get('accept')?.includes('text/html') ?? false))

  const isSameOrigin = (url: URL): boolean => url.origin === env.origin

  const isVendor = (url: URL): boolean => VENDOR_HOSTS.has(url.hostname)

  // Cache-first for the SPA shell, PINNED to this generation. `install` precaches
  // ./index.html into this generation's shell cache (fetched fresh via 'reload'),
  // so a controlled navigation boots the shell from the SAME generation as the
  // assets it then loads cache-first — no new-HTML-over-old-assets skew on the
  // load right after a deploy, and no failed network round-trip when offline. We
  // read (and, only on a COLD miss, write) a single canonical key so the many
  // navigation URLs (deep links, query-strings, hash routes) share one entry.
  //
  // We deliberately do NOT overwrite a shell that's already present: a
  // generation's cache stays immutable after install (like its assets), so an
  // old-gen tab can never get a new build's HTML grafted over its old assets.
  // A new deploy is applied on the NEXT reload (once the freshly-installed worker
  // controls) — never mid-generation; the app.checkForUpdates action and the
  // 30-min update poll surface that a new build exists so the user can reload.
  const shellCacheFirst = async (request: Request, shellURL: string): Promise<Response> => {
    const cache = await caches.open(SHELL_CACHE)
    env.mark?.('shellCacheOpenedAt')
    const cached = await cache.match(shellURL)
    env.mark?.('shellCacheMatchedAt')
    if (cached) return cached
    // Cold miss (install's shell precache didn't land): fetch and seed this
    // generation's shell for next time. Offline with nothing cached rejects —
    // there's no shell to show, the same terminal outcome as before.
    const fresh = await fetch(request)
    if (fresh && fresh.ok) cache.put(shellURL, fresh.clone()).catch(() => {})
    return fresh
  }

  // Cache-first within THIS generation's caches, no revalidation. The
  // generation's assets are immutable, so a HIT is always correct and skew-free.
  // We check the shell cache too (icons/manifest land there at install) — both
  // belong to this generation. Since `install` precaches the WHOLE graph, a miss
  // should only happen when precache didn't complete (flaky net / storage
  // yield). The network fallback below then serves the NEWEST deploy's bytes,
  // which grafts a foreign generation onto an old page — correct only while this
  // IS the newest deploy. Closing that (a fallback that refuses cross-generation
  // bytes) needs a per-generation guard and is a follow-up.
  const assetCacheFirst = async (request: Request): Promise<Response> => {
    const assets = await caches.open(ASSET_CACHE)
    const cached =
      (await assets.match(request)) || (await (await caches.open(SHELL_CACHE)).match(request))
    if (cached) return cached
    try {
      const fresh = await fetch(request)
      if (fresh && fresh.ok) assets.put(request, fresh.clone()).catch(() => {})
      return fresh
    } catch {
      return Response.error()
    }
  }

  const cacheFirst = async (request: Request, cacheName: string): Promise<Response> => {
    const cache = await caches.open(cacheName)
    const cached = await cache.match(request)
    if (cached) return cached
    try {
      const fresh = await fetch(request)
      if (fresh && fresh.ok) cache.put(request, fresh.clone()).catch(() => {})
      return fresh
    } catch {
      return Response.error()
    }
  }

  /**
   * Route a GET request. Returns a Response promise for the entry to
   * `respondWith`, or undefined to NOT intercept (let the browser handle it —
   * non-GET, non-http(s), foreign preview subtree, and same-origin non-assets
   * like version.json that must stay fresh).
   */
  const handleFetch = (
    request: Request,
    waitUntil?: (p: Promise<unknown>) => void,
  ): Promise<Response> | undefined => {
    if (request.method !== 'GET') return undefined
    const url = new URL(request.url)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined

    // Any GET this SW handles means a tab it controls is alive — keep this
    // (preview) scope's ledger fresh so the sweep doesn't reap a live preview.
    // Thread the event's waitUntil so the async ledger write is tied to the
    // fetch event lifetime (see maybeTouchOwnLedger).
    maybeTouchOwnLedger(waitUntil)

    // Never let production's broad-scope SW touch a nested preview deploy's
    // requests — let them fall through to the network (the preview's own SW owns
    // them once active).
    if (isForeignPreviewRequest(OWN_SCOPE_IS_PREVIEW, url.pathname)) return undefined

    if (isNavigationRequest(request) && isSameOrigin(url)) {
      // A synthesised Response carries no URL, so only the shell's own path
      // (the app's start URL) takes the store; a deeper path keeps the cached
      // response, whose URL is the shell's, for relative resolution.
      if (url.pathname === scopeURL.pathname || url.href.split(/[?#]/)[0] === SHELL_URL) {
        return bootStoreFirst(SHELL_URL, () => shellCacheFirst(request, SHELL_URL))
      }
      return shellCacheFirst(request, SHELL_URL)
    }
    if (isCacheableAsset(request.destination, url.pathname, isSameOrigin(url))) {
      return bootStoreFirst(request.url, () => assetCacheFirst(request))
    }
    if (isVendor(url)) return cacheFirst(request, VENDOR_CACHE)
    return undefined
  }

  // WebKit spends about 600 ms inside the first Cache Storage call of a
  // worker's life, whichever call it is. The boot store answers a launch
  // without one, so the first lazy request (an extension's `@/…` import, a
  // deferred stylesheet) would be the one to wait for it. Made when the worker
  // starts, the call runs beside the boot instead. `keys()` because it creates
  // nothing: `open` would leave an empty cache behind in a worker whose
  // install then fails.
  const warmCacheStorage = async (): Promise<void> => {
    await caches.keys().catch(() => undefined)
    env.mark?.('cacheStorageWarmAt')
  }

  return {
    install,
    activate,
    handleFetch,
    warmCacheStorage,
    readLedger,
    writeLedger,
    recordGeneration,
  }
}

export type ServiceWorkerInstance = ReturnType<typeof createServiceWorker>

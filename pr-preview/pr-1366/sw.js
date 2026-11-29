(function() {
	// src/sw/assets.ts
	/**
	* Which same-origin runtime assets the service worker serves cache-first from
	* the generation cache. Kept globals-free (primitives in, boolean out — no
	* `Request`/`URL`/worker types) so it imports cleanly into BOTH the WebWorker
	* tsconfig (the worker, src/sw/sw.ts) and the Node scripts tsconfig
	* (scripts/precache-assets.ts), and unit-tests without mocking `Request`.
	*
	* `ASSET_EXTENSION` is the load-bearing shared constant. The build precaches by
	* extension; the SW ALSO serves cache-first by `request.destination` (below), so
	* strictly the served set is a superset of the precached set. That superset is
	* empty in practice — every emitted dist asset carries a recognized extension,
	* so a destination-matched request always also matches by extension and was
	* precached. Importing the ONE extension definition here (instead of duplicating
	* the literal in the build script and diffing it in a test) keeps the two in
	* lockstep on the axis the precache is actually built from; the invariant that
	* closes the gap is "every served asset has a recognized extension", which holds
	* for our own emitted output.
	*/
	var ASSET_EXTENSION = /\.(?:js|mjs|css|wasm|woff2?|ttf|otf|png|svg|jpe?g|webp|gif|ico)$/;
	var ASSET_DESTINATIONS = /* @__PURE__ */ new Set([
		"script",
		"style",
		"worker",
		"font",
		"image"
	]);
	/**
	* True for a same-origin request the SW serves cache-first within the
	* generation. Match by `request.destination` first (covers the common cases a
	* browser labels) with an extension fallback for anything left as an empty
	* destination.
	*/
	var isCacheableAsset = (destination, pathname, sameOrigin) => sameOrigin && (ASSET_DESTINATIONS.has(destination) || ASSET_EXTENSION.test(pathname));
	/**
	* The fingerprint the build stamps for each precached file and the worker
	* recomputes over the bytes it fetched: hex SHA-256 cut to 64 bits, enough to
	* tell two builds' bytes apart. The one definition both sides use.
	*/
	var contentDigest = async (bytes) => {
		const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
		return Array.from(hash.subarray(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
	};
	// src/data/dbFileSiblings.ts
	/** `OPFSWriteAheadVFS`'s write-ahead log — two files, alternated WAL2-style. */
	var WRITE_AHEAD_SIDECAR_SUFFIXES = ["-wa0", "-wa1"];
	/**
	* SQLite's own crash-recovery files. These must be removed BEFORE the main
	* `.db`: left beside a fresh database of the same name, SQLite replays them.
	*
	* Wider than what this app produces, deliberately: deletion should clear
	* anything SQLite could replay, whoever wrote it. Restoring is the opposite and
	* uses a narrower whitelist — see `exportSqliteDb`.
	*/
	var SQLITE_JOURNAL_SUFFIXES = [
		"-journal",
		"-wal",
		"-shm"
	];
	[...SQLITE_JOURNAL_SUFFIXES, ...WRITE_AHEAD_SIDECAR_SUFFIXES];
	// src/sw/preview.ts
	/**
	* PR-preview subtree gating. github.io is ONE origin for production
	* (…/knowledge-medium/) AND every PR preview (…/pr-preview/pr-<n>/…). A
	* production/root SW's scope is a PREFIX of every preview path, and since we
	* never `clients.claim()`, the production SW controls a freshly-opened preview
	* page until it reloads — and would otherwise cache the preview's shell +
	* assets under production's OWN keys, poisoning the offline production shell
	* with an unmerged build. So a SW refuses to serve/cache a preview subtree it
	* doesn't own. A preview's own SW (its scope IS under /pr-preview/) is exempt.
	*
	* Globals-free (a regex + a pure predicate over primitives) so it's unit-tested
	* directly and shared without dragging worker types.
	*/
	var PREVIEW_SUBTREE = /\/pr-preview\/pr-[^/]+\//;
	/**
	* True when this SW must NOT touch a request: the request targets a preview
	* subtree that this scope does not own. A preview-scoped SW (its own scope is
	* under /pr-preview/) owns its subtree, so it's never "foreign" to itself.
	*/
	var isForeignPreviewRequest = (ownScopeIsPreview, pathname) => !ownScopeIsPreview && PREVIEW_SUBTREE.test(pathname);
	// src/sw/ledger.ts
	/**
	* Pure decisions over the generation ledger — an install-ordered list of
	* BUILD_IDs (newest last). The worker (src/sw/worker.ts) owns the impure I/O
	* (reading/writing the ledger Response in the meta cache); the retention math
	* lives here so it unit-tests without a cache.
	*
	* Each deploy is an immutable generation with its own km-shell-<id> /
	* km-assets-<id> caches. On activate we keep the most recent `keep`
	* generations (so a tab still on a prior build has a consistent cache to read
	* from) and GC the rest.
	*/
	/** The ids to KEEP: the most recent `keep`, newest-last order preserved. */
	var computeKeepIds = (ledger, keep) => ledger.slice(Math.max(0, ledger.length - keep));
	/**
	* The ids that have aged out of the keep-window and whose caches should be
	* GC'd. Disjoint from computeKeepIds; empty when the ledger fits the window.
	*/
	var computeExpiredIds = (ledger, keep) => ledger.slice(0, Math.max(0, ledger.length - keep));
	/**
	* Normalize a stored ledger value into {ids, updatedAt}. Tolerates the two
	* on-disk shapes: the current {ids, updatedAt} object and the LEGACY bare array
	* (written before timestamps existed) — the latter has no timestamp, which the
	* sweeper reads as "staleness unprovable → never reap". Anything else (null,
	* garbage, non-array ids) degrades to an empty ledger.
	*/
	var normalizeLedger = (raw) => {
		if (Array.isArray(raw)) return {
			ids: raw,
			updatedAt: void 0
		};
		if (raw && typeof raw === "object" && Array.isArray(raw.ids)) {
			const { ids, updatedAt } = raw;
			return {
				ids,
				updatedAt: typeof updatedAt === "number" ? updatedAt : void 0
			};
		}
		return {
			ids: [],
			updatedAt: void 0
		};
	};
	/**
	* Decide which OTHER-scope generation caches a sweep should reclaim. Cache
	* Storage is shared per-origin, so a client accumulates the caches of every PR
	* preview it ever visited; once a PR is merged/closed its preview SW never runs
	* again to GC them, so they leak forever. This sweep (run from any active SW's
	* activate) reclaims them — but ONLY:
	*   - preview scopes (PREVIEW_SUBTREE matches the ledger key's path). Production
	*     is NEVER a preview scope, so it can never be reaped here — the sweep is
	*     structurally incapable of touching prod caches.
	*   - that are STALE: a numeric updatedAt older than staleMs. A legacy
	*     untimestamped ledger (updatedAt undefined) is never reaped — we can't
	*     prove it's abandoned. The current scope's own ledger was just re-stamped
	*     on install, so it's fresh and self-excluded.
	* A generation id still referenced by any KEPT (non-reaped) ledger is spared —
	* two deploys can in principle share a build sha, and we must not delete a cache
	* a live scope depends on. The stale ledger ENTRY is removed regardless (the
	* scope is gone), even when its cache was shared-protected.
	*/
	var computeReapableCaches = ({ ledgers, now, staleMs, selfScopeUrl }) => {
		const isPreviewScope = (scopeUrl) => {
			try {
				return PREVIEW_SUBTREE.test(new URL(scopeUrl).pathname);
			} catch {
				return false;
			}
		};
		const isStale = (l) => typeof l.updatedAt === "number" && now - l.updatedAt > staleMs;
		const reapable = ledgers.filter((l) => l.scopeUrl !== selfScopeUrl && isPreviewScope(l.scopeUrl) && isStale(l));
		const reapableSet = new Set(reapable);
		const keptIds = new Set(ledgers.filter((l) => !reapableSet.has(l)).flatMap((l) => l.ids));
		const reapIds = /* @__PURE__ */ new Set();
		for (const l of reapable) for (const id of l.ids) if (!keptIds.has(id)) reapIds.add(id);
		return {
			reapIds: [...reapIds],
			ledgerScopeUrls: reapable.map((l) => l.scopeUrl)
		};
	};
	// src/utils/idbKeyedStore.ts
	/** Promisify a single `IDBRequest` — resolve on success, reject on error. */
	var promisifyRequest = (request) => new Promise((resolve, reject) => {
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
	/** Resolve when the transaction COMMITS (`oncomplete`), reject on abort/error.
	*  A readwrite write is only durable once the tx commits — `onsuccess` fires
	*  earlier, while the tx is still open — so a caller that navigates/reloads
	*  right after a write can have an un-committed tx rolled back. Handlers are
	*  registered synchronously by the caller (before any await) so an `oncomplete`
	*  that fires before we start awaiting can't be missed. */
	var txCommitted = (transaction) => new Promise((resolve, reject) => {
		transaction.oncomplete = () => resolve();
		transaction.onabort = () => reject(transaction.error ?? /* @__PURE__ */ new Error("IndexedDB transaction aborted"));
		transaction.onerror = () => reject(transaction.error ?? /* @__PURE__ */ new Error("IndexedDB transaction error"));
	});
	/** Record-id prefix for all of an owner's records. The trailing `:` plus
	*  `encodeURIComponent` (which escapes any literal `:` to `%3A`) makes this an
	*  unambiguous, collision-free prefix — `enc("ab"):` is never a prefix of
	*  `enc("abc"):…`, so a `startsWith(prefix)` scan can't match a sibling owner. */
	var idbKeyPrefix = (owner) => `${encodeURIComponent(owner)}:`;
	/** Composite record id. Each segment is encoded so a delimiter inside an id
	*  can't make two distinct `(owner, id)` pairs collide. */
	var idbRecordId = (owner, id) => `${idbKeyPrefix(owner)}${encodeURIComponent(id)}`;
	/**
	* A cached connection to one named DB + one object store, with commit-durable
	* transactions. Each instance owns its own connection handle, so constructing a
	* fresh instance against the same DB models a page reload (a new tab/handle
	* reopening persisted data) — which is exactly how the consumers' tests verify
	* durability.
	*/
	var IdbKeyedStore = class {
		dbName;
		storeName;
		version;
		dbPromise = null;
		constructor(dbName, storeName, version = 1) {
			this.dbName = dbName;
			this.storeName = storeName;
			this.version = version;
		}
		openDb() {
			if (!this.dbPromise) {
				const opened = new Promise((resolve, reject) => {
					const request = indexedDB.open(this.dbName, this.version);
					request.onupgradeneeded = () => {
						const db = request.result;
						if (!db.objectStoreNames.contains(this.storeName)) db.createObjectStore(this.storeName);
					};
					request.onsuccess = () => {
						const db = request.result;
						db.onclose = () => {
							if (this.dbPromise === opened) this.dbPromise = null;
						};
						db.onversionchange = () => {
							db.close();
							if (this.dbPromise === opened) this.dbPromise = null;
						};
						resolve(db);
					};
					request.onerror = () => reject(request.error);
				}).catch((err) => {
					if (this.dbPromise === opened) this.dbPromise = null;
					throw err;
				});
				this.dbPromise = opened;
			}
			return this.dbPromise;
		}
		/**
		* Open a transaction and return its object store plus a commit fence. PRIVATE
		* and footgun-laden by design — the caller must issue its first request
		* synchronously and observe `committed` on EVERY path (await it, or `.catch` it
		* on an error path) or a tx abort surfaces as an unhandled rejection. The public
		* ops ({@link runTransaction}, {@link tx}, {@link scanByPrefix}) wrap exactly
		* that contract so callers never have to.
		*/
		async openTransaction(mode) {
			const transaction = (await this.openDb()).transaction(this.storeName, mode);
			const committed = txCommitted(transaction);
			return {
				store: transaction.objectStore(this.storeName),
				committed
			};
		}
		/**
		* Run `body` against the store within one transaction and resolve on the
		* transaction COMMIT (durability), not a request's `onsuccess`. `body` MUST
		* issue its first request synchronously — it is invoked in the same task that
		* created the tx (see the file header on activeness). If `body` rejects (or the
		* commit fence does), the fence's rejection is observed here so it can't surface
		* as an unhandled rejection, and the original error propagates. Use for cursor
		* scans / read-modify-write; single-request ops use {@link tx}.
		*/
		async runTransaction(mode, body) {
			const { store, committed } = await this.openTransaction(mode);
			try {
				const result = await body(store);
				await committed;
				return result;
			} catch (err) {
				committed.catch(() => {});
				throw err;
			}
		}
		/**
		* Run a single request against the store, resolving on the transaction COMMIT
		* (durability). The common case; multi-request / cursor work uses
		* {@link runTransaction}.
		*/
		async tx(mode, run) {
			return this.runTransaction(mode, (store) => promisifyRequest(run(store)));
		}
		/**
		* Walk every record whose key starts with `prefix` (the per-owner namespace
		* from {@link idbKeyPrefix}), calling `visit` with each matching cursor, in one
		* commit-durable transaction. A value cursor, because `visit` reads
		* `cursor.value`; the `:`-delimited prefix is collision-free across owners, so
		* a scan never reaches a sibling owner. `visit` is synchronous
		* (it runs in the cursor's `onsuccess`, while the tx is active) and may read
		* `cursor.value` or, in a `'readwrite'` scan, `cursor.delete()`; accumulate into
		* a variable it closes over. If `visit` throws, the scan aborts (rolling back a
		* readwrite scan's partial writes) and rejects with that error.
		*/
		async scanByPrefix(mode, prefix, visit) {
			await this.runTransaction(mode, (store) => new Promise((resolve, reject) => {
				const request = store.openCursor();
				request.onsuccess = () => {
					const cursor = request.result;
					if (!cursor) {
						resolve();
						return;
					}
					try {
						if (typeof cursor.key === "string" && cursor.key.startsWith(prefix)) visit(cursor);
						cursor.continue();
					} catch (err) {
						try {
							store.transaction.abort();
						} catch {}
						reject(err);
					}
				};
				request.onerror = () => reject(request.error);
			}));
		}
		/**
		* Delete every record whose key starts with `prefix`, in one commit-durable
		* readwrite transaction. One ranged delete rather than a value cursor: a
		* cursor deserialises every record in the store to test its key, and some
		* stores hold multi-MB records. The range is exactly "starts with": every
		* key from `prefix` up to, excluding, the prefix with its last code unit
		* incremented.
		*/
		async deleteByPrefix(prefix) {
			const last = prefix.charCodeAt(prefix.length - 1);
			if (last === 65535) throw new Error("deleteByPrefix: the prefix has no successor");
			const upper = prefix.slice(0, -1) + String.fromCharCode(last + 1);
			await this.tx("readwrite", (store) => store.delete(IDBKeyRange.bound(prefix, upper, false, true)));
		}
	};
	// src/sw/bootStore.ts
	/**
	* The boot set (shell HTML, first-paint assets, vendor React) in IndexedDB, so
	* a cold launch answers them without touching Cache Storage. On iOS the first
	* Cache Storage call of a service-worker lifetime costs ~600 ms regardless of
	* which cache or how many entries (measured against an IndexedDB open in the
	* same worker: 17 ms); Cache Storage stays the store for everything lazy.
	*
	* Entries are keyed by build id, so a worker only ever serves its own
	* generation's bytes and the activate GC reaps a generation by prefix.
	*/
	var bootKeyPrefix = (buildId) => idbKeyPrefix(buildId);
	var bootKey = (buildId, url) => idbRecordId(buildId, url);
	var idbBootStore = () => {
		const store = new IdbKeyedStore("km-boot", "entries");
		return {
			get: (key) => store.tx("readonly", (s) => s.get(key)),
			putAll: (entries) => store.runTransaction("readwrite", async (s) => {
				for (const [key, entry] of entries) s.put(entry, key);
			}),
			deletePrefix: (prefix) => store.deleteByPrefix(prefix)
		};
	};
	// src/sw/previewDatabases.ts
	var SERVICE_WORKER_META_CACHE = "km-meta";
	var PREVIEW_DATABASE_RECORD_BASENAME = "__km_database__";
	var previewDatabaseRecordInfo = (recordUrl, ledgerBasename) => {
		try {
			const url = new URL(recordUrl);
			const marker = `/${PREVIEW_DATABASE_RECORD_BASENAME}/`;
			const markerIndex = url.pathname.indexOf(marker);
			if (markerIndex < 0) return null;
			const encodedName = url.pathname.slice(markerIndex + marker.length);
			if (!encodedName || encodedName.includes("/")) return null;
			const scopePath = url.pathname.slice(0, markerIndex + 1);
			return {
				scopeUrl: `${`${url.origin}${scopePath}`}${ledgerBasename}`,
				name: decodeURIComponent(encodedName)
			};
		} catch {
			return null;
		}
	};
	// src/sw/worker.ts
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
	var CACHE_PREFIX = "km-";
	var VENDOR_HOSTS = /* @__PURE__ */ new Set(["esm.sh"]);
	var createServiceWorker = (config, env) => {
		const { buildId, scopeURL, keepGenerations } = config;
		const { caches, fetch, now } = env;
		const SHELL_CACHE = `${CACHE_PREFIX}shell-${buildId}`;
		const ASSET_CACHE = `${CACHE_PREFIX}assets-${buildId}`;
		const VENDOR_CACHE = `${CACHE_PREFIX}vendor`;
		const META_CACHE = SERVICE_WORKER_META_CACHE;
		const toScopeUrl = (p) => new URL(p, scopeURL).toString();
		const resolveManifest = (manifest) => Object.entries(manifest).map(([path, digest]) => [toScopeUrl(path), digest]);
		const SHELL_ENTRIES = resolveManifest(config.precacheShell);
		const PRECACHE_ENTRIES = resolveManifest(config.precacheAssets);
		const PRECACHE_REST_ENTRIES = resolveManifest(config.precacheRestAssets);
		const PRECACHE_ASSETS = PRECACHE_ENTRIES.map(([url]) => url);
		const SHELL_URL = toScopeUrl("./index.html");
		const BOOT_SET = [[SHELL_CACHE, [SHELL_URL]], [ASSET_CACHE, PRECACHE_ASSETS]];
		const BOOT_URLS = new Set(BOOT_SET.flatMap(([, urls]) => urls));
		const deleteGeneration = (id) => [
			caches.delete(`${CACHE_PREFIX}shell-${id}`),
			caches.delete(`${CACHE_PREFIX}assets-${id}`),
			env.bootStore?.deletePrefix(bootKeyPrefix(id)).catch(() => void 0)
		];
		const OWN_SCOPE_IS_PREVIEW = PREVIEW_SUBTREE.test(scopeURL.pathname);
		const LEDGER_BASENAME = "__km_generations__";
		const LEDGER_KEY = toScopeUrl(`./${LEDGER_BASENAME}`);
		const readLedgerEntry = async () => {
			try {
				const res = await (await caches.open(META_CACHE)).match(LEDGER_KEY);
				if (!res) return {
					ids: [],
					updatedAt: void 0
				};
				return normalizeLedger(await res.json());
			} catch {
				return {
					ids: [],
					updatedAt: void 0
				};
			}
		};
		const readLedger = async () => (await readLedgerEntry()).ids;
		const writeLedgerEntry = async (entry) => {
			const cache = await caches.open(META_CACHE);
			const nextEntry = {
				...entry,
				updatedAt: now()
			};
			await cache.put(LEDGER_KEY, new Response(JSON.stringify(nextEntry), { headers: { "content-type": "application/json" } }));
		};
		let ledgerMutationChain = Promise.resolve();
		const mutateLedgerEntry = async (mutate) => {
			const run = ledgerMutationChain.then(async () => {
				const entry = await readLedgerEntry();
				await writeLedgerEntry(await mutate(entry));
			});
			ledgerMutationChain = run.catch(() => {});
			await run;
		};
		const recordGeneration = async (id) => {
			await mutateLedgerEntry((entry) => {
				const ids = entry.ids.filter((x) => x !== id);
				ids.push(id);
				return {
					...entry,
					ids
				};
			});
		};
		const forgetGeneration = async (id) => {
			await mutateLedgerEntry((entry) => ({
				...entry,
				ids: entry.ids.filter((x) => x !== id)
			}));
		};
		const writeLedger = async (ids) => {
			await mutateLedgerEntry((entry) => ({
				...entry,
				ids
			}));
		};
		const trimLedger = async () => {
			await mutateLedgerEntry((entry) => ({
				...entry,
				ids: computeKeepIds(entry.ids, keepGenerations)
			}));
		};
		let lastTouchAt = 0;
		const maybeTouchOwnLedger = (waitUntil) => {
			if (!OWN_SCOPE_IS_PREVIEW) return;
			const t = now();
			if (t - lastTouchAt <= config.touchIntervalMs) return;
			lastTouchAt = t;
			const touch = (async () => {
				try {
					await mutateLedgerEntry((entry) => entry);
				} catch {}
			})();
			if (waitUntil) waitUntil(touch);
		};
		const install = async () => {
			try {
				await precache();
			} catch (err) {
				await Promise.allSettled(deleteGeneration(buildId));
				await forgetGeneration(buildId).catch(() => {});
				throw err;
			}
		};
		const precache = async () => {
			await recordGeneration(buildId);
			const [shell, assets] = await Promise.all([caches.open(SHELL_CACHE), caches.open(ASSET_CACHE)]);
			const fetchInto = async (cache, url, digest, mode) => {
				const res = await fetch(new Request(url, { cache: mode })).catch(() => null);
				if (!res || !res.ok) return;
				const body = await res.clone().arrayBuffer().catch(() => null);
				if (!body) return;
				if (await contentDigest(body) !== digest) throw new Error(`[sw] ${url} differs from build ${buildId}'s copy; another deploy is being served`);
				await cache.put(url, res).catch(() => {});
			};
			const runPooled = async (entries, limit, task) => {
				let next = 0;
				let failure;
				const worker = async () => {
					while (!failure && next < entries.length) {
						const [url, digest] = entries[next++];
						try {
							await task(url, digest);
						} catch (err) {
							failure ??= { err };
						}
					}
				};
				await Promise.all(Array.from({ length: Math.min(limit, entries.length) }, worker));
				if (failure) throw failure.err;
			};
			await runPooled(SHELL_ENTRIES, SHELL_ENTRIES.length, (u, d) => fetchInto(shell, u, d, "reload"));
			await runPooled(PRECACHE_ENTRIES, 16, (u, d) => fetchInto(assets, u, d, "no-cache"));
			await seedBootStore();
			await runPooled(PRECACHE_REST_ENTRIES, 16, (u, d) => fetchInto(assets, u, d, "no-cache"));
		};
		const seedBootStore = async () => {
			const store = env.bootStore;
			if (!store) return;
			try {
				for (const [cacheName, urls] of BOOT_SET) {
					const cache = await caches.open(cacheName);
					const entries = [];
					for (const url of urls) {
						const cached = await cache.match(url);
						if (!cached) continue;
						entries.push([bootKey(buildId, url), {
							status: cached.status,
							contentType: cached.headers.get("content-type") ?? "application/octet-stream",
							body: await cached.arrayBuffer()
						}]);
					}
					await store.putAll(entries);
				}
			} catch {}
		};
		const bootStoreFirst = async (url, fallback) => {
			const store = env.bootStore;
			if (store && BOOT_URLS.has(url)) try {
				const entry = await store.get(bootKey(buildId, url));
				if (entry) {
					env.mark?.("bootStoreHitAt");
					return new Response(entry.body, {
						status: entry.status,
						headers: { "content-type": entry.contentType }
					});
				}
			} catch {}
			return fallback();
		};
		const activate = async () => {
			const ledger = await readLedger();
			const keepIds = new Set(computeKeepIds(ledger, keepGenerations));
			const expiredIds = computeExpiredIds(ledger, keepGenerations);
			await Promise.all(expiredIds.flatMap(deleteGeneration));
			if (ledger.length > keepIds.size) try {
				await trimLedger();
			} catch {}
			try {
				await sweepStalePreviewGenerations();
			} catch {}
		};
		const sweepStalePreviewGenerations = async () => {
			const meta = await caches.open(META_CACHE);
			const ledgers = [];
			const databaseRecords = [];
			for (const req of await meta.keys()) {
				if (req.url.endsWith(`/${LEDGER_BASENAME}`)) {
					const res = await meta.match(req);
					if (!res) continue;
					const { ids, updatedAt } = normalizeLedger(await res.json().catch(() => null));
					ledgers.push({
						scopeUrl: req.url,
						ids,
						updatedAt
					});
					continue;
				}
				const recordInfo = previewDatabaseRecordInfo(req.url, LEDGER_BASENAME);
				if (recordInfo) {
					const res = await meta.match(req);
					const raw = res ? await res.json().catch(() => null) : null;
					databaseRecords.push({
						...recordInfo,
						recordUrl: req.url,
						updatedAt: databaseRecordUpdatedAt(raw)
					});
				}
			}
			const sweepNow = now();
			const plan = computeReapableCaches({
				ledgers,
				now: sweepNow,
				staleMs: config.staleScopeMs,
				selfScopeUrl: LEDGER_KEY
			});
			await Promise.all([
				sweepStalePreviewDatabases(meta, {
					ledgerScopeUrls: plan.ledgerScopeUrls,
					knownLedgerScopeUrls: ledgers.map(({ scopeUrl }) => scopeUrl),
					databaseRecords,
					sweepNow,
					staleMs: config.staleScopeMs
				}),
				...plan.reapIds.flatMap(deleteGeneration),
				...plan.ledgerScopeUrls.map((url) => meta.delete(url))
			]);
		};
		const databaseRecordUpdatedAt = (raw) => {
			if (!raw || typeof raw !== "object") return void 0;
			const { updatedAt } = raw;
			return typeof updatedAt === "number" ? updatedAt : void 0;
		};
		const previewIdForScopeUrl = (scopeUrl) => {
			try {
				return new URL(scopeUrl).pathname.match(/\/pr-preview\/(pr-[^/]+)\//)?.[1] ?? null;
			} catch {
				return null;
			}
		};
		const isDatabaseNameForPreviewScope = (databaseName, scopeUrl) => {
			const previewId = previewIdForScopeUrl(scopeUrl);
			if (!previewId) return false;
			const escapedPreviewId = previewId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			return new RegExp(`^kmp-v\\d+~${escapedPreviewId}~[A-Za-z0-9_-]*\\.db$`).test(databaseName);
		};
		const databaseRecordsToSweep = (ledgerScopeUrls, knownLedgerScopeUrls, databaseRecords, sweepNow, staleMs) => {
			const reapedScopes = new Set(ledgerScopeUrls);
			const knownScopes = new Set(knownLedgerScopeUrls);
			const records = [];
			const seen = /* @__PURE__ */ new Set();
			for (const record of databaseRecords) {
				const orphanedStaleRecord = typeof record.updatedAt === "number" && sweepNow - record.updatedAt > staleMs && !knownScopes.has(record.scopeUrl);
				if (!reapedScopes.has(record.scopeUrl) && !orphanedStaleRecord) continue;
				if (!isDatabaseNameForPreviewScope(record.name, record.scopeUrl)) continue;
				const key = `${record.scopeUrl}\n${record.name}`;
				if (seen.has(key)) continue;
				seen.add(key);
				records.push(record);
			}
			return records;
		};
		const sweepStalePreviewDatabases = async (meta, { ledgerScopeUrls, knownLedgerScopeUrls, databaseRecords, sweepNow, staleMs }) => {
			const databases = databaseRecordsToSweep(ledgerScopeUrls, knownLedgerScopeUrls, databaseRecords, sweepNow, staleMs);
			await Promise.all(databases.map(async ({ name, recordUrl }) => {
				try {
					await deleteOpfsSqliteDatabase(name);
					await deleteIndexedDatabase(name).catch(() => {});
				} catch {
					return;
				}
				await meta.delete(recordUrl).catch(() => false);
			}));
		};
		const deleteOpfsSqliteDatabase = async (databaseName) => {
			if (typeof env.storage?.getDirectory !== "function") return;
			const root = await env.storage.getDirectory();
			const journalFailure = (await Promise.allSettled(SQLITE_JOURNAL_SUFFIXES.map((suffix) => removeOpfsEntryIfExists(root, databaseName + suffix)))).find((result) => result.status === "rejected");
			if (journalFailure) throw journalFailure.reason;
			await removeOpfsEntryIfExists(root, databaseName);
			await Promise.allSettled(WRITE_AHEAD_SIDECAR_SUFFIXES.map((suffix) => removeOpfsEntryIfExists(root, databaseName + suffix)));
		};
		const removeOpfsEntryIfExists = async (root, name) => {
			try {
				await root.removeEntry(name);
			} catch (err) {
				if (!(err instanceof DOMException && err.name === "NotFoundError")) throw err;
			}
		};
		const deleteIndexedDatabase = async (databaseName) => {
			const idb = env.indexedDB;
			if (typeof idb?.deleteDatabase !== "function") return;
			if (typeof idb.databases === "function") {
				const existing = await idb.databases().catch(() => null);
				if (existing && !existing.some((db) => db.name === databaseName)) return;
			}
			await new Promise((resolve, reject) => {
				const request = idb.deleteDatabase(databaseName);
				let settled = false;
				const settle = (fn) => {
					if (settled) return;
					settled = true;
					fn();
				};
				request.onsuccess = () => settle(resolve);
				request.onerror = () => settle(() => reject(request.error));
				request.onblocked = () => settle(() => reject(/* @__PURE__ */ new Error(`IndexedDB delete blocked for ${databaseName}`)));
			});
		};
		const isNavigationRequest = (request) => request.mode === "navigate" || request.method === "GET" && (request.headers.get("accept")?.includes("text/html") ?? false);
		const isSameOrigin = (url) => url.origin === env.origin;
		const isVendor = (url) => VENDOR_HOSTS.has(url.hostname);
		const shellCacheFirst = async (request, shellURL) => {
			const cache = await caches.open(SHELL_CACHE);
			env.mark?.("shellCacheOpenedAt");
			const cached = await cache.match(shellURL);
			env.mark?.("shellCacheMatchedAt");
			if (cached) return cached;
			const fresh = await fetch(request);
			if (fresh && fresh.ok) cache.put(shellURL, fresh.clone()).catch(() => {});
			return fresh;
		};
		const assetCacheFirst = async (request) => {
			const assets = await caches.open(ASSET_CACHE);
			const cached = await assets.match(request) || await (await caches.open(SHELL_CACHE)).match(request);
			if (cached) return cached;
			try {
				const fresh = await fetch(request);
				if (fresh && fresh.ok) assets.put(request, fresh.clone()).catch(() => {});
				return fresh;
			} catch {
				return Response.error();
			}
		};
		const cacheFirst = async (request, cacheName) => {
			const cache = await caches.open(cacheName);
			const cached = await cache.match(request);
			if (cached) return cached;
			try {
				const fresh = await fetch(request);
				if (fresh && fresh.ok) cache.put(request, fresh.clone()).catch(() => {});
				return fresh;
			} catch {
				return Response.error();
			}
		};
		/**
		* Route a GET request. Returns a Response promise for the entry to
		* `respondWith`, or undefined to NOT intercept (let the browser handle it —
		* non-GET, non-http(s), foreign preview subtree, and same-origin non-assets
		* like version.json that must stay fresh).
		*/
		const handleFetch = (request, waitUntil) => {
			if (request.method !== "GET") return void 0;
			const url = new URL(request.url);
			if (url.protocol !== "http:" && url.protocol !== "https:") return void 0;
			maybeTouchOwnLedger(waitUntil);
			if (isForeignPreviewRequest(OWN_SCOPE_IS_PREVIEW, url.pathname)) return void 0;
			if (isNavigationRequest(request) && isSameOrigin(url)) {
				if (url.pathname === scopeURL.pathname || url.href.split(/[?#]/)[0] === SHELL_URL) return bootStoreFirst(SHELL_URL, () => shellCacheFirst(request, SHELL_URL));
				return shellCacheFirst(request, SHELL_URL);
			}
			if (isCacheableAsset(request.destination, url.pathname, isSameOrigin(url))) return bootStoreFirst(request.url, () => assetCacheFirst(request));
			if (isVendor(url)) return cacheFirst(request, VENDOR_CACHE);
		};
		return {
			install,
			activate,
			handleFetch,
			readLedger,
			writeLedger,
			recordGeneration
		};
	};
	// src/sw/sw.ts
	var bootMarks = {
		timeOrigin: performance.timeOrigin,
		evaluatedAt: 0,
		firstNavReceivedAt: 0,
		firstNavAnsweredAt: 0
	};
	var mark = (name) => {
		if (!bootMarks[name]) bootMarks[name] = performance.now();
	};
	var sw = createServiceWorker({
		buildId: "81203d3e6fe6-c40d456f",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1366/\":\"72f404fac7f79313\",\"/knowledge-medium/pr-preview/pr-1366/index.html\":\"72f404fac7f79313\",\"/knowledge-medium/pr-preview/pr-1366/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1366/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1366/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1366/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1366/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1366/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1366/app.css\":\"636abd7c6bcf3d23\",\"/knowledge-medium/pr-preview/pr-1366/assets/FacadeVFS-0ibkXD8L.js\":\"a184d61da1995d70\",\"/knowledge-medium/pr-preview/pr-1366/assets/OPFSCoopSyncVFS-B1QotAcG.js\":\"5c39838aff92d5e2\",\"/knowledge-medium/pr-preview/pr-1366/assets/OPFSWriteAheadVFS-BFUHsoWM.js\":\"75472c8a6c536641\",\"/knowledge-medium/pr-preview/pr-1366/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1366/assets/wa-sqlite-DdMqRuWQ.js\":\"80e47d75c9a79b20\",\"/knowledge-medium/pr-preview/pr-1366/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1366/assets/wa-sqlite-async-QeNXWEIa.js\":\"8240096b88180917\",\"/knowledge-medium/pr-preview/pr-1366/assets/worker-CRKtfmGi.js\":\"2f457bead2afb51c\",\"/knowledge-medium/pr-preview/pr-1366/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1366/chunks/app-DIjdqrP9.js\":\"2cb4dc78c7cc0472\",\"/knowledge-medium/pr-preview/pr-1366/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1366/index.js\":\"7b0f5d4e1dcff039\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1366/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1366/assets/AccessHandlePoolVFS-zbmm92fk.js\":\"474cb994cd178f1d\",\"/knowledge-medium/pr-preview/pr-1366/assets/IDBBatchAtomicVFS-NK_t1udB.js\":\"3f953ce002211011\",\"/knowledge-medium/pr-preview/pr-1366/assets/MemoryVFS-GEPi2vdu.js\":\"fe5510b9e96a00bb\",\"/knowledge-medium/pr-preview/pr-1366/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1366/assets/mc-wa-sqlite-async-DpFVbwSm.js\":\"052f0c5f6b0686ac\",\"/knowledge-medium/pr-preview/pr-1366/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1366/assets/mc-wa-sqlite-fJOu8PTQ.js\":\"b44e4011b9bcf118\",\"/knowledge-medium/pr-preview/pr-1366/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1366/chunks/AccessHandlePoolVFS-C8vJVK5V.js\":\"3ae770a6099f4d26\",\"/knowledge-medium/pr-preview/pr-1366/chunks/FacadeVFS-4TmOeXPn.js\":\"4c92b90e60f0d6c9\",\"/knowledge-medium/pr-preview/pr-1366/chunks/IDBBatchAtomicVFS-DrqjT_ns.js\":\"3b5c08d693205f38\",\"/knowledge-medium/pr-preview/pr-1366/chunks/MemoryVFS-CYOkpkod.js\":\"dc6541761a166043\",\"/knowledge-medium/pr-preview/pr-1366/chunks/OPFSCoopSyncVFS-CeWPX6j4.js\":\"838d8c5c04e55b2e\",\"/knowledge-medium/pr-preview/pr-1366/chunks/OPFSWriteAheadVFS-BIxGL_xw.js\":\"63ce1842ddd0b84a\",\"/knowledge-medium/pr-preview/pr-1366/chunks/Preview-0WoE7E6r.js\":\"779f27e7a5b762e6\",\"/knowledge-medium/pr-preview/pr-1366/chunks/babel-BHJmTJNa.js\":\"e63d95d8ac2f299c\",\"/knowledge-medium/pr-preview/pr-1366/chunks/card-D2Q1E3Nm.js\":\"2822e43ef8dc315a\",\"/knowledge-medium/pr-preview/pr-1366/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1366/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1366/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1366/chunks/dist-Dc11clyw.js\":\"a946f01ba140118c\",\"/knowledge-medium/pr-preview/pr-1366/chunks/freezeExtensionImports-CpgvvHMv.js\":\"08fa25d4e44cfe74\",\"/knowledge-medium/pr-preview/pr-1366/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1366/chunks/lib-sLsWaEIT.js\":\"54ea87940a765649\",\"/knowledge-medium/pr-preview/pr-1366/chunks/mc-wa-sqlite-B-wYS0g6.js\":\"47ab18225ac63f36\",\"/knowledge-medium/pr-preview/pr-1366/chunks/mc-wa-sqlite-async-D5Bv12xD.js\":\"bd87b77ec5ca0134\",\"/knowledge-medium/pr-preview/pr-1366/chunks/react-5o6lBXD3.js\":\"5b115cd702508a0f\",\"/knowledge-medium/pr-preview/pr-1366/chunks/react-B6ESQJSK.js\":\"520cf473090f925a\",\"/knowledge-medium/pr-preview/pr-1366/chunks/react-Bwr9Cxa_.js\":\"36ddfab238a788f0\",\"/knowledge-medium/pr-preview/pr-1366/chunks/react-Ce6j8coL.js\":\"f2fe7dba1fa75d1d\",\"/knowledge-medium/pr-preview/pr-1366/chunks/react-ChEhQyis.js\":\"b1a6cb77e73940da\",\"/knowledge-medium/pr-preview/pr-1366/chunks/react-DARzqw3h.js\":\"e8737c80b8eb3d66\",\"/knowledge-medium/pr-preview/pr-1366/chunks/react-J8eBbIgX.js\":\"2b0dfef03ccb7e85\",\"/knowledge-medium/pr-preview/pr-1366/chunks/react-dom-server-legacy.browser.production-CgsBE7E5.js\":\"4d1199fe32da0e86\",\"/knowledge-medium/pr-preview/pr-1366/chunks/react-dom-server.browser.production--JlyXf5F.js\":\"1d6bb77e11719895\",\"/knowledge-medium/pr-preview/pr-1366/chunks/react-dom-server.edge.production-B7YJ9F5E.js\":\"6d7df240908ea9d0\",\"/knowledge-medium/pr-preview/pr-1366/chunks/react-gxP-hMq1.js\":\"bf636d62c2f11488\",\"/knowledge-medium/pr-preview/pr-1366/chunks/server.browser-CM7SAe1M.js\":\"9cb6062ef0df1932\",\"/knowledge-medium/pr-preview/pr-1366/chunks/textarea-DvWDKRdB.js\":\"40eed2ea1fe3257a\",\"/knowledge-medium/pr-preview/pr-1366/chunks/ui-DuF0Qg5O.js\":\"3e6b481ab8a88e83\",\"/knowledge-medium/pr-preview/pr-1366/chunks/wa-sqlite-Bju6LYtW.js\":\"1602768ef9d5ea2c\",\"/knowledge-medium/pr-preview/pr-1366/chunks/wa-sqlite-async-D5Bh3TAB.js\":\"670faa90dcd31566\",\"/knowledge-medium/pr-preview/pr-1366/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1366/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1366/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1366/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1366/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1366/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1366/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1366/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1366/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1366/src/App.js\":\"0dbc171807e72236\",\"/knowledge-medium/pr-preview/pr-1366/src/appUpdate.js\":\"69aaa06b55531776\",\"/knowledge-medium/pr-preview/pr-1366/src/appVersion.js\":\"2fb88e1fd3611fbb\",\"/knowledge-medium/pr-preview/pr-1366/src/bootstrap/initialLayout.js\":\"47be8afcab746762\",\"/knowledge-medium/pr-preview/pr-1366/src/bootstrap/openWorkspaceData.js\":\"c59839a3f17c25dd\",\"/knowledge-medium/pr-preview/pr-1366/src/bootstrap/resolveWorkspace.js\":\"c0b9c8dd9e612eea\",\"/knowledge-medium/pr-preview/pr-1366/src/bootstrap/workspaceBootstrap.js\":\"13633d60772b5128\",\"/knowledge-medium/pr-preview/pr-1366/src/components/BlockComponent.js\":\"08cc4783823255e6\",\"/knowledge-medium/pr-preview/pr-1366/src/components/BlockCrumbs.js\":\"9acf38eb2fe27700\",\"/knowledge-medium/pr-preview/pr-1366/src/components/BlockEditor.js\":\"9730c8acd795f5bd\",\"/knowledge-medium/pr-preview/pr-1366/src/components/BlockLoadingPlaceholder.js\":\"bd8689565a6cffad\",\"/knowledge-medium/pr-preview/pr-1366/src/components/BlockProperties.js\":\"c95d68d2a7de6c76\",\"/knowledge-medium/pr-preview/pr-1366/src/components/BlockSearchPicker.js\":\"4940da888f620d46\",\"/knowledge-medium/pr-preview/pr-1366/src/components/ConfirmBulkDeleteDialog.js\":\"c90f0aa4f5a32717\",\"/knowledge-medium/pr-preview/pr-1366/src/components/DividerHandle.js\":\"0495fe8ded18d8d3\",\"/knowledge-medium/pr-preview/pr-1366/src/components/DraftEditor.js\":\"91235c993741013d\",\"/knowledge-medium/pr-preview/pr-1366/src/components/GutterPill.js\":\"fa2a96ba36a70f98\",\"/knowledge-medium/pr-preview/pr-1366/src/components/Header.js\":\"0474c9e0b0e884b8\",\"/knowledge-medium/pr-preview/pr-1366/src/components/LazyBlockComponent.js\":\"e33573899bf53f62\",\"/knowledge-medium/pr-preview/pr-1366/src/components/Login.js\":\"87e6263721a53d88\",\"/knowledge-medium/pr-preview/pr-1366/src/components/ZoomableSurface.js\":\"d0b8418c0ca5e6d8\",\"/knowledge-medium/pr-preview/pr-1366/src/components/editModeKeepalive.js\":\"723df8fc2dd236f7\",\"/knowledge-medium/pr-preview/pr-1366/src/components/propertyDisplay/PropertyDisplayScope.js\":\"90572614ed0daea6\",\"/knowledge-medium/pr-preview/pr-1366/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"446c3c7346949e3b\",\"/knowledge-medium/pr-preview/pr-1366/src/components/propertyEditors/RefPropertyEditor.js\":\"ee86369974c0e318\",\"/knowledge-medium/pr-preview/pr-1366/src/components/propertyEditors/RefTargetTypePicker.js\":\"338b375c5d0e3724\",\"/knowledge-medium/pr-preview/pr-1366/src/components/propertyEditors/SelectPropertyEditor.js\":\"f05518b1501aba07\",\"/knowledge-medium/pr-preview/pr-1366/src/components/propertyEditors/TypesPropertyEditor.js\":\"b9b2c3aa83b585f3\",\"/knowledge-medium/pr-preview/pr-1366/src/components/propertyEditors/defaults.js\":\"09206482f2b8c476\",\"/knowledge-medium/pr-preview/pr-1366/src/components/propertyEditors/kernelValuePresets.js\":\"e0e1a851e622322b\",\"/knowledge-medium/pr-preview/pr-1366/src/components/propertyEditors/selectablePresets.js\":\"8e488be33ba55929\",\"/knowledge-medium/pr-preview/pr-1366/src/components/propertyEditors/typesPropertyUi.js\":\"224de264b36fc1fd\",\"/knowledge-medium/pr-preview/pr-1366/src/components/propertyPanel/AddPropertyForm.js\":\"f9653896ec4089bc\",\"/knowledge-medium/pr-preview/pr-1366/src/components/propertyPanel/PropertyPicker.js\":\"f3d674ff5447914b\",\"/knowledge-medium/pr-preview/pr-1366/src/components/propertyPanel/PropertyRow.js\":\"5824785e451fc451\",\"/knowledge-medium/pr-preview/pr-1366/src/components/propertyPanel/Rows.js\":\"931a20d603e1c6c6\",\"/knowledge-medium/pr-preview/pr-1366/src/components/propertyPanel/actions.js\":\"01e5e155ad5209d3\",\"/knowledge-medium/pr-preview/pr-1366/src/components/propertyPanel/declarationOnly.js\":\"8859de35b93d59f0\",\"/knowledge-medium/pr-preview/pr-1366/src/components/propertyPanel/layout.js\":\"f85674ec8f332c0e\",\"/knowledge-medium/pr-preview/pr-1366/src/components/propertyPanel/model.js\":\"e6723554de26617b\",\"/knowledge-medium/pr-preview/pr-1366/src/components/propertyPanel/shapeUi.js\":\"4822cea6ad56d2bd\",\"/knowledge-medium/pr-preview/pr-1366/src/components/propertyPanel/shapes.js\":\"c1f04c4b907e969b\",\"/knowledge-medium/pr-preview/pr-1366/src/components/propertyPanel/usePropertyEditingActivation.js\":\"5cb53f9ab7ede3e6\",\"/knowledge-medium/pr-preview/pr-1366/src/components/propertyPanel/visibility.js\":\"c75f57638bcc85ac\",\"/knowledge-medium/pr-preview/pr-1366/src/components/propertyPanelSections.js\":\"6c855099a2b1b7d4\",\"/knowledge-medium/pr-preview/pr-1366/src/components/references/BlockEmbed.js\":\"5b87b77252d3188e\",\"/knowledge-medium/pr-preview/pr-1366/src/components/references/BlockLink.js\":\"96b61229ff9f70d6\",\"/knowledge-medium/pr-preview/pr-1366/src/components/references/BlockRef.js\":\"d1287eaa9e2c9aaa\",\"/knowledge-medium/pr-preview/pr-1366/src/components/references/CompactReferenceLink.js\":\"35a52557113b4f52\",\"/knowledge-medium/pr-preview/pr-1366/src/components/references/ReferenceLink.js\":\"d4fddda5db412c81\",\"/knowledge-medium/pr-preview/pr-1366/src/components/references/cycleGuard.js\":\"1f67f5555d0d04cb\",\"/knowledge-medium/pr-preview/pr-1366/src/components/references/cycleGuardContext.js\":\"f27457812164cd3d\",\"/knowledge-medium/pr-preview/pr-1366/src/components/references/linkInteraction.js\":\"b622558f6a8cb838\",\"/knowledge-medium/pr-preview/pr-1366/src/components/references/referenceLayout.js\":\"e5abb17525ae8f80\",\"/knowledge-medium/pr-preview/pr-1366/src/components/references/useBlockRefAncestors.js\":\"7ec09d97610e2b01\",\"/knowledge-medium/pr-preview/pr-1366/src/components/renderer/BlockGutter.js\":\"6ba5e3866a6565bc\",\"/knowledge-medium/pr-preview/pr-1366/src/components/renderer/BlockInfoDialog.js\":\"4648ae46023aad66\",\"/knowledge-medium/pr-preview/pr-1366/src/components/renderer/BlockReadText.js\":\"bbe4737e297d63f5\",\"/knowledge-medium/pr-preview/pr-1366/src/components/renderer/BlockTypeBlockRenderer.js\":\"c84fae9f9f46ad6a\",\"/knowledge-medium/pr-preview/pr-1366/src/components/renderer/BulletHoverCard.js\":\"e2a0d179e430c196\",\"/knowledge-medium/pr-preview/pr-1366/src/components/renderer/CodeMirrorContentRenderer.js\":\"80a264c059f9e16e\",\"/knowledge-medium/pr-preview/pr-1366/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"fe056dc81dd7cf67\",\"/knowledge-medium/pr-preview/pr-1366/src/components/renderer/ColumnResizeHandles.js\":\"4ee0f7b8286ca3dc\",\"/knowledge-medium/pr-preview/pr-1366/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"a73ae15b394b1b25\",\"/knowledge-medium/pr-preview/pr-1366/src/components/renderer/DefaultBlockRenderer.js\":\"d478f6b0b5dd3e11\",\"/knowledge-medium/pr-preview/pr-1366/src/components/renderer/LayoutRenderer.js\":\"6f40637722744595\",\"/knowledge-medium/pr-preview/pr-1366/src/components/renderer/MarkdownContentRenderer.js\":\"f31de48cbc9b124b\",\"/knowledge-medium/pr-preview/pr-1366/src/components/renderer/MissingDataRenderer.js\":\"808ad4f5daec608c\",\"/knowledge-medium/pr-preview/pr-1366/src/components/renderer/PanelRenderer.js\":\"c0509abbe3cda0e8\",\"/knowledge-medium/pr-preview/pr-1366/src/components/renderer/PropertySchemaBlockRenderer.js\":\"2d0c0fe6960dfbac\",\"/knowledge-medium/pr-preview/pr-1366/src/components/renderer/TopLevelRenderer.js\":\"dc2552340f933f25\",\"/knowledge-medium/pr-preview/pr-1366/src/components/renderer/blockGutterMode.js\":\"801b94d4066812c1\",\"/knowledge-medium/pr-preview/pr-1366/src/components/renderer/blockTitleText.js\":\"1d920f10ef7d90cb\",\"/knowledge-medium/pr-preview/pr-1366/src/components/renderer/fieldCreationKeydown.js\":\"faa9c30da4272a3b\",\"/knowledge-medium/pr-preview/pr-1366/src/components/renderer/layoutRootContext.js\":\"fc7732a9efea9c9e\",\"/knowledge-medium/pr-preview/pr-1366/src/components/typeChip/TypeChip.js\":\"7328c9bb24ff46fe\",\"/knowledge-medium/pr-preview/pr-1366/src/components/typeChip/chipStyle.js\":\"ca8f9b1d513c9a74\",\"/knowledge-medium/pr-preview/pr-1366/src/components/ui/anchored-floating.js\":\"8f88147e8b525209\",\"/knowledge-medium/pr-preview/pr-1366/src/components/ui/button.js\":\"d4dcf415d97caf00\",\"/knowledge-medium/pr-preview/pr-1366/src/components/ui/card.js\":\"c8de88c6ce3802df\",\"/knowledge-medium/pr-preview/pr-1366/src/components/ui/checkbox.js\":\"f478ac17b47c8ab4\",\"/knowledge-medium/pr-preview/pr-1366/src/components/ui/collapsible.js\":\"17a99a59a7835d2f\",\"/knowledge-medium/pr-preview/pr-1366/src/components/ui/command.js\":\"dc2c1a424fcace9c\",\"/knowledge-medium/pr-preview/pr-1366/src/components/ui/context-menu.js\":\"6aab71e0a701a6c7\",\"/knowledge-medium/pr-preview/pr-1366/src/components/ui/dialog.js\":\"fa6249a1ce0ea852\",\"/knowledge-medium/pr-preview/pr-1366/src/components/ui/dropdown-menu.js\":\"0e1b8cfe68f41901\",\"/knowledge-medium/pr-preview/pr-1366/src/components/ui/floating-listbox.js\":\"77aa9445da13d10e\",\"/knowledge-medium/pr-preview/pr-1366/src/components/ui/index.js\":\"bc5f7fd437e49530\",\"/knowledge-medium/pr-preview/pr-1366/src/components/ui/input.js\":\"b2cad297006e6db9\",\"/knowledge-medium/pr-preview/pr-1366/src/components/ui/kbd.js\":\"db030de016530cbf\",\"/knowledge-medium/pr-preview/pr-1366/src/components/ui/label.js\":\"f78dee234db79dea\",\"/knowledge-medium/pr-preview/pr-1366/src/components/ui/textarea.js\":\"53aca0f0cb53ac2d\",\"/knowledge-medium/pr-preview/pr-1366/src/components/useEditModeYieldKeepalive.js\":\"4ae3f50af0960dae\",\"/knowledge-medium/pr-preview/pr-1366/src/components/util/BootFallback.js\":\"a53d07ca81214ace\",\"/knowledge-medium/pr-preview/pr-1366/src/components/util/FocusedRowLazyMount.js\":\"358507711e173de5\",\"/knowledge-medium/pr-preview/pr-1366/src/components/util/LazyViewportMount.js\":\"2b7d83c8d88f9f91\",\"/knowledge-medium/pr-preview/pr-1366/src/components/util/LocalDbCorruptionFallback.js\":\"3b1448e4d757a094\",\"/knowledge-medium/pr-preview/pr-1366/src/components/util/error.js\":\"b1e35f8d2d89f0a5\",\"/knowledge-medium/pr-preview/pr-1366/src/components/util/lazyMountRegistry.js\":\"54970ee5116a2a7d\",\"/knowledge-medium/pr-preview/pr-1366/src/components/util/suspense.js\":\"b03bf8353274a64f\",\"/knowledge-medium/pr-preview/pr-1366/src/components/workspace/CreateWorkspaceDialog.js\":\"804170bdfb7b1991\",\"/knowledge-medium/pr-preview/pr-1366/src/components/workspace/PendingInvitations.js\":\"368e449ff82a7150\",\"/knowledge-medium/pr-preview/pr-1366/src/components/workspace/SyncProgress.js\":\"5e151e650e948dbf\",\"/knowledge-medium/pr-preview/pr-1366/src/components/workspace/UnlockProgress.js\":\"6c86697b959d2b30\",\"/knowledge-medium/pr-preview/pr-1366/src/components/workspace/WorkspaceKeyGate.js\":\"453625a34a339225\",\"/knowledge-medium/pr-preview/pr-1366/src/components/workspace/WorkspaceSettingsDialog.js\":\"66c58ca8a79f18f7\",\"/knowledge-medium/pr-preview/pr-1366/src/components/workspace/WorkspaceSwitcher.js\":\"8c49070a5d492129\",\"/knowledge-medium/pr-preview/pr-1366/src/components/workspace/WorkspaceSyncGate.js\":\"f2d7acff7e8c0a23\",\"/knowledge-medium/pr-preview/pr-1366/src/components/workspace/conversion/ConversionFlow.js\":\"0d80e801a8626cb4\",\"/knowledge-medium/pr-preview/pr-1366/src/components/workspace/conversion/ConversionFlowHost.js\":\"8f0cd08730d3d1c7\",\"/knowledge-medium/pr-preview/pr-1366/src/components/workspace/conversion/EncryptionSection.js\":\"29f878b222e15b35\",\"/knowledge-medium/pr-preview/pr-1366/src/components/workspace/conversion/attachmentPrompts.js\":\"eb05c8156762dd73\",\"/knowledge-medium/pr-preview/pr-1366/src/components/workspace/conversion/bundleFolderPrompts.js\":\"637648e7439366f5\",\"/knowledge-medium/pr-preview/pr-1366/src/components/workspace/conversion/conversionFlowDeps.js\":\"50712f1391c5c157\",\"/knowledge-medium/pr-preview/pr-1366/src/components/workspace/conversion/conversionFlowStore.js\":\"00f5b8a2f007e3cb\",\"/knowledge-medium/pr-preview/pr-1366/src/components/workspace/conversion/flowUi.js\":\"1d72a94f0ab0a92c\",\"/knowledge-medium/pr-preview/pr-1366/src/components/workspace/conversion/useConversionRun.js\":\"0debdd27672540a5\",\"/knowledge-medium/pr-preview/pr-1366/src/components/workspace/keyUi.js\":\"361cfd9ee789b839\",\"/knowledge-medium/pr-preview/pr-1366/src/components/workspace/useCloseOnKeyLoss.js\":\"4b646507e8bcdd62\",\"/knowledge-medium/pr-preview/pr-1366/src/components/workspace/useCloseOnServerE2ee.js\":\"a2f67448b83980d7\",\"/knowledge-medium/pr-preview/pr-1366/src/components/workspace/workspaceUnlocked.js\":\"0601519a5c5d1c86\",\"/knowledge-medium/pr-preview/pr-1366/src/context/backgroundSubtree.js\":\"b5e623921d2cd0a9\",\"/knowledge-medium/pr-preview/pr-1366/src/context/block.js\":\"005328d50b590455\",\"/knowledge-medium/pr-preview/pr-1366/src/context/layoutWsContext.js\":\"c33b0c4c9749e668\",\"/knowledge-medium/pr-preview/pr-1366/src/context/propertyDisplay.js\":\"5b977d3985b6ca63\",\"/knowledge-medium/pr-preview/pr-1366/src/context/repo.js\":\"cb4d602c337eba47\",\"/knowledge-medium/pr-preview/pr-1366/src/data/aliasClaim.js\":\"be1d8d0aee7c7a54\",\"/knowledge-medium/pr-preview/pr-1366/src/data/aliasSeatNamespace.js\":\"09f1ee0f8c9378d9\",\"/knowledge-medium/pr-preview/pr-1366/src/data/api/blockData.js\":\"6c3af5239dfb9d22\",\"/knowledge-medium/pr-preview/pr-1366/src/data/api/blockType.js\":\"b8b8ff29b5667892\",\"/knowledge-medium/pr-preview/pr-1366/src/data/api/changeScope.js\":\"26c05928f6e992cb\",\"/knowledge-medium/pr-preview/pr-1366/src/data/api/codecs.js\":\"37077f0b4ae75638\",\"/knowledge-medium/pr-preview/pr-1366/src/data/api/derivedData.js\":\"c6d053f1d7d78962\",\"/knowledge-medium/pr-preview/pr-1366/src/data/api/errors.js\":\"f1d6f018f409d9b7\",\"/knowledge-medium/pr-preview/pr-1366/src/data/api/events.js\":\"c18bd841cae88db7\",\"/knowledge-medium/pr-preview/pr-1366/src/data/api/handle.js\":\"bcb5809c68230e06\",\"/knowledge-medium/pr-preview/pr-1366/src/data/api/index.js\":\"34356431745ec478\",\"/knowledge-medium/pr-preview/pr-1366/src/data/api/mutator.js\":\"d69fea523e744acf\",\"/knowledge-medium/pr-preview/pr-1366/src/data/api/processor.js\":\"1ad63b54bc0921d7\",\"/knowledge-medium/pr-preview/pr-1366/src/data/api/propertySchema.js\":\"1b6e8259ea73e194\",\"/knowledge-medium/pr-preview/pr-1366/src/data/api/query.js\":\"b031597ecf42b190\",\"/knowledge-medium/pr-preview/pr-1366/src/data/api/sameTxProcessor.js\":\"2f0b1b80270f3a17\",\"/knowledge-medium/pr-preview/pr-1366/src/data/api/schema.js\":\"bcb5809c68230e06\",\"/knowledge-medium/pr-preview/pr-1366/src/data/api/tx.js\":\"bcb5809c68230e06\",\"/knowledge-medium/pr-preview/pr-1366/src/data/api/typedBlockQuery.js\":\"a391384a9cd93b06\",\"/knowledge-medium/pr-preview/pr-1366/src/data/api/user.js\":\"c5dda79ae244215b\",\"/knowledge-medium/pr-preview/pr-1366/src/data/api/valuePresetCore.js\":\"94ccacf2e424c07d\",\"/knowledge-medium/pr-preview/pr-1366/src/data/api/valuePresets.js\":\"28b9fcaa7f453f6b\",\"/knowledge-medium/pr-preview/pr-1366/src/data/attachmentCleanerIOVerb.js\":\"bb6447ac1a3dee8d\",\"/knowledge-medium/pr-preview/pr-1366/src/data/block.js\":\"d098a47e96889504\",\"/knowledge-medium/pr-preview/pr-1366/src/data/blockCache.js\":\"eb89ab1f88a6cf54\",\"/knowledge-medium/pr-preview/pr-1366/src/data/blockId.js\":\"b3bbc7e2bf6be207\",\"/knowledge-medium/pr-preview/pr-1366/src/data/blockLiveness.js\":\"80b842d70d84cc6e\",\"/knowledge-medium/pr-preview/pr-1366/src/data/blockMerge.js\":\"5d61fe1bdabe6d00\",\"/knowledge-medium/pr-preview/pr-1366/src/data/blockSchema.js\":\"6d641ade8776b64e\",\"/knowledge-medium/pr-preview/pr-1366/src/data/blockTypeLookup.js\":\"3aa20199eede7c6a\",\"/knowledge-medium/pr-preview/pr-1366/src/data/blockTypes.js\":\"a3d4dc6fc47f2b39\",\"/knowledge-medium/pr-preview/pr-1366/src/data/childrenView.js\":\"56a6018d00e072fe\",\"/knowledge-medium/pr-preview/pr-1366/src/data/clientContext.js\":\"bb76661f6d368b2f\",\"/knowledge-medium/pr-preview/pr-1366/src/data/dbFileSiblings.js\":\"ff8d7f6f5866fcea\",\"/knowledge-medium/pr-preview/pr-1366/src/data/definitionSeeds.js\":\"c1d24cc270b5ff88\",\"/knowledge-medium/pr-preview/pr-1366/src/data/derivedIds.js\":\"fa9394f6783beaae\",\"/knowledge-medium/pr-preview/pr-1366/src/data/drawnSubtree.js\":\"6244475b3c3f3f97\",\"/knowledge-medium/pr-preview/pr-1366/src/data/facetBridge.js\":\"1e2b77efccd115c7\",\"/knowledge-medium/pr-preview/pr-1366/src/data/facets.js\":\"2460ad3b7b15181d\",\"/knowledge-medium/pr-preview/pr-1366/src/data/globalState.js\":\"1eb30d017bae24cb\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/aliasClaimRederiveProcessor.js\":\"378b28d2f65584f9\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/ancestorBatch.js\":\"9b006d05f4e81d54\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/blockTypeTypeifyProcessor.js\":\"2225c7b5d55e62b4\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/clientSchema.js\":\"9bb5d0bfa871979a\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/commitPipeline.js\":\"429a6d2be748ddfd\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/devAssertions.js\":\"af45054147c706f1\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/firstSync.js\":\"18aacecdc78eee76\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/freshInitialLoad.js\":\"bf86880f1303492b\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/graphBackfillClaim.js\":\"fd6c812bae892ca1\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/handleStore.js\":\"190395cb3b5e674b\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/idleMarkerJobs.js\":\"89fed4ee0ad03ced\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/initialDownload.js\":\"73cb5e8a5fcc7c9b\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/initializeClientDatabase.js\":\"0c8f19767f09567d\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/jsonCanonical.js\":\"0a556d2c567d243f\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/kernelInvalidation.js\":\"aff701adbc314d6c\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/kernelProcessors.js\":\"e89e96df696d0083\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/kernelQueries.js\":\"46cc879b1891d729\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/mergeTypeMembershipProcessor.js\":\"27da74f6ea3a0010\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/normalizeReferencesProcessor.js\":\"7423334eba49f5ca\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/poolInstrumentation.js\":\"592257c988871527\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/processorRunner.js\":\"02fae88683976c1d\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/propertyCellBackfill.js\":\"67872d148f3fe3af\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/propertyChildMint.js\":\"91bf9e75fe5c322e\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/propertyChildrenProcessor.js\":\"3d211d917d37e882\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/propertyDefinitionChangeProcessor.js\":\"28bf9a647ea91f1c\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/propertyDefinitionSynthesis.js\":\"f38da92cc2cc28da\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/propertyKeyScan.js\":\"ed8ef72215cdc94a\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/propertySchemaResolution.js\":\"9d1c0a91e7d79369\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/propertyValueEdits.js\":\"6e9129d133e1eb4f\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/raiseProtocol.js\":\"49a2deb35c3bbdf2\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/readBatch.js\":\"87cd24a13f5290da\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/refProjection.js\":\"08cbbdbd6c61e211\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/referenceTargetLookups.js\":\"96d5234e47a19ccb\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/referenceTargetProcessor.js\":\"59855d1481c0e393\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/replayMerge.js\":\"6db6823486092a7f\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/sqlBinds.js\":\"7e799185902d06a4\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"bd894d9f2636b9b6\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/syncObserver/arrivalProcessors.js\":\"9a960f9cae7fbfdf\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/syncObserver/invalidate.js\":\"d9a7f8ccbea00017\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/syncObserver/materialize.js\":\"ffdea73f32606620\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/syncObserver/observer.js\":\"66a20651808bb4e4\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/syncObserver/reconcile.js\":\"115e81e322582253\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/timingMetrics.js\":\"c5153ff7e69a3d63\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/treeQueries.js\":\"d8b44fd3a736027c\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/txEngine.js\":\"36abddf614ebcb50\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/txSnapshots.js\":\"c76d54b24d400d4c\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/typedBlockQuery.js\":\"4e6397efbecd3e74\",\"/knowledge-medium/pr-preview/pr-1366/src/data/internals/undoManager.js\":\"7585afe95046de27\",\"/knowledge-medium/pr-preview/pr-1366/src/data/invalidation.js\":\"8fdfd06ab3851a59\",\"/knowledge-medium/pr-preview/pr-1366/src/data/kernelDataExtension.js\":\"0661837a785fbb56\",\"/knowledge-medium/pr-preview/pr-1366/src/data/kernelPage.js\":\"3652bcc8755b7817\",\"/knowledge-medium/pr-preview/pr-1366/src/data/kernelValuePresetCores.js\":\"949d33aa22206218\",\"/knowledge-medium/pr-preview/pr-1366/src/data/localDbCorruptionSignal.js\":\"0723834c747d6e32\",\"/knowledge-medium/pr-preview/pr-1366/src/data/localDbStorage.js\":\"b0c3132d276256f7\",\"/knowledge-medium/pr-preview/pr-1366/src/data/localDbVfs.js\":\"3ab9bd350c51288f\",\"/knowledge-medium/pr-preview/pr-1366/src/data/localSchema.js\":\"bb8fcb743f33c2c4\",\"/knowledge-medium/pr-preview/pr-1366/src/data/maintenance.js\":\"b07aa5ebbb8ea4fb\",\"/knowledge-medium/pr-preview/pr-1366/src/data/mergeProperties.js\":\"8055998b0e2f8357\",\"/knowledge-medium/pr-preview/pr-1366/src/data/metricsConsoleHook.js\":\"0130179ae228da18\",\"/knowledge-medium/pr-preview/pr-1366/src/data/migrationsPage.js\":\"6276a2281e225749\",\"/knowledge-medium/pr-preview/pr-1366/src/data/mutators.js\":\"01580cef88ab64bd\",\"/knowledge-medium/pr-preview/pr-1366/src/data/orderKey.js\":\"3a7f616e4470ceeb\",\"/knowledge-medium/pr-preview/pr-1366/src/data/orderKeyPlacement.js\":\"1e397f0753d4674c\",\"/knowledge-medium/pr-preview/pr-1366/src/data/outlineSurface.js\":\"df5e1dcff60a09fe\",\"/knowledge-medium/pr-preview/pr-1366/src/data/pendingEditorContent.js\":\"9b9d3d5f8662f161\",\"/knowledge-medium/pr-preview/pr-1366/src/data/pendingUploadsSql.js\":\"a496d5f7904addc6\",\"/knowledge-medium/pr-preview/pr-1366/src/data/pluginStateExtensions.js\":\"4449c691f5831aa0\",\"/knowledge-medium/pr-preview/pr-1366/src/data/powerSyncLogger.js\":\"43bb02cf19c9f6da\",\"/knowledge-medium/pr-preview/pr-1366/src/data/projectorRuntime.js\":\"73984f061b52b71a\",\"/knowledge-medium/pr-preview/pr-1366/src/data/properties.js\":\"f7f43f34c9252f2c\",\"/knowledge-medium/pr-preview/pr-1366/src/data/propertiesPage.js\":\"4617f9ae9454ba5d\",\"/knowledge-medium/pr-preview/pr-1366/src/data/propertyChildren.js\":\"b34a9e3083ba3f1e\",\"/knowledge-medium/pr-preview/pr-1366/src/data/propertyDefinitionFanout.js\":\"65a053e22754b172\",\"/knowledge-medium/pr-preview/pr-1366/src/data/propertyDefinitionMetadata.js\":\"31fa5b95ff5d07e7\",\"/knowledge-medium/pr-preview/pr-1366/src/data/propertyDefinitionRegistry.js\":\"1b6b633878b54821\",\"/knowledge-medium/pr-preview/pr-1366/src/data/propertyDisplayMode.js\":\"460de30cbc26909e\",\"/knowledge-medium/pr-preview/pr-1366/src/data/propertyRowCreation.js\":\"98960b028b57e214\",\"/knowledge-medium/pr-preview/pr-1366/src/data/propertySchemaCreation.js\":\"96871f5c2da2237b\",\"/knowledge-medium/pr-preview/pr-1366/src/data/propertySeeds.js\":\"c9ee6fa39fc0c68e\",\"/knowledge-medium/pr-preview/pr-1366/src/data/recentsPage.js\":\"34ff24d0110f2c4d\",\"/knowledge-medium/pr-preview/pr-1366/src/data/refTargetComparableProperty.js\":\"990045dd09e4b903\",\"/knowledge-medium/pr-preview/pr-1366/src/data/referenceBlock.js\":\"fa6fee6004da1d27\",\"/knowledge-medium/pr-preview/pr-1366/src/data/rejectedUploads.js\":\"46a69df05bfdbaf7\",\"/knowledge-medium/pr-preview/pr-1366/src/data/releasePowerSyncConnection.js\":\"a5e26ba91f940830\",\"/knowledge-medium/pr-preview/pr-1366/src/data/repo.js\":\"67ecf8a4c6b0d2ce\",\"/knowledge-medium/pr-preview/pr-1366/src/data/repoProvider.js\":\"8a6f287140d193f0\",\"/knowledge-medium/pr-preview/pr-1366/src/data/rowProperty.js\":\"dcc78520869ac241\",\"/knowledge-medium/pr-preview/pr-1366/src/data/searchFilter.js\":\"08e717d16ffffc11\",\"/knowledge-medium/pr-preview/pr-1366/src/data/seedIdentityLedger.js\":\"245876071a634fca\",\"/knowledge-medium/pr-preview/pr-1366/src/data/stateBlocks.js\":\"07f8e7ae59097b46\",\"/knowledge-medium/pr-preview/pr-1366/src/data/structuralEditPolicy.js\":\"ce11d78116b174bd\",\"/knowledge-medium/pr-preview/pr-1366/src/data/structuralInsert.js\":\"713a9b81952dde53\",\"/knowledge-medium/pr-preview/pr-1366/src/data/subtreeDelete.js\":\"191128f190aeefe0\",\"/knowledge-medium/pr-preview/pr-1366/src/data/syncStreamLock.js\":\"fe16b20b9cd438b9\",\"/knowledge-medium/pr-preview/pr-1366/src/data/syncedTableSqlRecognizer.js\":\"a8e9e27c9344628f\",\"/knowledge-medium/pr-preview/pr-1366/src/data/syncedTableWriteGuard.js\":\"4be65bff8bb6fbbd\",\"/knowledge-medium/pr-preview/pr-1366/src/data/targets.js\":\"e55ec3e5c7c18961\",\"/knowledge-medium/pr-preview/pr-1366/src/data/typeColors.js\":\"54366665e05ac51f\",\"/knowledge-medium/pr-preview/pr-1366/src/data/typeDefinitionMetadata.js\":\"e896e5204ede9945\",\"/knowledge-medium/pr-preview/pr-1366/src/data/typeDefinitionRegistry.js\":\"7872c0060f244dae\",\"/knowledge-medium/pr-preview/pr-1366/src/data/typeExtraction.js\":\"7de5a7221c2679f0\",\"/knowledge-medium/pr-preview/pr-1366/src/data/typeInitialValues.js\":\"775bdc0a83dfafbc\",\"/knowledge-medium/pr-preview/pr-1366/src/data/typePropertyGroups.js\":\"f4897dc3726b48cd\",\"/knowledge-medium/pr-preview/pr-1366/src/data/typeSeeds.js\":\"a95063a399814cde\",\"/knowledge-medium/pr-preview/pr-1366/src/data/typeTagger.js\":\"d16cc15d47f2dc06\",\"/knowledge-medium/pr-preview/pr-1366/src/data/typedRecords.js\":\"27de571740e2eac2\",\"/knowledge-medium/pr-preview/pr-1366/src/data/typesPage.js\":\"cacb0d2bff1a93a6\",\"/knowledge-medium/pr-preview/pr-1366/src/data/userPrefs.js\":\"58b007b6dbf67b55\",\"/knowledge-medium/pr-preview/pr-1366/src/data/userSchemasService.js\":\"6535e34038b9c4bc\",\"/knowledge-medium/pr-preview/pr-1366/src/data/userTypesService.js\":\"2e44ea1a5f81ae0a\",\"/knowledge-medium/pr-preview/pr-1366/src/data/valuePresetRegistry.js\":\"be7e4e319a50e1be\",\"/knowledge-medium/pr-preview/pr-1366/src/data/visibleChildren.js\":\"791ad8ddf85e9585\",\"/knowledge-medium/pr-preview/pr-1366/src/data/workspaceConversion.js\":\"c2544699d01ed342\",\"/knowledge-medium/pr-preview/pr-1366/src/data/workspaceFirstSync.js\":\"f78a1a85a5114f10\",\"/knowledge-medium/pr-preview/pr-1366/src/data/workspaceIdNamespace.js\":\"99c5581038ccfd03\",\"/knowledge-medium/pr-preview/pr-1366/src/data/workspaceSchema.js\":\"773ec3da2ff53047\",\"/knowledge-medium/pr-preview/pr-1366/src/data/workspaces.js\":\"8818ce9467afe85d\",\"/knowledge-medium/pr-preview/pr-1366/src/data/writeAheadLog.js\":\"bce490d29e8774f4\",\"/knowledge-medium/pr-preview/pr-1366/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1366/src/editor/BlockPasteShellDecorator.js\":\"e9300d933cc1aac1\",\"/knowledge-medium/pr-preview/pr-1366/src/editor/atTrigger.js\":\"c5971e2b01b2ada9\",\"/knowledge-medium/pr-preview/pr-1366/src/editor/autocomplete.js\":\"3015e0d1de7fd802\",\"/knowledge-medium/pr-preview/pr-1366/src/editor/codeMirrorExtensions.js\":\"fb0c41506a16e06c\",\"/knowledge-medium/pr-preview/pr-1366/src/editor/contentFlush.js\":\"d53f37e52d68cbb9\",\"/knowledge-medium/pr-preview/pr-1366/src/editor/defaultInteractions.js\":\"d4bbba9b15389396\",\"/knowledge-medium/pr-preview/pr-1366/src/editor/editSettleSignal.js\":\"1b10329627d7d9a5\",\"/knowledge-medium/pr-preview/pr-1366/src/editor/insertImage.js\":\"af98334ba425a99a\",\"/knowledge-medium/pr-preview/pr-1366/src/editor/referenceCompletionRange.js\":\"1c22cb9314044fe6\",\"/knowledge-medium/pr-preview/pr-1366/src/editor/referenceTargetTypes.js\":\"da663b3e86848dd0\",\"/knowledge-medium/pr-preview/pr-1366/src/editor/syntaxContext.js\":\"a1cefc388293f2c1\",\"/knowledge-medium/pr-preview/pr-1366/src/editor/triggerMatch.js\":\"4c885b5e8221d668\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/AppRuntimeProvider.js\":\"8420861fbe27faff\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/BlockFocusShellDecorator.js\":\"e5f70c9a77546c94\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/ExtensionRenderBoundary.js\":\"31ae629db37817f8\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/PanelContentRecovery.js\":\"269a747580716191\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/apiCatalog.js\":\"e4e17aff7347a7ad\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/appRuntimeController.js\":\"48ab1141b49bd62f\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/approveExtensionHere.js\":\"b170ee0fa792afee\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/armedCutAppMount.js\":\"e2af59ce6571f386\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/batchableKeyedStore.js\":\"f6bf827c0e112575\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/blockInteraction.js\":\"6b63dd8954a00a62\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/blockSelectionAction.js\":\"5590b1a8f1e94dc1\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/buildApprovalRecord.js\":\"d25ab94c359f2a95\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/compileExtensionModule.js\":\"d25d867268fcc303\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/compiledModuleCache.js\":\"bb910e429ad7b254\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/continuousGestures.js\":\"825c2d12904e06f3\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/core.js\":\"5750d2bf8cd007ae\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/defaultRenderers.js\":\"70e16eddb5755290\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/definitionFanoutAppMount.js\":\"17833182c1605303\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/dialogAppMount.js\":\"2841e83bf3c9a9f7\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/dynamicExtensionSeeds.js\":\"08c74abbe1a5d0be\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/dynamicExtensions.js\":\"c89663f74b4f3148\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/exampleExtensions.js\":\"7e0c9d70943e4014\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/extensionApprovalStatus.js\":\"ee4833cbb089aa8b\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/extensionImportPolicy.js\":\"c289c3787c15854f\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/extensionLoadErrorToast.js\":\"c5bd8880127d4a9e\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/extensionLoadErrors.js\":\"f37382b8714f4d78\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/extensionLookup.js\":\"2df552fbe7bf7123\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/extensionToggles.js\":\"43705b9b56cdcdf5\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/extensionUtilitiesCss.js\":\"a782e2fdd457987b\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/kernelPageDeletionGuard.js\":\"c9432d00373a0acd\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/liveRuntime.js\":\"f0c5b2c17056be9f\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/normalizeExtensionSource.js\":\"15f7452ec63843ff\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/openExtensionsSettings.js\":\"d6084baab929c01b\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/overridesCache.js\":\"5285d4e7ea0aaafb\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/pluginIds.js\":\"bb18d4e061cacf99\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/processorRejectionToast.js\":\"a24482f620829d3d\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/runtimeActions.js\":\"a98a6f953f942929\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/runtimeContext.js\":\"df1de9f96eda9f74\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/staticAppExtensions.js\":\"22acafd903fad588\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/staticDataExtensions.js\":\"9271e6c8a2fb2aeb\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/toastAppMount.js\":\"2fe2a91784c9df02\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/transpileExtension.js\":\"a35c348b5f3811f1\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/useOverrides.js\":\"c4613edf90328ffa\",\"/knowledge-medium/pr-preview/pr-1366/src/extensions/useShortcutSurfaceActivations.js\":\"0e1303fa75879d76\",\"/knowledge-medium/pr-preview/pr-1366/src/facets/discoverToggleTree.js\":\"3a0fda03339ac94f\",\"/knowledge-medium/pr-preview/pr-1366/src/facets/facet.js\":\"d5864cee2ee130f7\",\"/knowledge-medium/pr-preview/pr-1366/src/facets/resolveAppRuntime.js\":\"a6c569f8efd2da44\",\"/knowledge-medium/pr-preview/pr-1366/src/facets/runtimeEvents.js\":\"5bf5bfa161525be8\",\"/knowledge-medium/pr-preview/pr-1366/src/facets/togglable.js\":\"ce0118f5690c291a\",\"/knowledge-medium/pr-preview/pr-1366/src/facets/variantFacet.js\":\"dac6165e1f4822d0\",\"/knowledge-medium/pr-preview/pr-1366/src/facets/verbFacet.js\":\"49b99409d2befa89\",\"/knowledge-medium/pr-preview/pr-1366/src/hooks/block.js\":\"c255f4d447e7fb41\",\"/knowledge-medium/pr-preview/pr-1366/src/hooks/focusedChild.js\":\"2af1adb6d5d10c2c\",\"/knowledge-medium/pr-preview/pr-1366/src/hooks/propertySchemas.js\":\"b7703cb96e240e83\",\"/knowledge-medium/pr-preview/pr-1366/src/hooks/typeRegistry.js\":\"9e23ed8e279c442c\",\"/knowledge-medium/pr-preview/pr-1366/src/hooks/useAncestorCrumbs.js\":\"d9afb41877120444\",\"/knowledge-medium/pr-preview/pr-1366/src/hooks/useAutocompleteListbox.js\":\"37a611d70a825be9\",\"/knowledge-medium/pr-preview/pr-1366/src/hooks/useDebouncedSearch.js\":\"6f5ac57c01832668\",\"/knowledge-medium/pr-preview/pr-1366/src/hooks/useDebouncedValue.js\":\"55b60d5e5b82fe55\",\"/knowledge-medium/pr-preview/pr-1366/src/hooks/useFacetValue.js\":\"73e92db5a6a55de8\",\"/knowledge-medium/pr-preview/pr-1366/src/hooks/useIsFocalRender.js\":\"8692e25a59b6f8e9\",\"/knowledge-medium/pr-preview/pr-1366/src/hooks/useIsReadOnly.js\":\"cd022c99d1a61f4f\",\"/knowledge-medium/pr-preview/pr-1366/src/hooks/useMaterializeBacklog.js\":\"72277b1f5f7f531b\",\"/knowledge-medium/pr-preview/pr-1366/src/hooks/useMinuteClock.js\":\"c031cb358b0f31c4\",\"/knowledge-medium/pr-preview/pr-1366/src/hooks/usePanelLayoutProjection.js\":\"0c262cc928cf7a03\",\"/knowledge-medium/pr-preview/pr-1366/src/hooks/usePendingInvitations.js\":\"64785819d38c7b4f\",\"/knowledge-medium/pr-preview/pr-1366/src/hooks/useRendererRegistry.js\":\"ed6cc6a40e51b2cf\",\"/knowledge-medium/pr-preview/pr-1366/src/hooks/useRetainedFieldRows.js\":\"04fe22ba2bc00f88\",\"/knowledge-medium/pr-preview/pr-1366/src/hooks/useWorkspaces.js\":\"fae17ebe7b3bb98d\",\"/knowledge-medium/pr-preview/pr-1366/src/lib/utils.js\":\"e52276b2a8a85b15\",\"/knowledge-medium/pr-preview/pr-1366/src/main.js\":\"8de9e1f99102b09c\",\"/knowledge-medium/pr-preview/pr-1366/src/markdown/MarkdownImage.js\":\"0c97e8ea5d3956e4\",\"/knowledge-medium/pr-preview/pr-1366/src/markdown/blockSeparators.js\":\"fe6ff3b4a43078ad\",\"/knowledge-medium/pr-preview/pr-1366/src/markdown/context.js\":\"7785a20b822f3573\",\"/knowledge-medium/pr-preview/pr-1366/src/markdown/defaultMarkdownExtension.js\":\"837578698d29fe4c\",\"/knowledge-medium/pr-preview/pr-1366/src/markdown/extensions.js\":\"798f0603a5f0e535\",\"/knowledge-medium/pr-preview/pr-1366/src/markdown/renderMarkdownHtml.js\":\"c1b131fb02e18ead\",\"/knowledge-medium/pr-preview/pr-1366/src/minimal-editor.js\":\"616636e5dd5c88d1\",\"/knowledge-medium/pr-preview/pr-1366/src/paste/armedCut.js\":\"143688c517933773\",\"/knowledge-medium/pr-preview/pr-1366/src/paste/captureMediaVerb.js\":\"e324f8b847bdb13e\",\"/knowledge-medium/pr-preview/pr-1366/src/paste/clipboard.js\":\"50a2dc311aa4df15\",\"/knowledge-medium/pr-preview/pr-1366/src/paste/decision.js\":\"fb41a654eb2df066\",\"/knowledge-medium/pr-preview/pr-1366/src/paste/operations.js\":\"fe83265d47ef09ad\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/account-header/AccountHeaderItem.js\":\"774671d4b444c980\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/account-header/index.js\":\"b0331bae26935333\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"f584f338819a5605\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-dispatch-companion/askAgent.js\":\"26da9988be1db213\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-dispatch-companion/askedStore.js\":\"7ca9e6d17e4329bf\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"8fa750e189b9a7d7\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-dispatch-companion/chipState.js\":\"53dedec3a3ecedbd\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-dispatch-companion/dataExtension.js\":\"685f28510abce586\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-dispatch-companion/index.js\":\"4ef370b65139f08b\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"5c600e2ae4cb678c\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-dispatch-companion/retryAgent.js\":\"668cc640c5c86b6e\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-dispatch-companion/schema.js\":\"135c856f81ebe305\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/AgentTokensDialog.js\":\"b637c3ab34054c4a\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/BridgePairingDialog.js\":\"dd62e77d9347cf78\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/addMedia.js\":\"4c82031dab978458\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/agentViews/backlinks.js\":\"3775269b3692eb73\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/agentViews/block.js\":\"4a0d3a8b739ce11b\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/agentViews/context.js\":\"3831103549f3000b\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/agentViews/displayIds.js\":\"cf008dee35afbee4\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/agentViews/index.js\":\"6addb58d1aca23b4\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/agentViews/outline.js\":\"1cec16cd862fa6a7\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/agentViews/properties.js\":\"79151696295e487e\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/agentViews/refs.js\":\"7b3c44aa2031914f\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"974a9671146d9d02\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/agentViews/search.js\":\"2d8e00ad634e76ca\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/agentViews/shared.js\":\"f85d46acccfebe71\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"fea1fb6b7f4c3980\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/agentViews/text.js\":\"de79ad2d55d58d3c\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/agentWrites.js\":\"b53f741d353acfb1\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/authoringCatalog.js\":\"ac1e2b0526fd03e6\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/blockRefTargets.js\":\"b3360ef83a420877\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/bridge.js\":\"49937a486f1457b6\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/bridgeLoop.js\":\"2291aeea9d757850\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/changeHistory.js\":\"0aba584b5a987b36\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/commands.js\":\"7c62621ee03f2eb1\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/commentsCommands.js\":\"80651477f1a51ff1\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/dataExtension.js\":\"6e91df7b643ba024\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/dataModelGuide.js\":\"e495d9516f0460c9\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/dayPropertyInputs.js\":\"204767a90db83d67\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/describeRuntime.js\":\"39c1d46450dd1f4a\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/extensionLint.js\":\"f5f0e8525b0a27d9\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/grainAudit.js\":\"2627ec7620708cd6\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/healthCommand.js\":\"a1da32118d6ae67b\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/index.js\":\"75e927967d625585\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/presetIdentity.js\":\"5388faa0ea9d68be\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"d014689f18cf2ab4\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/readMedia.js\":\"1b7d2fb52f462950\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/schema.js\":\"2bdef3ebb47de161\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/serialization.js\":\"4c2c97d4e6009961\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/targets.js\":\"4ba9bc6fab2a57f1\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/tokens.js\":\"39497d75df82dc4b\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/watchEvents.js\":\"da325c7430ba9327\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/workspaceGuard.js\":\"cf99e787c5394b31\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/agent-runtime/writeCommands.js\":\"63e65729baa8b06e\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/alias/AliasCollisionToast.js\":\"077287dc9b2f7e7e\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/alias/DuplicateNameBanner.js\":\"a087ef64b323337c\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/alias/collisionMerge.js\":\"e2c92b134bc3a666\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/alias/dataExtension.js\":\"aaf503f809563620\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/alias/index.js\":\"526da39f8ceffdff\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/alias/mergeCollisionAction.js\":\"d7c7598948806a97\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/alias/pageStyling.js\":\"3dd695c2be6ed8f8\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/alias/rejectionToast.js\":\"63749850384c3de1\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/alias/syncProcessor.js\":\"ae4360911c0dbdad\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/actions.js\":\"6fdc99b7e6234e34\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/addComment.js\":\"fc10510ace260458\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/anchor.js\":\"8a4f3e9e55bd6956\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/anchorState.js\":\"1a35702f864a9cc9\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/commentLinks.js\":\"6e8d9e0aaaf60651\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/confirmThreadDeletion.js\":\"411b95f957f61369\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/container.js\":\"14fb09a7a93ae6da\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/dataExtension.js\":\"38480792406bef91\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/deleteComment.js\":\"2e1ad164c511fdd2\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/highlights.js\":\"f0f18fc084047391\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/index.js\":\"184b1de30a81acb9\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/linkedCommentsPill.js\":\"4c4b880bc1c283b9\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/margin.js\":\"273183fdb53571b0\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/marginAnchorLinks.js\":\"04f5bd49c092e5f6\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/marginSchema.js\":\"edb215027e0d1e56\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/newComment.js\":\"b09f227feb9b5146\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/ownThreadPicker.js\":\"c21751a4c8bd19d9\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/placement.js\":\"031fd2b904fbb158\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/queries.js\":\"344dfcf8ac4c6c2c\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/quotePosition.js\":\"d740646bcd814bf8\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/quotedIn.js\":\"957becdbd37e0425\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/quotedRange.js\":\"5e88393cbedf9dce\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/rangeRefs.js\":\"7b9a0d9169563e6f\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/readHighlights.js\":\"8bfb30743b96892e\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/readSelection.js\":\"fa5a8fe58e49d544\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/readSelectionUi.js\":\"b60b795c15879675\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/reanchor.js\":\"68b2dfb2e9c57ef3\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/schema.js\":\"4f78502209fad21b\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/scope.js\":\"23d233e18107918f\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/scopeThreads.js\":\"406bad432a7e9d59\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/splitRetarget.js\":\"61bfc9fd1444652c\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/suggestionCard.js\":\"981ef5b001786ab8\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/suggestions.js\":\"80c9b7196d5c8570\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/summaries.js\":\"3dbd8cfbd26356e4\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/summaryBatch.js\":\"4dec304ac569257f\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/surface.js\":\"b4840c54f56b54fa\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/threadNavigation.js\":\"163c7e27be16638d\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/threads.js\":\"f5c5d3ece8ed4483\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/ui.js\":\"62435943a29eb849\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/annotations/uiStore.js\":\"52cb1aea0eb06a23\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/app-intents/appIntents.js\":\"6b5170384a60b3c0\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/app-intents/index.js\":\"d4d8a9daf1aef942\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/app-update-prompt/index.js\":\"1321c6d5665d8264\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/app-update-prompt/status.js\":\"4730bbc52c89580c\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"07b0322c934cdc27\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/MediaBlockRenderer.js\":\"3834df0ca1f01f72\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/MediaDownLaneReplicator.js\":\"c6f44e5405049d3e\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/MediaUploadReconciler.js\":\"e86e6881c87c5fc2\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/assetDownLane.js\":\"4c04f8d9f533370c\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/assetResolver.js\":\"fdf6d392a3e6f73e\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/assetUpload.js\":\"d17bd164ebda1849\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/attachmentCleanerIO.js\":\"8d410bdf8c6f861c\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/audit/supabaseAuditIO.js\":\"a44ebf81446184ce\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/blobStore.js\":\"0325c024fc4c2780\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/browserMedia.js\":\"c5a523f0486fae16\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/byteStore.js\":\"bdf8c687ff2bf5b9\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/cleanerIO.js\":\"1741b335623c8449\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/cleanupAttachments.js\":\"67149fcd78d5e400\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/dataExtension.js\":\"7bab34b51c099ed0\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/downLane.js\":\"ae4d7c1c15317e58\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/index.js\":\"83d24eee95219231\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/insertImageContribution.js\":\"467e4f49697514f5\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/laneArming.js\":\"85f39a79e1fb6c77\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/laneLock.js\":\"e5d7e9df4022ce8f\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/mediaBlock.js\":\"da80df9dd9990472\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/mediaCapture.js\":\"08ff2f66d95d9a07\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/mediaLanes.js\":\"eac247fa0bdbe92c\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/mediaViewers.js\":\"9e25412215fa0be3\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/mediaViewersFacet.js\":\"3ae23d294bb399c7\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/pasteCapture.js\":\"8e169814b027d71e\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/resolver.js\":\"ac2f177e73a5a118\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/retryUploadsAction.js\":\"ffcbb595834b7aac\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/storagePaths.js\":\"de326b64941329bc\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/uploadDrain.js\":\"d7055dfce8b1c284\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/uploadLaneStatus.js\":\"40bed4f822f90d58\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/uploadReconcile.js\":\"e774c9958e61f1b8\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/uploadRecovery.js\":\"ef5115b1affeb433\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/uploadStore.js\":\"61b65cc05ffc181d\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/attachments/useAssetObjectUrl.js\":\"208dc2d84a313ecb\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"2153c1ead404b88e\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/backlinks-view/BacklinksViewSection.js\":\"2ef17ccd16a3ecf3\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/backlinks-view/facet.js\":\"87d5d3e92d3e91d5\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/backlinks-view/index.js\":\"58d6dd07755e2607\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/backlinks-view/prop.js\":\"d68d45115a83589e\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/backlinks/BacklinkFilters.js\":\"fd29bf87993ead9f\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"39291ba5a4d8903c\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/backlinks/BlockEntry.js\":\"29493dedca809e57\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/backlinks/LinkedReferences.js\":\"e217a63c345a7f5c\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"2bee66df497bc0e8\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/backlinks/dailyNoteDefaults.js\":\"db5d054fa07823aa\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/backlinks/dataExtension.js\":\"c5db8f05a98a3c45\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/backlinks/edgeExclusions.js\":\"14db2d24f0a8de1d\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/backlinks/filterProperty.js\":\"6f6a39f6e20d3923\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/backlinks/index.js\":\"5229f837f55aef02\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"ea5c5fe986161288\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/backlinks/inline-counts/applies.js\":\"f91d93463545a780\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/backlinks/inline-counts/countQuery.js\":\"0f410e94189a1ccd\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/backlinks/inline-counts/expansionStore.js\":\"2483e68f5bd68f6d\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/backlinks/inline-counts/index.js\":\"1239ec0a3a28d372\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"27f3bb806ae561fd\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/backlinks/presentationInvalidation.js\":\"9096937fc002e681\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/backlinks/propertyEditorOverride.js\":\"9cb3ab179a3207e2\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/backlinks/propertyFilter.js\":\"c488485bfb9e126e\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/backlinks/query.js\":\"c33d215124997395\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/backlinks/resolveFilter.js\":\"f0ee03f8790d052e\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/backlinks/sourceBatch.js\":\"4b8537b90954b9dd\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/backlinks/sources.js\":\"db47661112f02817\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/backlinks/useBacklinks.js\":\"27e4bb8e44392e6b\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"3ea117ab67175d5c\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/birthday/BirthdayCelebration.js\":\"83e1f7db12f84edd\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/birthday/BirthdayOverlay.js\":\"6d1bc863aab67870\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/birthday/gate.js\":\"9f7ff9f4edbd1957\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/birthday/index.js\":\"63e29cf004538044\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/birthday/wolfTheme.js\":\"831db06728fbdcaa\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/block-drag/BlockDragLayer.js\":\"6d821577fd0da5ba\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/block-drag/dragController.js\":\"4e39f14bd924d0aa\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/block-drag/dropTarget.js\":\"87c37aaa79b886e9\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/block-drag/index.js\":\"4d5dc8b085214523\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/block-drag/projection.js\":\"e4cddc7271deaa63\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/block-info/BlockMetaCard.js\":\"69ac65dbd3d0702a\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/block-info/index.js\":\"09785610389b1c9f\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/block-tagging/AddTagDialog.js\":\"3265d0ade4642eb4\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"5aa1d6cde2246968\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/block-tagging/TagNameIssueHint.js\":\"8eb997483534338d\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/block-tagging/addTagAction.js\":\"99769eb7f241172b\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/block-tagging/appendTag.js\":\"bfaa113371cbd376\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/block-tagging/config.js\":\"699f26e48c4f09d0\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/block-tagging/dataExtension.js\":\"1e5c3e7ba78d3803\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/block-tagging/index.js\":\"bcb7d9d9942c8116\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/block-tagging/propertyEditorOverride.js\":\"5405b24deb856948\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/breadcrumbs/BreadcrumbList.js\":\"09fa453a9b064dc3\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"98c3dcbe65ec5a8e\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/breadcrumbs/Breadcrumbs.js\":\"18db0f4d5f8a3cd6\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"2059be38aecbebcc\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"30ed10d16e93e573\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/breadcrumbs/index.js\":\"f4173fc5b8223eee\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"495f0d580a26271f\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/character-counter/CharacterCountItem.js\":\"50c210293b34ffe3\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/character-counter/ProfilePropertyEditor.js\":\"24f76235be7ed712\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/character-counter/actions.js\":\"9e34aa195f7dbc72\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/character-counter/blockType.js\":\"05be4b470d189ca5\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/character-counter/charCount.js\":\"9b8fab9e4384795b\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/character-counter/dataExtension.js\":\"a50b0ce4e5c58b7c\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/character-counter/index.js\":\"03ba5d5001bc078e\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/character-counter/profiles.js\":\"1b6122a9686a2567\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/character-counter/properties.js\":\"ed9118e1c5af19fc\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/character-counter/subtree.js\":\"a8ded1a774d0efd8\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/character-counter/textCounts.js\":\"52b67b36199b4101\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/colemak-keybindings/index.js\":\"f17b17ee007e1b5f\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/command-palette/CommandPalette.js\":\"7d23de375bcff49b\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/command-palette/HeaderItem.js\":\"ee1a189d2c6e2811\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/command-palette/context.js\":\"bca897cbf9608cfc\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/command-palette/index.js\":\"0c495ebe9c4a428b\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/command-palette/selection.js\":\"af101c14d0d3ab9e\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/command-palette/toggleStore.js\":\"4898387779c48f45\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/command-palette/useCommandPaletteActions.js\":\"edd294215db66342\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/contributors/ContributorBadges.js\":\"66d33481568b3c63\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/contributors/ProfilePicture.js\":\"aa39d9875b02d016\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/contributors/author.js\":\"e9847825e56f897c\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/contributors/codeMirrorExtensions.js\":\"05083ee4aa1eb36a\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/contributors/dataExtension.js\":\"bbb06f39a7782c68\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/contributors/index.js\":\"b4ac96e2d236ed4d\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/contributors/mentionAutocomplete.js\":\"72320462e236f994\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/contributors/processor.js\":\"e7977f4ea70b7739\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/contributors/profiles.js\":\"28ddf2663d4952e5\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/contributors/queries.js\":\"a909aa955c48076f\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/contributors/schema.js\":\"452594f265d7fa68\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/contributors/useCommentAuthor.js\":\"7934f48a0d4d608f\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"c18f9314692512e8\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/cursor-follows-scroll/followOrigin.js\":\"99d623143993d274\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/cursor-follows-scroll/index.js\":\"bc83adb180d7dab9\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"d8959e39b7c8f0a6\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"280d7d552b9a8cc7\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/daily-notes/CalendarGrid.js\":\"1654d89b088c581e\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/daily-notes/DailyNotePicker.js\":\"0056adb509078637\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"76cf3445eb56f81f\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/daily-notes/DateNavDecorator.js\":\"4e4625353ac7a1fd\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/daily-notes/DateScrubOverlay.js\":\"7114e9fc4e5020af\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/daily-notes/DayPropertyControl.js\":\"f83ff3c5c41ed460\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/daily-notes/DayValueReferenceControl.js\":\"cad3cc317798f28c\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/daily-notes/HeaderItem.js\":\"6b2261527821ee0b\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/daily-notes/ReschedulePicker.js\":\"c90ca14dce3bcb7e\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/daily-notes/SpreadDatesDialog.js\":\"33372c260e649b29\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/daily-notes/actions.js\":\"88289316b8dabac2\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/daily-notes/blockDateAdapter.js\":\"c4058f1b93df82e9\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/daily-notes/calendar.js\":\"b7e4fa7ecc0bfdb6\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/daily-notes/dailyNotes.js\":\"36de2ce53c6d1134\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/daily-notes/dataExtension.js\":\"07eec1e3c721905a\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/daily-notes/dateScrubActions.js\":\"9b0c2d83f4a50d63\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/daily-notes/dateScrubGesture.js\":\"0476bb4203bb0c90\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/daily-notes/dateScrubGestureActions.js\":\"39e5319382643c36\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/daily-notes/dateScrubRecognizer.js\":\"29f9ae70119e8b11\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/daily-notes/dayProperty.js\":\"6911ea108e24f966\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"270c0eeca15f104e\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/daily-notes/deletionGuard.js\":\"599ef3de8adb29b5\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/daily-notes/dueQuery.js\":\"39955c55273e0c5c\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/daily-notes/index.js\":\"c93682ef3b018906\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/daily-notes/landing.js\":\"74f5e288be60e107\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/daily-notes/localSchema.js\":\"a7720cbbeefa4b58\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/daily-notes/referenceDateAdapter.js\":\"16dd8efdacbc2750\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/daily-notes/rescheduleAction.js\":\"634fca70a0b76255\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/daily-notes/schema.js\":\"1c53e6113854cd0e\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/daily-notes/spreadBlockDates.js\":\"36bb03ad47ca5a30\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/daily-notes/spreadDatesAction.js\":\"d4bb4a00eac106a6\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/daily-notes/today.js\":\"d20467a5f4e97289\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"06b4d7542885700a\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"22ac6b02da4e99b7\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/data-integrity/audit.js\":\"d0b71d16baec8192\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/data-integrity/auditAction.js\":\"4f4127eeb4b75b5d\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/data-integrity/auditRanges.js\":\"470f4cb7b9ac55f2\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/data-integrity/diagnosticsSource.js\":\"6a94080998d44e90\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/data-integrity/divergenceScan.js\":\"a5e6abb61858475f\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/data-integrity/index.js\":\"97ebf57c194d5824\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/data-integrity/propertyChildrenChecks.js\":\"42f3340f58f2ac28\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/data-integrity/referencesMirror.js\":\"beb44c841582885d\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/data-integrity/rowJson.js\":\"63ae63ccd09a8f37\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/data-integrity/schedule.js\":\"2562ffa8df57b216\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/data-integrity/store.js\":\"75da7f1bfeab21d3\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/db-maintenance/action.js\":\"e47681e6a42ea4b0\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/db-maintenance/index.js\":\"2870e359c94a891a\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/db-maintenance/plugin.js\":\"722859815a0081d8\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"bf9df3e52fff0ab5\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/db-mirror/actions.js\":\"7365bb230bd06291\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/db-mirror/changeMarker.js\":\"dfe2c98bef5d0901\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/db-mirror/diagnostics.js\":\"b58e2b6848fbf57c\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/db-mirror/fileSystemAccess.js\":\"f1f551b53b005dd0\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/db-mirror/filenames.js\":\"d47ba0768c7efea7\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/db-mirror/index.js\":\"3c51b9d4589ccfaa\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/db-mirror/mirror.js\":\"aeb2565718355bd3\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/db-mirror/runLock.js\":\"5584b74c3ae3e735\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/db-mirror/runtimeHealth.js\":\"9ba27d0c9bc6f0e3\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/db-mirror/schedule.js\":\"a7b0b2e8d1617559\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/db-mirror/store.js\":\"ceae7d563bb71486\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/default-themes/index.js\":\"df0e278d248f4448\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/default-themes/themes.js\":\"6030c1ebe80f19c3\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/diagnostics/facet.js\":\"c80873dadc09f4ac\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/diagnostics/useDiagnostics.js\":\"e980a37ea714e1f9\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/extension-prompts/dismissals.js\":\"c130a149bd9241c0\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/extension-prompts/index.js\":\"24c80b7da7291e6f\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/extension-prompts/status.js\":\"54b0d5d1d36ba3fd\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/extension-prompts/store.js\":\"f8920226850493ea\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"afdcbff9d2041844\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/extensions-settings/ExtensionsSettings.js\":\"0e1caa93091ef650\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/extensions-settings/actions.js\":\"b8ad101674580344\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/extensions-settings/config.js\":\"b0b488a967eec44d\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/extensions-settings/dataExtension.js\":\"1ab746822aa06090\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/extensions-settings/effect.js\":\"cba3d852bf3c3e14\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/extensions-settings/index.js\":\"ef94358dd258dbe2\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/extensions-settings/propertyEditorOverride.js\":\"3eaab757b6946c28\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/extensions-settings/useToggleTree.js\":\"626846adea6bdefe\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/extract-type/ExtractTypeDialog.js\":\"ab82cb4a39e46f23\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"583a1383c3c0be7c\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/extract-type/PropertyShapePicker.js\":\"fa093d486944ba51\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/extract-type/action.js\":\"5844696987f9efdc\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/extract-type/index.js\":\"207ee74b2573e543\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/find-replace/FindReplaceDialog.js\":\"99b1c9ec9861a5e6\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/find-replace/HeaderItem.js\":\"48dd83370e7de514\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/find-replace/dataExtension.js\":\"71ccfd823382ea23\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/find-replace/index.js\":\"cb62f90bb2ba40b8\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/find-replace/search.js\":\"11753579b986e596\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/find-replace/toggleStore.js\":\"d197b8582979ae8c\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/geo/LocationPropertyEditor.js\":\"d7f0e52e6a73c28b\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/geo/MapView.js\":\"439e994c42155328\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/geo/blockTypes.js\":\"bd3d3636239a7151\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/geo/codeMirrorExtensions.js\":\"60fc5e8f63c62e05\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/geo/createOrFindPlace.js\":\"7a798115f7610925\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/geo/currentLocation.js\":\"75817cd4f255eb3e\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/geo/dataExtension.js\":\"618e5c494176bed2\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/geo/geoContentDecorator.js\":\"db81b0277e3d7e93\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/geo/googlePlacesClient.js\":\"28bd5f720a73b49d\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/geo/index.js\":\"01216d861d955fca\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/geo/locationsPage.js\":\"c3ae2f970e29e0db\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/geo/mapViewport.js\":\"7f6da733cdb00495\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/geo/pickCurrentLocation.js\":\"f81deefaf90473c5\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/geo/placeAutocomplete.js\":\"412ced2052c76306\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/geo/placeNameCollision.js\":\"fefc0613333b293c\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/geo/properties.js\":\"b930e9605f0983bd\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/geo/propertyEditorOverrides.js\":\"d7f4173da4967cd8\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/geo/query.js\":\"b74181244bc9d11b\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/geo/usePlaceSearch.js\":\"873dd0e507c99d04\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"5ef6579a0a3144c8\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"932e7f3f81edce53\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"bd7afc91a0b8c7e4\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/grouped-backlinks/config.js\":\"3bc45885b7276b1b\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/grouped-backlinks/dataExtension.js\":\"43aa2b83a5dfba35\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/grouped-backlinks/facet.js\":\"eca0fdcaf267e0b5\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/grouped-backlinks/grouping.js\":\"dacc4f22e4d55b3d\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/grouped-backlinks/index.js\":\"b18f184c2cdafb80\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"0002947573c89ce2\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/grouped-backlinks/query.js\":\"7b310c1926f3adf0\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/grouped-backlinks/resolveConfig.js\":\"696c4b5f6ef821d2\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"f23168e4db82b1e2\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"aece321766968b08\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/html-document/HtmlDocumentContent.js\":\"e38e0dddc7ba65bd\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/html-document/HtmlFrame.js\":\"f602e21c1e03eb67\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/html-document/actions.js\":\"f1073f5550d39a76\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/html-document/blockType.js\":\"70b1332e408a2669\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/html-document/confirmRunScripts.js\":\"1590f1b98a3f6f54\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/html-document/dataExtension.js\":\"fda89037ae1d801d\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/html-document/frameAnnotations.js\":\"a93a05312382f0c4\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/html-document/frameDocument.js\":\"564703bec9da84b7\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/html-document/frameTheme.js\":\"8536b6b7c416c3af\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/html-document/index.js\":\"34109f6fa9a5f78c\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/html-document/scriptConsent.js\":\"5c3db43eb504e7c7\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/html-document/sourceMap.js\":\"76e1214adc920e02\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/html-document/useDocumentScripts.js\":\"171755b6e4d7b16b\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/interaction-metrics/index.js\":\"6d01ccfa37ee7c40\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/interaction-metrics/record.js\":\"b45594dcc3c71571\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/interaction-metrics/recordStore.js\":\"9604c12453bacfdd\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/interaction-metrics/responsiveness.js\":\"d7a53343978e6e08\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/interaction-metrics/schedule.js\":\"cd37c64a9fe1787d\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/interaction-metrics/sessionContext.js\":\"26da6e3a0421ce39\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"573ce9eb2eaa3a01\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"cdc5230489594bfd\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/keybindings-settings/actions.js\":\"6b11f188dd679235\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/keybindings-settings/config.js\":\"45678e703eb4d09c\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/keybindings-settings/dataExtension.js\":\"bde58241e168a41f\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/keybindings-settings/effect.js\":\"7e9714c1affdf960\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/keybindings-settings/index.js\":\"1a4e93c73f900eb4\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/keybindings-settings/keyCapture.js\":\"e6e3205efda6608e\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/keybindings-settings/overrideStore.js\":\"3964b581344a1a51\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"51c2b9a2ac849fdd\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/left-sidebar/HeaderItem.js\":\"05fca6c83007f294\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/left-sidebar/LeftSidebar.js\":\"b30d2f26902ffa83\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/left-sidebar/actions.js\":\"c55211ed4fe19da5\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/left-sidebar/facet.js\":\"c86735ce20fe06b4\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/left-sidebar/index.js\":\"f455588ea9efd21c\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/left-sidebar/shortcuts.js\":\"82b50aa97a1334cf\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/left-sidebar/toggleStore.js\":\"e857ef737c48c897\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/merge-blocks/MergePicker.js\":\"e23921bddb4a858c\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/merge-blocks/index.js\":\"ef00eac72f2c4dca\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/merge-blocks/mergeAction.js\":\"f3c95844578ced8c\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/merge-blocks/strategy.js\":\"1184be43c35ca515\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/mobile-bottom-nav/Button.js\":\"067e121590508d11\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"4c37bf48ac8a45ed\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/mobile-bottom-nav/defaultItems.js\":\"c64a43a2d57985e1\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/mobile-bottom-nav/facet.js\":\"8d282820bd2a8c1d\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/mobile-bottom-nav/index.js\":\"3b2a47cdcaecbdcc\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"de8dcee9a83fcdb9\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/mobile-keyboard-toolbar/actions.js\":\"4d1fd8f7f6ac988d\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"3421eef699073a4d\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/mobile-keyboard-toolbar/facet.js\":\"2cc468ff3588110a\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/mobile-keyboard-toolbar/index.js\":\"9343c7b24bbfa88a\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/move-blocks/MoveDestinationPicker.js\":\"e965da2bf92ee7b2\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/move-blocks/blockSubtreeMembership.js\":\"bd8944d0e795ec94\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/move-blocks/contextMenuItem.js\":\"43c1d9efb7d1e0b9\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/move-blocks/index.js\":\"3d8945057b149eb6\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/move-blocks/moveAction.js\":\"808634eef37b0a6d\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/move-blocks/moveBlocks.js\":\"296803331c96f1ac\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/move-blocks/selectionAfterMove.js\":\"8b120c5af63abd70\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/onboarding/TutorialBanner.js\":\"a278be0273b7aa49\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/onboarding/action.js\":\"48a63a3c84fb4f52\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/onboarding/bannerDismissal.js\":\"50bddbf6b53eaaf8\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/onboarding/documents/cheatSheet.js\":\"19d2e43095152aa8\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/onboarding/index.js\":\"b7a36b7d178f409d\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/onboarding/keys.js\":\"137ccc04a707577d\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/onboarding/landing.js\":\"f3126251e1c7594d\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/onboarding/outline.js\":\"2028159e5c3954ce\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/onboarding/seed.js\":\"0bac7a6059a64988\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/perf-monitor/PerfTrendDialog.js\":\"54705e6c44dba905\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/perf-monitor/analyze.js\":\"18a2c98a14e5f5bc\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/perf-monitor/diagnosticsSource.js\":\"013c7cb68146c857\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/perf-monitor/index.js\":\"9f95f67ff7680e8b\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/perf-monitor/load.js\":\"784fc464c77d59a6\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/perf-monitor/monitorRun.js\":\"d32efc66baf2569e\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/perf-monitor/schedule.js\":\"82cc52d5b55a565c\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/perf-monitor/series.js\":\"313fd2517057bc8d\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/perf-monitor/store.js\":\"c7b1e8157d19d977\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/perf-monitor/trendAction.js\":\"6f3f569595374b2e\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/perf-monitor/verdict.js\":\"79345e89bcd4e57a\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/plain-outliner/clickToEditAction.js\":\"74b5a1a393407bd4\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/plain-outliner/index.js\":\"2571b7f48c74c6f6\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/plain-outliner/interactions.js\":\"a1be3d4712477c9a\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"273bbff948dba30f\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/properties-migration/MigrationGate.js\":\"ae70d1a8945b8549\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/properties-migration/MigrationGateDialog.js\":\"92ad20f1cbc98419\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/properties-migration/action.js\":\"ef14c84094c365ab\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/properties-migration/index.js\":\"58c87bc5fe00b658\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/properties-migration/localRunMessage.js\":\"285c148f4e09066b\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/properties-migration/plugin.js\":\"21c99a1362fad49e\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/properties-migration/progressReport.js\":\"4d52796ce73fe930\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/properties-migration/sweepProgress.js\":\"d530d6ebae359ad2\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/property-rows/FieldRowRenderer.js\":\"14236cadfcec6c4a\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/property-rows/ValueRowRenderer.js\":\"38cdf5cebe001761\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/property-rows/actions.js\":\"1c34c6e5a7114153\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/property-rows/autocomplete.js\":\"105c41da628e629b\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/property-rows/fieldRow.js\":\"0d366d8e6fb8750d\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/property-rows/index.js\":\"9406e66c54cc3014\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/property-rows/referenceWarning.js\":\"12937480fb17ba24\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/property-rows/valueAutocomplete.js\":\"78cdfacba188a1ff\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/property-rows/valueSchema.js\":\"9fccaff49eb81961\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/quick-find/HeaderItem.js\":\"deb495c571f8bd56\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/quick-find/QuickFind.js\":\"e735f9c1719afb0b\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/quick-find/index.js\":\"b062e24cebf25f0c\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/quick-find/recents.js\":\"75adcfda73bbc6d5\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/quick-find/resultItems.js\":\"66581f08e14d0277\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/quick-find/selection.js\":\"840b21a52dc252ff\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/quick-find/toggleStore.js\":\"5b8564e8474cf591\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/recents/HeaderItem.js\":\"b74166d5f8be2540\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/recents/RecentsPageBlockRenderer.js\":\"3f14e5777e3af8a0\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/recents/grouping.js\":\"06ecb6275916a119\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/recents/index.js\":\"bb8621d7b3da0e07\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/recents/target.js\":\"589909fd66f125a8\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/references/codeMirrorExtensions.js\":\"629d15d869e538d8\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/references/contentPrefill.js\":\"5a7c6e04c92fed27\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/references/dataExtension.js\":\"c1366bc2b31b8c07\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/references/index.js\":\"bdf47850d6d643b9\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"346a260a98f1a6d5\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/references/invalidation.js\":\"ac069065688a99d3\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/references/localSchema.js\":\"c6e1fe736e94f95d\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/references/markdown/blockrefs/index.js\":\"12c3378d1ce45f21\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"9891522b54e46a59\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/references/markdown/index.js\":\"b56c72622c029490\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/references/markdown/referenceNode.js\":\"7409226bc51f1d83\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/references/markdown/remark-reference-occurrences.js\":\"b2c6fb07d2439ea6\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"2e747e464e0b9c73\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/references/markdown/wikilinks/index.js\":\"92fd723cd90fde1d\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"b65a27cbfbd984f8\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"b4c45488ca90b7c6\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/references/mergeRetargetProcessor.js\":\"76158c7d49285e79\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/references/parseFence.js\":\"d906090eff33af36\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/references/referenceParser.js\":\"9ce337ee8559953c\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/references/referenceProjection.js\":\"8b52520646b97bd1\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/references/referencesProcessor.js\":\"b4aa40eff5e9abae\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/references/renameProcessor.js\":\"916d98502c1e6328\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/references/spanReplacement.js\":\"a9fdee3589cbbaac\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/rich-paste/htmlToOutline.js\":\"edc282af79899f89\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/rich-paste/index.js\":\"8cfab3ac460f6362\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/rich-paste/normalizeClipboardDom.js\":\"7738835190f9ebd2\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/rich-paste/pasteDecision.js\":\"28ea3e16e58d5765\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/roam-import/action.js\":\"46a8a00c1097ff00\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/roam-import/blockIds.js\":\"effab1db721b9e83\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/roam-import/content.js\":\"8cc0a67e4d818016\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/roam-import/effect.js\":\"98ab85e21dd38527\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/roam-import/ids.js\":\"d02305daae07f6d6\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/roam-import/import.js\":\"11caf72cc45029d9\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/roam-import/index.js\":\"2884ddf848f70061\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/roam-import/plan.js\":\"8feb363a961ab574\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/roam-import/plugin.js\":\"332314ddc71f5b35\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/roam-import/promotion.js\":\"5b1227d8c929804c\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/roam-import/properties.js\":\"93fcfe0cc9fb7b08\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/roam-import/references.js\":\"2ec3254a72e51a40\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/roam-import/report.js\":\"c96bc08a5c0d990f\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/roam-import/roamMemo.js\":\"c08e5ba366e44c46\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/roam-import/runtime.js\":\"39aa5215a485cfe5\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/roam-import/schemaReconciliation.js\":\"5e18c2b3ba458d03\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/roam-import/srsMarkers.js\":\"b260b7e7add509dd\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/roam-import/todo.js\":\"98278dc8998ffc6f\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/roam-import/typeCandidates.js\":\"038d5f4dd290a4e1\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/roam-import/types.js\":\"5df68f4c87a94910\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/search-health/index.js\":\"f4ae928d17095a10\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/search-health/store.js\":\"d23d17d5656d40d3\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/shortcut-help/HeaderItem.js\":\"8b5ec244dd4626b3\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"f1e8b831c63964fe\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/shortcut-help/index.js\":\"9661da283e0b4689\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/shortcut-help/model.js\":\"665631494ebbab65\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/shortcut-help/toggleStore.js\":\"3061ca9039095e26\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/shortcut-help/useKeyInspector.js\":\"fb020fe79275ba13\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"f85ad0a98221d7ad\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/spatial-navigation/ShellDecorator.js\":\"2256c139bd3f487d\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/spatial-navigation/actions.js\":\"6d85a77291d25f66\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/spatial-navigation/exclusionsFacet.js\":\"bb3208e777c9eefa\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/spatial-navigation/index.js\":\"5d43480e3d74f49b\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/spatial-navigation/shell.js\":\"0e41ca70bc66a81b\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/spatial-navigation/surface.js\":\"df5f74bf805801e0\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/spatial-navigation/walker.js\":\"2b95cd61b90fdcad\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/srs-rescheduling/RescheduleToast.js\":\"37a0381859265557\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/srs-rescheduling/dataExtension.js\":\"e1f6658b1b670fee\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/srs-rescheduling/index.js\":\"59fa97698b395528\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/srs-rescheduling/indicator.js\":\"5c405eb4a7907cd0\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/srs-rescheduling/moveSrsState.js\":\"6c6f9ca2bd8c0b94\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"60bde6b8e652e3eb\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/srs-rescheduling/scheduler.js\":\"b1e05cd3c5f2ac46\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/srs-rescheduling/schema.js\":\"458b9e6dcf8f3a96\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"f0b4a86ab3e04a0f\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/srs-rescheduling/srsClipboard.js\":\"c68b7406f2b3447e\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"19c4eabb35ab84ed\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/srs-review/DailyNoteReviewHint.js\":\"c23bfd2fe32d213c\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/srs-review/DeckPicker.js\":\"53d8027b16727c8d\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/srs-review/ReviewControls.js\":\"609f8b742a5bc4cf\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/srs-review/ReviewDeckRenderer.js\":\"7d6f9e1fb18f83c2\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/srs-review/ReviewSession.js\":\"a6c10b2b504d39b6\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/srs-review/actions.js\":\"a72cc198b2401109\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/srs-review/archive.js\":\"a5db53de2a5bbc0b\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/srs-review/dataExtension.js\":\"5a46cbb6b03111e5\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/srs-review/deck.js\":\"6471c1e7f414a80c\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/srs-review/dueQuery.js\":\"dee0852c1ea107bd\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/srs-review/gradeDecision.js\":\"f76525888e5cf015\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/srs-review/index.js\":\"07d940c18da06992\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/srs-review/keyHints.js\":\"8569d74c59461713\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/srs-review/reviewCardLayout.js\":\"3d05802fb769a06e\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/srs-review/reviewProgress.js\":\"25333c179c7f29f9\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/srs-review/schema.js\":\"494d3a43d8367784\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/srs-review/useDueCards.js\":\"61c2c0dd5e44c8a4\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/startup-metrics/index.js\":\"382690dc123b7266\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/startup-metrics/record.js\":\"d8e2c8f714f8d79e\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/storage-persistence/index.js\":\"684cc0ee323b0f27\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/storage-persistence/persistenceStatus.js\":\"e9ac8361b98207f7\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/storage-persistence/requestAction.js\":\"7d7fcfcb310d5847\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/supertags/TypeChipsDecorator.js\":\"83b9cecbcfcacbf5\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/supertags/codeMirrorExtensions.js\":\"3cac7ceeb49aa9ee\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/supertags/index.js\":\"0776bb1c6c9be548\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/supertags/typeAutocomplete.js\":\"0348d4e4f13ee6a6\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"94643b873fe928da\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/swipe-quick-actions/actions.js\":\"eeee2e8eead8e45f\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/swipe-quick-actions/anchor.js\":\"b5e04bb769b3d104\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/swipe-quick-actions/events.js\":\"617c0f68b33a79cb\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/swipe-quick-actions/gestureActions.js\":\"eb9956ce15a19364\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/swipe-quick-actions/index.js\":\"816e170094f79f04\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"1cb48fa1eac0a29b\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/sync-metrics/collect.js\":\"0e44c08dab9361db\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/sync-metrics/index.js\":\"595b29c9f0ac68bc\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/sync-metrics/record.js\":\"019095009bc61cb4\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/system-status/RejectionDialog.js\":\"c9bd745fea3e72be\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/system-status/SystemStatusHeaderItem.js\":\"fed84068365f8293\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/system-status/index.js\":\"dcf306ff1b61c63f\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/system-status/model.js\":\"785aacd7c2f19be6\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/system-status/queueCounts.js\":\"70eb6dcdec697590\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/system-status/rejectedHelpers.js\":\"8cdd24cbb252c154\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/system-status/rematerializeAction.js\":\"4642cef8fe6f2b01\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/system-status/useHysteresis.js\":\"5ca890aa7c21e3cb\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/tables/ColumnHeaders.js\":\"f63a6c77501856c1\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/tables/QueryUi.js\":\"55e5f4e21888856a\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/tables/TableLayout.js\":\"2564658dedb5dd9f\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/tables/actions.js\":\"cd6fa96d67a08fb2\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/tables/cellEdits.js\":\"9c397dc7658cf921\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/tables/childrenViews.js\":\"2b2df396cbdf5de6\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/tables/columns.js\":\"2d4f24e7a04ccae4\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/tables/controller.js\":\"c76aa813f1c9bbba\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/tables/convert.js\":\"6fedef8b40d275f1\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/tables/dataExtension.js\":\"3381c542d4052208\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/tables/index.js\":\"ff59bc3518a9604f\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/tables/keys.js\":\"25378bf3ab3e1ed1\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/tables/model.js\":\"f2cc2b46a7d0c344\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/tables/query/QueryText.js\":\"430cbe2c6bfaca9c\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/tables/query/backfill.js\":\"6b3c284aa95abf8d\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/tables/query/completion.js\":\"165f9439e66220cf\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/tables/query/format.js\":\"39e41eadf3ce222e\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/tables/query/parse.js\":\"c060a68a7cd0df93\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/tables/query/queryValue.js\":\"1a1852b49d1b88e1\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/tables/query/registrations.js\":\"433b6fffdaca6f21\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/tables/query/source.js\":\"847f17b261267077\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/tables/registry.js\":\"8d1613d47e9d6614\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/tables/rowGutter.js\":\"ab780cfbc48e2b3a\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/tables/rowVerbs.js\":\"92ba924c88ae4f70\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/tables/schema.js\":\"919a2bbdbafa23bf\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/tables/sort.js\":\"a005ef017d431f07\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/theme-toggle/effect.js\":\"827ee5ab818034d9\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/theme-toggle/index.js\":\"94067ec56539f994\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/theme-toggle/theme.js\":\"1c5384a877ea279e\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/todo/actions.js\":\"8d34daa07d3de4dd\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/todo/dataExtension.js\":\"94d610659db7a416\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/todo/index.js\":\"ff8c7df07f27e310\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/todo/schema.js\":\"6c6aa9f735dff291\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/touch-selection/TouchSelectionLayer.js\":\"4e7e9291e4a581b7\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/touch-selection/actions.js\":\"3f90dbf30dafa3b6\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/touch-selection/defaultItems.js\":\"9ef64bbf6c318a90\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/touch-selection/facet.js\":\"f760dc0a9c78de34\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/touch-selection/holdRecognizer.js\":\"777305f779db7eea\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/touch-selection/index.js\":\"4742b0e3c93827af\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/update-indicator/UpdateIndicator.js\":\"5994cbf5834e2587\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/update-indicator/index.js\":\"f0d2a05c8d9452cd\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/update-indicator/loadTimes.js\":\"330a69c4af3d8c19\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/video-player/VideoNotesRenderer.js\":\"149c9ccce453e9fe\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/video-player/VideoPlayerRenderer.js\":\"d76c886d86f9f422\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/video-player/VideoTimeStamp.js\":\"bdefa91825d2cb8f\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/video-player/actions.js\":\"413656fb21e4fa43\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/video-player/index.js\":\"66124ec28aecc23a\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/video-player/markdown.js\":\"a67529d4bbc0fa68\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/video-player/notes.js\":\"b24a118adcd483ff\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/video-player/registry.js\":\"80f6762297a48f61\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/video-player/remark-timestamps.js\":\"9f175257a9a33205\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/video-player/view.js\":\"ea055bbd2142fde0\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/vim-link-hints/LinkHints.js\":\"2d13870ca97ffb36\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/vim-link-hints/index.js\":\"b25c9a2f9b8360eb\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/vim-link-hints/model.js\":\"17aab899751ce545\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/vim-link-hints/settings.js\":\"be74371c08399c2a\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/vim-normal-mode/actions.js\":\"c0a22762ab8d5e5b\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/vim-normal-mode/index.js\":\"6b872c9ca9ae0810\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/vim-normal-mode/interactions.js\":\"e2e4d9efd9e9315a\",\"/knowledge-medium/pr-preview/pr-1366/src/plugins/workspace-header/index.js\":\"dd5522207cf16ba4\",\"/knowledge-medium/pr-preview/pr-1366/src/registerServiceWorker.js\":\"b6298028a70474ca\",\"/knowledge-medium/pr-preview/pr-1366/src/requestPersistentStorage.js\":\"023a5977c5d0a657\",\"/knowledge-medium/pr-preview/pr-1366/src/services/authRequestDeadline.js\":\"337e0634ff9ff409\",\"/knowledge-medium/pr-preview/pr-1366/src/services/authStorage.js\":\"c342c009b36059d2\",\"/knowledge-medium/pr-preview/pr-1366/src/services/powersync.js\":\"3f48f5ab91b562ae\",\"/knowledge-medium/pr-preview/pr-1366/src/services/supabase.js\":\"60c0d7fe9c8e8db5\",\"/knowledge-medium/pr-preview/pr-1366/src/services/uploadErrorClassifier.js\":\"3b006eb3a8e63118\",\"/knowledge-medium/pr-preview/pr-1366/src/shortcuts/ActiveContexts.js\":\"6719fd1c3e6972f9\",\"/knowledge-medium/pr-preview/pr-1366/src/shortcuts/HotkeyReconciler.js\":\"8afafee9fb862407\",\"/knowledge-medium/pr-preview/pr-1366/src/shortcuts/WipeLocalDataDialog.js\":\"88cc99d0972dbcc9\",\"/knowledge-medium/pr-preview/pr-1366/src/shortcuts/actionDispatch.js\":\"1c9ad1a7c1409df2\",\"/knowledge-medium/pr-preview/pr-1366/src/shortcuts/actionKeyHints.js\":\"d4eb796742298661\",\"/knowledge-medium/pr-preview/pr-1366/src/shortcuts/actionRefItems.js\":\"3febc38624cc7de9\",\"/knowledge-medium/pr-preview/pr-1366/src/shortcuts/applyKeybindingOverrides.js\":\"ee6d1edb01ee8ba6\",\"/knowledge-medium/pr-preview/pr-1366/src/shortcuts/blockActions.js\":\"ba14975850f58f99\",\"/knowledge-medium/pr-preview/pr-1366/src/shortcuts/blockMergeGesture.js\":\"7187e479289a2933\",\"/knowledge-medium/pr-preview/pr-1366/src/shortcuts/canonicalizeChord.js\":\"a55525b7281c800e\",\"/knowledge-medium/pr-preview/pr-1366/src/shortcuts/defaultContexts.js\":\"3c4c3341f25b5474\",\"/knowledge-medium/pr-preview/pr-1366/src/shortcuts/defaultShortcuts.js\":\"7ca806b113c0f534\",\"/knowledge-medium/pr-preview/pr-1366/src/shortcuts/effectiveActions.js\":\"a995764e7cbef003\",\"/knowledge-medium/pr-preview/pr-1366/src/shortcuts/formatChord.js\":\"0f2f38c9d98ba8f4\",\"/knowledge-medium/pr-preview/pr-1366/src/shortcuts/gestureAction.js\":\"1c5959e0af1def21\",\"/knowledge-medium/pr-preview/pr-1366/src/shortcuts/gestureBinding.js\":\"aedb6d8db041c12d\",\"/knowledge-medium/pr-preview/pr-1366/src/shortcuts/holdRegistry.js\":\"8cad52bac18c6283\",\"/knowledge-medium/pr-preview/pr-1366/src/shortcuts/keybindingConflicts.js\":\"74c5c86ad8419e5c\",\"/knowledge-medium/pr-preview/pr-1366/src/shortcuts/keybindingOverrides.js\":\"402e2e13d0283c49\",\"/knowledge-medium/pr-preview/pr-1366/src/shortcuts/pointerAction.js\":\"2e6c017943efdb29\",\"/knowledge-medium/pr-preview/pr-1366/src/shortcuts/resolve.js\":\"3e30e0799bf8ef2d\",\"/knowledge-medium/pr-preview/pr-1366/src/shortcuts/runAction.js\":\"0778ccaa0b0584e2\",\"/knowledge-medium/pr-preview/pr-1366/src/shortcuts/sequenceMatcher.js\":\"0e9dde51e3312b7d\",\"/knowledge-medium/pr-preview/pr-1366/src/shortcuts/types.js\":\"640ef7654631d78e\",\"/knowledge-medium/pr-preview/pr-1366/src/shortcuts/useActionContext.js\":\"3f499c43b4e0eefb\",\"/knowledge-medium/pr-preview/pr-1366/src/shortcuts/useActionDiscovery.js\":\"e8ed8d37f6489b27\",\"/knowledge-medium/pr-preview/pr-1366/src/shortcuts/utils.js\":\"5076a42a966f8348\",\"/knowledge-medium/pr-preview/pr-1366/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1366/src/sw/bootStore.js\":\"4222264ac841acbc\",\"/knowledge-medium/pr-preview/pr-1366/src/sw/previewDatabases.js\":\"ba293e6aa53563b2\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/byteTransform.js\":\"328c8c9ae3493199\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/conversion/attachmentCleaner.js\":\"76a3764826ea576f\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/conversion/bundle/attachmentParts.js\":\"227151d058c64b8e\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/conversion/bundle/bundleParts.js\":\"10fc8329283a9196\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/conversion/bundle/bundleRecord.js\":\"80916dabf1e1cbff\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/conversion/bundle/manifest.js\":\"97a90949e54d189c\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/conversion/bundle/takeBundle.js\":\"d36638aac5e0d4b8\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/conversion/bundle/verifyBundle.js\":\"0b9545a1c561cdcf\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/conversion/cleaningStage.js\":\"75397f2f8f9b0c74\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/conversion/conversionKey.js\":\"3ee13605e45f6f19\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/conversion/conversionServer.js\":\"c9585f0ae352552b\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/conversion/flip.js\":\"0f56d0e009bce7fd\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/conversion/flipAttempts.js\":\"ede4ee3a0558dcd7\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/conversion/pages.js\":\"5a1fa59164c37899\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/conversion/preflight.js\":\"d347cec9d8233d83\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/conversion/reseal.js\":\"286b369849d7a18a\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/conversion/runConversion.js\":\"e0d5cc37e4a05168\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/conversion/runLock.js\":\"42cfa8ae2fc745ee\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/conversion/sealing.js\":\"75530935b0828fbf\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/conversion/sealingStage.js\":\"b8b8e60a9d1cf5e2\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/conversion/stage.js\":\"b5933e03032c0028\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/conversion/verifyReseal.js\":\"232f8666e8857928\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/crypto/aad.js\":\"9d269b71d802d044\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/crypto/aead.js\":\"30a58aa6888198c7\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/crypto/base32.js\":\"5403036ab403d4a9\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/crypto/base64url.js\":\"5c5095fff1505442\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/crypto/binaryEnvelope.js\":\"7241147aec0c0a5f\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/crypto/byteAead.js\":\"4915301cecccfa4a\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/crypto/canary.js\":\"a0f5995b3e605738\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/crypto/contentHash.js\":\"370795943be7b0a2\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/crypto/contentKey.js\":\"7269fc9d6d1a601a\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/crypto/derivedIdNamespace.js\":\"4f78fd9877084553\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/crypto/envelope.js\":\"41f16383c2d08dca\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/crypto/hex.js\":\"43d85f2a0a405bce\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/crypto/sha256Hex.js\":\"b5138ab8b745bdff\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/crypto/workspaceKey.js\":\"e6bdcb90d2209357\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/keys/conversionState.js\":\"29e6e7e95762c4dc\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/keys/flows/createEncryptedWorkspace.js\":\"ea972c38564223d5\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/keys/flows/pastedKey.js\":\"ffa6d32bca6256b5\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"635abe4770220c4a\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/keys/flows/upgradeWorkspacePin.js\":\"8cde58466b76ddf6\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/keys/keyStore.js\":\"e6f80107ca55f30e\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/keys/mintWorkspaceKey.js\":\"faa763998b58fd7b\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/keys/modePin.js\":\"30e23874aaa9c957\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/keys/openWorkspaceKeys.js\":\"b63c57f03e0cfd2d\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/keys/resolveWorkspaceEntry.js\":\"1450cbc7bf81f66d\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/keys/resolver.js\":\"408421a62af14d7e\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/keys/workspaceAccess.js\":\"f1f16302f91586e8\",\"/knowledge-medium/pr-preview/pr-1366/src/sync/transform.js\":\"ba9d48e29d24d20e\",\"/knowledge-medium/pr-preview/pr-1366/src/themeBootDefaults.js\":\"807b80d30750d860\",\"/knowledge-medium/pr-preview/pr-1366/src/types.js\":\"2816bf51b57bc427\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/ClientLocalSettings.js\":\"169c013d52e5f89a\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/abortableSleep.js\":\"353d9c2cfb40a4b2\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/array.js\":\"85b3fbacb1b20f92\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/backlinkAutocomplete.js\":\"f3d1e9ca229fb373\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/blockCrumbs.js\":\"879042a5dc1e75ac\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/blockrefAutocomplete.js\":\"4102108d92909cf6\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/cadencedIdleJob.js\":\"631a9ac3c2ddc5f7\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/callbackSet.js\":\"a3b01661759e6192\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/clientId.js\":\"751fe9b421f010af\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/codemirror.js\":\"1086adbd24fccc5d\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/codemirrorCompletion.js\":\"0bf1e871e9d5847c\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/copy.js\":\"892230f4219b80be\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/dailyPage.js\":\"c2c810c245b1d4ee\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/dbForensics.js\":\"761ba6350a43ee1f\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/dbForensicsHooks.js\":\"674a731197f8646f\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/deleteBlockThroughUi.js\":\"df846c8417728d8a\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/dialogs.js\":\"9c8438271a8160b3\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/dom.js\":\"c03cd34eaf66740d\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/downloadBlob.js\":\"2bca04afaa0223dd\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/drawnWalk.js\":\"7c2df49a008fcf1c\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/exportSqliteDb.js\":\"569ce6fb0b00a28a\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/fileSystemAccess.js\":\"c15d3ec80e738314\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/flipSlide.js\":\"c74b709738ee8d9f\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/fnv1a.js\":\"5b0de6b0b46ff4d8\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/formatBytes.js\":\"3b2a770b702a2481\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/fuzzyRank.js\":\"4c36f48ff74c20c8\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/idbKeyedStore.js\":\"af7e3c1491902919\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/idleCallbackPolyfill.js\":\"cd3899fb22b26de8\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/keyboardAwareScroll.js\":\"826a4c56c0062810\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/keyboardViewport.js\":\"7bed03ae8d2607b2\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/lastWorkspace.js\":\"0cc68da73b3b3435\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/layoutColumns.js\":\"fa02265ab462b6b6\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/layoutSessionDom.js\":\"8f563f73fe6274d9\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/layoutSessionId.js\":\"80dab885be1b394b\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/linkClickGestures.js\":\"17c5686a935056b9\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/linkTargetAutocomplete.js\":\"1c5537500a04acf0\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/localDbCorruption.js\":\"8af98c2b391e19ec\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/localDbRecovery.js\":\"517cd88058c52aaa\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/markdownParser.js\":\"4a95542d82f3c90a\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/memoize.js\":\"8c751182b0a84a53\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/nameFieldCommit.js\":\"5a5dcf8babbdbbde\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/nameList.js\":\"9f4181b79a228abb\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/navigation.js\":\"324fdffa0470a888\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/omnilinerNamespace.js\":\"d6342c5a1186088a\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/opfsPageScan.js\":\"9e10af100a56c716\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/panelClearance.js\":\"4c763c7f9f8815a8\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/panelHistory.js\":\"04ad365699e33b6a\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/panelLanes.js\":\"f4fd3ebd7798e018\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/panelLayoutProjection.js\":\"ccccb184d81575c7\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/panelScrollAnchor.js\":\"61d515eec8078881\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/panelUrlFlags.js\":\"b964e3556fa75b29\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/platform.js\":\"87adf59ce54e7dfe\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/pluralize.js\":\"711f82ddc4a06889\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/propertyCreation.js\":\"483d6b2aec544531\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/propertyNavigation.js\":\"f3e78d094142f8b1\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/propertyValueContext.js\":\"fe546d98b9ce03ab\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/react.js\":\"5f395136b1a4d9ef\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/relativeDate.js\":\"378d628e3ba974fd\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/relativeTime.js\":\"4771092e1de64c00\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/renderScope.js\":\"16111e2fc1ce42e3\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/resolvedThenable.js\":\"cc0cb3d693a47bf3\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/routing.js\":\"ed501bfb7f40cf4c\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/safeMode.js\":\"4f9eba0a0bd07a03\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/scheduleIdle.js\":\"038e2027a0a0defc\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/screenWakeLock.js\":\"7621edfb7fd1b407\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/selection.js\":\"6c64d528faeb1b36\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/softKeyboardGrab.js\":\"ce7b6e882fb8dbee\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/startupTimeline.js\":\"850b40ed5aa6a09b\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/state.js\":\"f2ff33466ee29e40\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/string.js\":\"908e2bba6a974835\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/surfaceZoom.js\":\"c821e03e7ca2a600\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/time.js\":\"ec890cc3457a2e1c\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/toast.js\":\"ca1c6c2dbb0fdf37\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/toggleStore.js\":\"16d797a6782bcbbc\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/untilStopped.js\":\"bebd444f2edecebf\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/userActivity.js\":\"069827a506d20099\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/viewTransition.js\":\"bd9c5eb5c536c7ae\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/viewport.js\":\"05e54f8e5a706f89\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/webLock.js\":\"8dcdceaec6460ecc\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/workspaceRecovery.js\":\"0a54674e39898fd8\",\"/knowledge-medium/pr-preview/pr-1366/src/utils/workspaceSnapshotStore.js\":\"9d463c72edfe7adb\",\"/knowledge-medium/pr-preview/pr-1366/src/vendor/react-compiler-runtime.js\":\"39a3b09473653239\",\"/knowledge-medium/pr-preview/pr-1366/src/vendor/react-dom-client.js\":\"b276ee938202e412\",\"/knowledge-medium/pr-preview/pr-1366/src/vendor/react-dom-server-edge.js\":\"835f5c60d207c0b1\",\"/knowledge-medium/pr-preview/pr-1366/src/vendor/react-dom-server.js\":\"c680e155c92a69a7\",\"/knowledge-medium/pr-preview/pr-1366/src/vendor/react-dom-static-edge.js\":\"4221f8f978c7b759\",\"/knowledge-medium/pr-preview/pr-1366/src/vendor/react-dom-static.js\":\"9d888334ead6aa21\",\"/knowledge-medium/pr-preview/pr-1366/src/vendor/react-dom-test-utils.js\":\"dd39d7b91a958548\",\"/knowledge-medium/pr-preview/pr-1366/src/vendor/react-dom.js\":\"99960c56520a0a11\",\"/knowledge-medium/pr-preview/pr-1366/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1366/src/vendor/react-jsx-runtime.js\":\"0281915826807bb7\",\"/knowledge-medium/pr-preview/pr-1366/src/vendor/react.js\":\"85af219c4df2f758\",\"/knowledge-medium/pr-preview/pr-1366/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1366/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1366/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
	}, {
		caches,
		fetch,
		origin: self.location.origin,
		now: () => Date.now(),
		storage: navigator.storage,
		indexedDB,
		mark,
		bootStore: /AppleWebKit/.test(navigator.userAgent) && !/Chrom/.test(navigator.userAgent) ? idbBootStore() : void 0
	});
	self.addEventListener("install", (event) => {
		event.waitUntil(sw.install());
		self.skipWaiting();
	});
	self.addEventListener("activate", (event) => {
		event.waitUntil(sw.activate());
	});
	self.addEventListener("message", (event) => {
		if (event.data === "SKIP_WAITING") self.skipWaiting();
		if (event.data === "BOOT_MARKS") event.ports[0]?.postMessage(bootMarks);
	});
	self.addEventListener("fetch", (event) => {
		const response = sw.handleFetch(event.request, (p) => event.waitUntil(p));
		if (response && event.request.mode === "navigate" && !bootMarks.firstNavReceivedAt) {
			mark("firstNavReceivedAt");
			response.then(() => mark("firstNavAnsweredAt"), () => {});
		}
		if (response) event.respondWith(response);
	});
	mark("evaluatedAt");
})();

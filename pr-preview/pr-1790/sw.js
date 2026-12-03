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
		buildId: "01b3d6080c8c-9619e518",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1790/\":\"11672a7166087807\",\"/knowledge-medium/pr-preview/pr-1790/index.html\":\"11672a7166087807\",\"/knowledge-medium/pr-preview/pr-1790/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1790/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1790/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1790/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1790/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1790/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1790/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1790/assets/FacadeVFS-26_YJYtX.js\":\"932823f62882aff3\",\"/knowledge-medium/pr-preview/pr-1790/assets/OPFSCoopSyncVFS-Bns8IT5A.js\":\"21bfbc39fd0a5daf\",\"/knowledge-medium/pr-preview/pr-1790/assets/OPFSWriteAheadVFS-Cka7FyUc.js\":\"450a99a613362ac6\",\"/knowledge-medium/pr-preview/pr-1790/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1790/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1790/assets/wa-sqlite-async-ktd0X-Hw.js\":\"0210f7d865f204c3\",\"/knowledge-medium/pr-preview/pr-1790/assets/wa-sqlite-hQQbA2y8.js\":\"89ab406fe54e76b8\",\"/knowledge-medium/pr-preview/pr-1790/assets/worker-CMK3gnxQ.js\":\"7e4822b75ecdf9cb\",\"/knowledge-medium/pr-preview/pr-1790/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1790/chunks/app-0BLdVzSq.js\":\"c5167d4d39a20ac1\",\"/knowledge-medium/pr-preview/pr-1790/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1790/index.js\":\"76820bbffd43bbd7\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1790/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1790/assets/AccessHandlePoolVFS-CaGNNA8Q.js\":\"b1f3133bedeabc96\",\"/knowledge-medium/pr-preview/pr-1790/assets/IDBBatchAtomicVFS-D0GKg8Hc.js\":\"00a06f264835a8b6\",\"/knowledge-medium/pr-preview/pr-1790/assets/MemoryVFS-BX0cyegr.js\":\"b247583459b0a7c1\",\"/knowledge-medium/pr-preview/pr-1790/assets/SimpleOpfsFileSystem-zkcR1lnq.js\":\"55d32d67073188b5\",\"/knowledge-medium/pr-preview/pr-1790/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1790/assets/mc-wa-sqlite-D6OQyPL_.js\":\"108b39bf1f438432\",\"/knowledge-medium/pr-preview/pr-1790/assets/mc-wa-sqlite-async-D5Vpv8RX.js\":\"ae93362cb200092c\",\"/knowledge-medium/pr-preview/pr-1790/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1790/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1790/chunks/AccessHandlePoolVFS-DmFV6dHc.js\":\"8534c83ad222b75d\",\"/knowledge-medium/pr-preview/pr-1790/chunks/FacadeVFS-ySbt03xr.js\":\"a425eb6b943fb3d3\",\"/knowledge-medium/pr-preview/pr-1790/chunks/IDBBatchAtomicVFS-CQ9SkzT_.js\":\"097b684238eda989\",\"/knowledge-medium/pr-preview/pr-1790/chunks/MemoryVFS-DBWXr3V6.js\":\"02b66be5d98d5615\",\"/knowledge-medium/pr-preview/pr-1790/chunks/OPFSCoopSyncVFS-K6QaXqqg.js\":\"1199a511c33b2a53\",\"/knowledge-medium/pr-preview/pr-1790/chunks/OPFSWriteAheadVFS-C975mE6Q.js\":\"c6a8c8c233c06c62\",\"/knowledge-medium/pr-preview/pr-1790/chunks/Preview-CtvgFMsW.js\":\"91ac85d423476002\",\"/knowledge-medium/pr-preview/pr-1790/chunks/SimpleOpfsFileSystem-DPRiIdY1.js\":\"65abe390025b1461\",\"/knowledge-medium/pr-preview/pr-1790/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1790/chunks/card-q9KSVAvr.js\":\"84ad657287d2bd16\",\"/knowledge-medium/pr-preview/pr-1790/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1790/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1790/chunks/dist-BSQ0G7xw.js\":\"ada60b4dade33b81\",\"/knowledge-medium/pr-preview/pr-1790/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1790/chunks/freezeExtensionImports-C39d4RL8.js\":\"07e0649e753a11b3\",\"/knowledge-medium/pr-preview/pr-1790/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1790/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1790/chunks/mc-wa-sqlite-DjZHvn0K.js\":\"9ff586e15f0095f1\",\"/knowledge-medium/pr-preview/pr-1790/chunks/mc-wa-sqlite-async-D6txpUFE.js\":\"adfe25c6f0b68367\",\"/knowledge-medium/pr-preview/pr-1790/chunks/react-B7nHG5w2.js\":\"99ab9b3bd08a40ea\",\"/knowledge-medium/pr-preview/pr-1790/chunks/react-BQHuSwt6.js\":\"6372501313d7f17d\",\"/knowledge-medium/pr-preview/pr-1790/chunks/react-BrTC7VY8.js\":\"c86f6c5cc626ef6c\",\"/knowledge-medium/pr-preview/pr-1790/chunks/react-C9ql6Tcw.js\":\"787ea0fdf6655a38\",\"/knowledge-medium/pr-preview/pr-1790/chunks/react-CmB3P_6y.js\":\"6ad9d074ca1bac36\",\"/knowledge-medium/pr-preview/pr-1790/chunks/react-CsjBd1S-.js\":\"cdafc52c5b849eaf\",\"/knowledge-medium/pr-preview/pr-1790/chunks/react-CtHqkKX5.js\":\"d138772214152e6b\",\"/knowledge-medium/pr-preview/pr-1790/chunks/react-DbOjvKAH.js\":\"3848fdc80227d71e\",\"/knowledge-medium/pr-preview/pr-1790/chunks/react-dom-server-legacy.browser.production-DbaYeG7K.js\":\"ff4129ac87d691d2\",\"/knowledge-medium/pr-preview/pr-1790/chunks/react-dom-server.browser.production-3_KJlAR7.js\":\"0939133c5e3d1471\",\"/knowledge-medium/pr-preview/pr-1790/chunks/react-dom-server.edge.production-CBloVmbY.js\":\"3224f96cae5602b1\",\"/knowledge-medium/pr-preview/pr-1790/chunks/server.browser-d8oF_Od3.js\":\"2b1e1a3c61b2874c\",\"/knowledge-medium/pr-preview/pr-1790/chunks/textarea-CAfPWa91.js\":\"5ea7311a54cfdea9\",\"/knowledge-medium/pr-preview/pr-1790/chunks/ui-BOE0mZZg.js\":\"02ac5f5b6540c566\",\"/knowledge-medium/pr-preview/pr-1790/chunks/wa-sqlite-Cw0QXI3_.js\":\"6bfb45abd330d337\",\"/knowledge-medium/pr-preview/pr-1790/chunks/wa-sqlite-async-B1GzTLn2.js\":\"9814a68e4ef205ef\",\"/knowledge-medium/pr-preview/pr-1790/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1790/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1790/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1790/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1790/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1790/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1790/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1790/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1790/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1790/src/App.js\":\"495092140ecd3187\",\"/knowledge-medium/pr-preview/pr-1790/src/appUpdate.js\":\"433d371c2f4a77d9\",\"/knowledge-medium/pr-preview/pr-1790/src/appVersion.js\":\"4a10170e3714b88a\",\"/knowledge-medium/pr-preview/pr-1790/src/bootstrap/initialLayout.js\":\"bc1321b1b20bed74\",\"/knowledge-medium/pr-preview/pr-1790/src/bootstrap/openWorkspaceData.js\":\"e9728b3eb9368b2b\",\"/knowledge-medium/pr-preview/pr-1790/src/bootstrap/resolveWorkspace.js\":\"c14610b8bf54a04c\",\"/knowledge-medium/pr-preview/pr-1790/src/bootstrap/workspaceBootstrap.js\":\"1e05cca5c6b08ba7\",\"/knowledge-medium/pr-preview/pr-1790/src/components/BlockComponent.js\":\"b87f16e004971ea2\",\"/knowledge-medium/pr-preview/pr-1790/src/components/BlockCrumbs.js\":\"a1968c79830306f2\",\"/knowledge-medium/pr-preview/pr-1790/src/components/BlockEditor.js\":\"f5295126f1ece207\",\"/knowledge-medium/pr-preview/pr-1790/src/components/BlockLoadingPlaceholder.js\":\"b11bc416d2a0c9f8\",\"/knowledge-medium/pr-preview/pr-1790/src/components/BlockProperties.js\":\"d8ba5e0edb2020d7\",\"/knowledge-medium/pr-preview/pr-1790/src/components/BlockSearchPicker.js\":\"05e980ccd7a6b6aa\",\"/knowledge-medium/pr-preview/pr-1790/src/components/ConfirmBulkDeleteDialog.js\":\"017b4393a6b0bcff\",\"/knowledge-medium/pr-preview/pr-1790/src/components/DividerHandle.js\":\"1d1e6e234e12012f\",\"/knowledge-medium/pr-preview/pr-1790/src/components/DraftEditor.js\":\"b2f8e84c688935ce\",\"/knowledge-medium/pr-preview/pr-1790/src/components/GutterPill.js\":\"360304b4f8039dfb\",\"/knowledge-medium/pr-preview/pr-1790/src/components/Header.js\":\"366d631bf005a289\",\"/knowledge-medium/pr-preview/pr-1790/src/components/LazyBlockComponent.js\":\"f83b80bd0e0b14bd\",\"/knowledge-medium/pr-preview/pr-1790/src/components/Login.js\":\"e658baa052dacd7b\",\"/knowledge-medium/pr-preview/pr-1790/src/components/ZoomableSurface.js\":\"c1fbbbeaf6de40fc\",\"/knowledge-medium/pr-preview/pr-1790/src/components/editModeKeepalive.js\":\"0fcce8fcb8d72de4\",\"/knowledge-medium/pr-preview/pr-1790/src/components/propertyDisplay/PropertyDisplayScope.js\":\"fcf2927b402d6333\",\"/knowledge-medium/pr-preview/pr-1790/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"3df1fe5bee3bc44b\",\"/knowledge-medium/pr-preview/pr-1790/src/components/propertyEditors/RefPropertyEditor.js\":\"70c7615f28876f4c\",\"/knowledge-medium/pr-preview/pr-1790/src/components/propertyEditors/RefTargetTypePicker.js\":\"7a8d5f6f8b86be8d\",\"/knowledge-medium/pr-preview/pr-1790/src/components/propertyEditors/SelectPropertyEditor.js\":\"0382393e1619f688\",\"/knowledge-medium/pr-preview/pr-1790/src/components/propertyEditors/TypesPropertyEditor.js\":\"a3641b704c861090\",\"/knowledge-medium/pr-preview/pr-1790/src/components/propertyEditors/defaults.js\":\"67b6ac1597f3cd52\",\"/knowledge-medium/pr-preview/pr-1790/src/components/propertyEditors/kernelValuePresets.js\":\"f172b6c29b6b817d\",\"/knowledge-medium/pr-preview/pr-1790/src/components/propertyEditors/selectablePresets.js\":\"a45fc0cc2de73002\",\"/knowledge-medium/pr-preview/pr-1790/src/components/propertyEditors/typesPropertyUi.js\":\"a4a9c1ccb56b7475\",\"/knowledge-medium/pr-preview/pr-1790/src/components/propertyPanel/AddPropertyForm.js\":\"6b3f6167d8984d55\",\"/knowledge-medium/pr-preview/pr-1790/src/components/propertyPanel/PropertyPicker.js\":\"e1152aca7423d492\",\"/knowledge-medium/pr-preview/pr-1790/src/components/propertyPanel/PropertyRow.js\":\"e8ed913666a5cfd7\",\"/knowledge-medium/pr-preview/pr-1790/src/components/propertyPanel/Rows.js\":\"f370dd439256bd30\",\"/knowledge-medium/pr-preview/pr-1790/src/components/propertyPanel/actions.js\":\"f3da4ec229d9de55\",\"/knowledge-medium/pr-preview/pr-1790/src/components/propertyPanel/declarationOnly.js\":\"c0c3b6b668058be8\",\"/knowledge-medium/pr-preview/pr-1790/src/components/propertyPanel/layout.js\":\"bdee3d70eb1ada8f\",\"/knowledge-medium/pr-preview/pr-1790/src/components/propertyPanel/model.js\":\"85e83c654c147561\",\"/knowledge-medium/pr-preview/pr-1790/src/components/propertyPanel/shapeUi.js\":\"1681526745c56026\",\"/knowledge-medium/pr-preview/pr-1790/src/components/propertyPanel/shapes.js\":\"3cea46fc3289e28a\",\"/knowledge-medium/pr-preview/pr-1790/src/components/propertyPanel/usePropertyEditingActivation.js\":\"1bedbe6202adc5ab\",\"/knowledge-medium/pr-preview/pr-1790/src/components/propertyPanel/visibility.js\":\"01610e1bcec05952\",\"/knowledge-medium/pr-preview/pr-1790/src/components/propertyPanelSections.js\":\"4b5f1945c91cdfc7\",\"/knowledge-medium/pr-preview/pr-1790/src/components/references/BlockEmbed.js\":\"25f356138cb9e872\",\"/knowledge-medium/pr-preview/pr-1790/src/components/references/BlockLink.js\":\"c022e29fdc550455\",\"/knowledge-medium/pr-preview/pr-1790/src/components/references/BlockRef.js\":\"53b37c75739efd41\",\"/knowledge-medium/pr-preview/pr-1790/src/components/references/CompactReferenceLink.js\":\"cb7e5037f989188a\",\"/knowledge-medium/pr-preview/pr-1790/src/components/references/ReferenceLink.js\":\"f61c7867f871496d\",\"/knowledge-medium/pr-preview/pr-1790/src/components/references/cycleGuard.js\":\"d80b532d89bd5561\",\"/knowledge-medium/pr-preview/pr-1790/src/components/references/cycleGuardContext.js\":\"b8aca622a4c42d27\",\"/knowledge-medium/pr-preview/pr-1790/src/components/references/linkInteraction.js\":\"319e1b3fb202ae2b\",\"/knowledge-medium/pr-preview/pr-1790/src/components/references/referenceLayout.js\":\"7062a9baa36287d1\",\"/knowledge-medium/pr-preview/pr-1790/src/components/references/useBlockRefAncestors.js\":\"48c4ed5243aca2a8\",\"/knowledge-medium/pr-preview/pr-1790/src/components/renderer/BlockGutter.js\":\"fa66d5ac372c0046\",\"/knowledge-medium/pr-preview/pr-1790/src/components/renderer/BlockInfoDialog.js\":\"91514efe0c6abc9e\",\"/knowledge-medium/pr-preview/pr-1790/src/components/renderer/BlockReadText.js\":\"c4b27dfe54f950a6\",\"/knowledge-medium/pr-preview/pr-1790/src/components/renderer/BlockTypeBlockRenderer.js\":\"7048af748ff550e8\",\"/knowledge-medium/pr-preview/pr-1790/src/components/renderer/BulletHoverCard.js\":\"856159f4f85fbf39\",\"/knowledge-medium/pr-preview/pr-1790/src/components/renderer/CodeMirrorContentRenderer.js\":\"36bd6c9daa662d88\",\"/knowledge-medium/pr-preview/pr-1790/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"f5539bcd2081ddc9\",\"/knowledge-medium/pr-preview/pr-1790/src/components/renderer/ColumnResizeHandles.js\":\"92400cf972ee6024\",\"/knowledge-medium/pr-preview/pr-1790/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"ffca91abf50bc979\",\"/knowledge-medium/pr-preview/pr-1790/src/components/renderer/DefaultBlockRenderer.js\":\"f69500906a754f34\",\"/knowledge-medium/pr-preview/pr-1790/src/components/renderer/LayoutRenderer.js\":\"0e9076397ef81933\",\"/knowledge-medium/pr-preview/pr-1790/src/components/renderer/MarkdownContentRenderer.js\":\"f2c431f04b230110\",\"/knowledge-medium/pr-preview/pr-1790/src/components/renderer/MissingDataRenderer.js\":\"33d8890ba1849f03\",\"/knowledge-medium/pr-preview/pr-1790/src/components/renderer/PanelRenderer.js\":\"01b892d5491ac8a0\",\"/knowledge-medium/pr-preview/pr-1790/src/components/renderer/PropertySchemaBlockRenderer.js\":\"18df55d5dcd3ab4e\",\"/knowledge-medium/pr-preview/pr-1790/src/components/renderer/TopLevelRenderer.js\":\"0a7fa6cab12384e6\",\"/knowledge-medium/pr-preview/pr-1790/src/components/renderer/blockGutterMode.js\":\"b6d631e145d5ff05\",\"/knowledge-medium/pr-preview/pr-1790/src/components/renderer/blockTitleText.js\":\"26ca52ac34d88018\",\"/knowledge-medium/pr-preview/pr-1790/src/components/renderer/fieldCreationKeydown.js\":\"850d40eb7674566f\",\"/knowledge-medium/pr-preview/pr-1790/src/components/renderer/layoutRootContext.js\":\"c8597f6a6763c489\",\"/knowledge-medium/pr-preview/pr-1790/src/components/typeChip/TypeChip.js\":\"36bee8ea15f0689d\",\"/knowledge-medium/pr-preview/pr-1790/src/components/typeChip/chipStyle.js\":\"dde43b08cf8aa0f5\",\"/knowledge-medium/pr-preview/pr-1790/src/components/ui/anchored-floating.js\":\"995fefa1e00d078f\",\"/knowledge-medium/pr-preview/pr-1790/src/components/ui/button.js\":\"ce309a807cc80702\",\"/knowledge-medium/pr-preview/pr-1790/src/components/ui/card.js\":\"de3799a266c66631\",\"/knowledge-medium/pr-preview/pr-1790/src/components/ui/checkbox.js\":\"6036339eb0200d43\",\"/knowledge-medium/pr-preview/pr-1790/src/components/ui/collapsible.js\":\"76e7e86649405254\",\"/knowledge-medium/pr-preview/pr-1790/src/components/ui/command.js\":\"3c9608241ab42a5b\",\"/knowledge-medium/pr-preview/pr-1790/src/components/ui/context-menu.js\":\"aa1e0f72721821fd\",\"/knowledge-medium/pr-preview/pr-1790/src/components/ui/dialog.js\":\"5fd2a09041388f9a\",\"/knowledge-medium/pr-preview/pr-1790/src/components/ui/dropdown-menu.js\":\"73367ac631441e0c\",\"/knowledge-medium/pr-preview/pr-1790/src/components/ui/floating-listbox.js\":\"7e7192edd12501e9\",\"/knowledge-medium/pr-preview/pr-1790/src/components/ui/index.js\":\"7f49c362388df914\",\"/knowledge-medium/pr-preview/pr-1790/src/components/ui/input.js\":\"b9ec4622d864a49d\",\"/knowledge-medium/pr-preview/pr-1790/src/components/ui/kbd.js\":\"1f129154768dba0c\",\"/knowledge-medium/pr-preview/pr-1790/src/components/ui/label.js\":\"39052547db2e429f\",\"/knowledge-medium/pr-preview/pr-1790/src/components/ui/textarea.js\":\"495d12602a942e5b\",\"/knowledge-medium/pr-preview/pr-1790/src/components/useEditModeYieldKeepalive.js\":\"6209f9212c61d8bc\",\"/knowledge-medium/pr-preview/pr-1790/src/components/util/BootFallback.js\":\"d3a7f95564ff3ba8\",\"/knowledge-medium/pr-preview/pr-1790/src/components/util/FocusedRowLazyMount.js\":\"a5388be1eea72d43\",\"/knowledge-medium/pr-preview/pr-1790/src/components/util/LazyViewportMount.js\":\"898a9f31703cee70\",\"/knowledge-medium/pr-preview/pr-1790/src/components/util/LocalDbCorruptionFallback.js\":\"0e525016abbcc853\",\"/knowledge-medium/pr-preview/pr-1790/src/components/util/error.js\":\"4e3687f41833004c\",\"/knowledge-medium/pr-preview/pr-1790/src/components/util/lazyMountRegistry.js\":\"608284c1b857670d\",\"/knowledge-medium/pr-preview/pr-1790/src/components/util/suspense.js\":\"5a7e9e75e4d21db3\",\"/knowledge-medium/pr-preview/pr-1790/src/components/workspace/CreateWorkspaceDialog.js\":\"080dff8266a1b7c4\",\"/knowledge-medium/pr-preview/pr-1790/src/components/workspace/PendingInvitations.js\":\"c268069822f2ee0f\",\"/knowledge-medium/pr-preview/pr-1790/src/components/workspace/SyncProgress.js\":\"0aa1be73d79be23a\",\"/knowledge-medium/pr-preview/pr-1790/src/components/workspace/UnlockProgress.js\":\"8dfbb54179e25502\",\"/knowledge-medium/pr-preview/pr-1790/src/components/workspace/WorkspaceKeyGate.js\":\"4283ddf4ddba86f3\",\"/knowledge-medium/pr-preview/pr-1790/src/components/workspace/WorkspaceSettingsDialog.js\":\"6f8eb07909fdfdb5\",\"/knowledge-medium/pr-preview/pr-1790/src/components/workspace/WorkspaceSwitcher.js\":\"eb2beee63dc6ed69\",\"/knowledge-medium/pr-preview/pr-1790/src/components/workspace/WorkspaceSyncGate.js\":\"71ce0c616d2a438c\",\"/knowledge-medium/pr-preview/pr-1790/src/components/workspace/conversion/ConversionFlow.js\":\"dfb6edb2f5138a61\",\"/knowledge-medium/pr-preview/pr-1790/src/components/workspace/conversion/ConversionFlowHost.js\":\"b4524205b404d25e\",\"/knowledge-medium/pr-preview/pr-1790/src/components/workspace/conversion/EncryptionSection.js\":\"397c5b53ae353399\",\"/knowledge-medium/pr-preview/pr-1790/src/components/workspace/conversion/attachmentPrompts.js\":\"7033496566d972e4\",\"/knowledge-medium/pr-preview/pr-1790/src/components/workspace/conversion/bundleFolderPrompts.js\":\"c0314c4e63ca857c\",\"/knowledge-medium/pr-preview/pr-1790/src/components/workspace/conversion/conversionFlowDeps.js\":\"adaf9690e913261a\",\"/knowledge-medium/pr-preview/pr-1790/src/components/workspace/conversion/conversionFlowStore.js\":\"4a015298d5c246bd\",\"/knowledge-medium/pr-preview/pr-1790/src/components/workspace/conversion/flowUi.js\":\"a0a0c6b6aba9c3d0\",\"/knowledge-medium/pr-preview/pr-1790/src/components/workspace/conversion/useConversionRun.js\":\"7d3ca9b65d71d6b7\",\"/knowledge-medium/pr-preview/pr-1790/src/components/workspace/keyUi.js\":\"86aeb8c51e272b3b\",\"/knowledge-medium/pr-preview/pr-1790/src/components/workspace/useCloseOnKeyLoss.js\":\"ed4a60859c87ea04\",\"/knowledge-medium/pr-preview/pr-1790/src/components/workspace/useCloseOnServerE2ee.js\":\"620c409d0bef92e7\",\"/knowledge-medium/pr-preview/pr-1790/src/components/workspace/workspaceUnlocked.js\":\"efe2b67844b707b1\",\"/knowledge-medium/pr-preview/pr-1790/src/context/backgroundSubtree.js\":\"8c79d29bfe04fb22\",\"/knowledge-medium/pr-preview/pr-1790/src/context/block.js\":\"964701f04d66af90\",\"/knowledge-medium/pr-preview/pr-1790/src/context/layoutWsContext.js\":\"b243b0f122e7a0c9\",\"/knowledge-medium/pr-preview/pr-1790/src/context/propertyDisplay.js\":\"7bddf1bf44e153e2\",\"/knowledge-medium/pr-preview/pr-1790/src/context/repo.js\":\"1eec2c8a292d562a\",\"/knowledge-medium/pr-preview/pr-1790/src/data/aliasClaim.js\":\"ca35790c13b5799f\",\"/knowledge-medium/pr-preview/pr-1790/src/data/aliasSeatNamespace.js\":\"c427390be5ab28e8\",\"/knowledge-medium/pr-preview/pr-1790/src/data/api/blockData.js\":\"ed3fa6c96599be2a\",\"/knowledge-medium/pr-preview/pr-1790/src/data/api/blockType.js\":\"3ad51f9b11b4a3e6\",\"/knowledge-medium/pr-preview/pr-1790/src/data/api/changeScope.js\":\"b08213a9d313e63b\",\"/knowledge-medium/pr-preview/pr-1790/src/data/api/codecs.js\":\"d21ba93980dd24b6\",\"/knowledge-medium/pr-preview/pr-1790/src/data/api/derivedData.js\":\"e702009e61d6f1cd\",\"/knowledge-medium/pr-preview/pr-1790/src/data/api/errors.js\":\"f2c09195734dba69\",\"/knowledge-medium/pr-preview/pr-1790/src/data/api/events.js\":\"16d597dcf007e583\",\"/knowledge-medium/pr-preview/pr-1790/src/data/api/handle.js\":\"c70bc8daba58ec26\",\"/knowledge-medium/pr-preview/pr-1790/src/data/api/index.js\":\"3de2014374afff6c\",\"/knowledge-medium/pr-preview/pr-1790/src/data/api/mutator.js\":\"f49486e8a38e03a4\",\"/knowledge-medium/pr-preview/pr-1790/src/data/api/processor.js\":\"2de89407f0e821eb\",\"/knowledge-medium/pr-preview/pr-1790/src/data/api/propertySchema.js\":\"9c72fc02038159b3\",\"/knowledge-medium/pr-preview/pr-1790/src/data/api/query.js\":\"2ec286aac3550eb7\",\"/knowledge-medium/pr-preview/pr-1790/src/data/api/sameTxProcessor.js\":\"25e03ca9e69b6b46\",\"/knowledge-medium/pr-preview/pr-1790/src/data/api/schema.js\":\"c70bc8daba58ec26\",\"/knowledge-medium/pr-preview/pr-1790/src/data/api/tx.js\":\"c70bc8daba58ec26\",\"/knowledge-medium/pr-preview/pr-1790/src/data/api/typedBlockQuery.js\":\"7dda35efbbb0fd66\",\"/knowledge-medium/pr-preview/pr-1790/src/data/api/user.js\":\"f6d54cc542c3df59\",\"/knowledge-medium/pr-preview/pr-1790/src/data/api/valuePresetCore.js\":\"fbc5a58d192301b7\",\"/knowledge-medium/pr-preview/pr-1790/src/data/api/valuePresets.js\":\"21af88d77fc9f646\",\"/knowledge-medium/pr-preview/pr-1790/src/data/attachmentCleanerIOVerb.js\":\"417c0a0d09ecfa83\",\"/knowledge-medium/pr-preview/pr-1790/src/data/block.js\":\"b0da3a30fefa25c3\",\"/knowledge-medium/pr-preview/pr-1790/src/data/blockCache.js\":\"41c9639544422378\",\"/knowledge-medium/pr-preview/pr-1790/src/data/blockId.js\":\"3e0cf7189772aab1\",\"/knowledge-medium/pr-preview/pr-1790/src/data/blockLiveness.js\":\"bd0cf0bfc40e8f35\",\"/knowledge-medium/pr-preview/pr-1790/src/data/blockMerge.js\":\"db6fd301d84085b6\",\"/knowledge-medium/pr-preview/pr-1790/src/data/blockSchema.js\":\"9e68758e2cf498fb\",\"/knowledge-medium/pr-preview/pr-1790/src/data/blockTypeLookup.js\":\"a477908f40a1b7eb\",\"/knowledge-medium/pr-preview/pr-1790/src/data/blockTypes.js\":\"90dd295185cc448c\",\"/knowledge-medium/pr-preview/pr-1790/src/data/childrenView.js\":\"ca5f64be7c8e8797\",\"/knowledge-medium/pr-preview/pr-1790/src/data/clientContext.js\":\"b1d5ca8cb46d45cd\",\"/knowledge-medium/pr-preview/pr-1790/src/data/dbFileSiblings.js\":\"b6548893ec902cb7\",\"/knowledge-medium/pr-preview/pr-1790/src/data/definitionSeeds.js\":\"ebcc397ae0590599\",\"/knowledge-medium/pr-preview/pr-1790/src/data/derivedIds.js\":\"30cfc8623e8688c6\",\"/knowledge-medium/pr-preview/pr-1790/src/data/drawnSubtree.js\":\"ed4991dc116c4f95\",\"/knowledge-medium/pr-preview/pr-1790/src/data/facetBridge.js\":\"f2f3a960d8639d10\",\"/knowledge-medium/pr-preview/pr-1790/src/data/facets.js\":\"9b01622113d0aafc\",\"/knowledge-medium/pr-preview/pr-1790/src/data/globalState.js\":\"bd49ff349508e3ee\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/aliasClaimRederiveProcessor.js\":\"0e595398cb1fb4de\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/ancestorBatch.js\":\"92cf9701976d6bee\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/blockTypeTypeifyProcessor.js\":\"27bff4d5d6f4de66\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/clientSchema.js\":\"b325db515d7ab475\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/commitPipeline.js\":\"de30d6ef7d0dba20\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/devAssertions.js\":\"84dd25799e7fa392\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/firstSync.js\":\"a39411309f9ee19a\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/freshInitialLoad.js\":\"bb015325a259479e\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/graphBackfillClaim.js\":\"27b429a649f32e56\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/handleStore.js\":\"82d4b45063fb08ae\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/idleMarkerJobs.js\":\"ed68fad4fec30075\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/initialDownload.js\":\"58c48ef66d7e3665\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/initializeClientDatabase.js\":\"852645a213dc0160\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/jsonCanonical.js\":\"9967fe65cf6f6d64\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/kernelInvalidation.js\":\"8df27e06b8dee7a5\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/kernelProcessors.js\":\"f60507df3ab71429\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/kernelQueries.js\":\"3f15234c70df7063\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/mergeTypeMembershipProcessor.js\":\"24034ff8bcdbcf53\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/normalizeReferencesProcessor.js\":\"a54a31dcdd3ec5ec\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/poolInstrumentation.js\":\"0e850dcd888f577e\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/processorRunner.js\":\"b3c9164d6214cec8\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/propertyCellBackfill.js\":\"a01665ccc14abb66\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/propertyChildMint.js\":\"f4868c36d1cc3b6b\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/propertyChildrenProcessor.js\":\"65d1e5803517e909\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/propertyDefinitionChangeProcessor.js\":\"62c24b011f90cfab\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/propertyDefinitionSynthesis.js\":\"64602a2806e1b35a\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/propertyKeyScan.js\":\"05383fc48390af63\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/propertySchemaResolution.js\":\"420b66973a55fc0d\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/propertyValueEdits.js\":\"ff96a5d57928d1d8\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/raiseProtocol.js\":\"9d276dd4d7118245\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/readBatch.js\":\"0ec2b8ee4c31a0fc\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/refProjection.js\":\"45a87d2412d77bc1\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/referenceTargetLookups.js\":\"1e046458d65cc8cf\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/referenceTargetProcessor.js\":\"e9e12b711990fee1\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/replayMerge.js\":\"8a30ec294f512fc8\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/sqlBinds.js\":\"5f346f091073d978\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"860759d86697330e\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/syncObserver/arrivalProcessors.js\":\"d0fda4a6fe594d52\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/syncObserver/invalidate.js\":\"72d16eb1065e806f\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/syncObserver/materialize.js\":\"5a32abc46d5f34a6\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/syncObserver/observer.js\":\"50b2086a5e8c0f61\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/syncObserver/reconcile.js\":\"b8954c9930ddcd49\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/timingMetrics.js\":\"15028a002967047c\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/treeQueries.js\":\"d7aafc0219c92da2\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/txEngine.js\":\"79be6fbd28e02bde\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/txSnapshots.js\":\"293c303495fe5191\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/typedBlockQuery.js\":\"4ceaf6c0b8074307\",\"/knowledge-medium/pr-preview/pr-1790/src/data/internals/undoManager.js\":\"fb4bd397ffcd3913\",\"/knowledge-medium/pr-preview/pr-1790/src/data/invalidation.js\":\"61bd0bf6a784dd91\",\"/knowledge-medium/pr-preview/pr-1790/src/data/kernelDataExtension.js\":\"7818716d0cec7411\",\"/knowledge-medium/pr-preview/pr-1790/src/data/kernelPage.js\":\"db1325511b95a173\",\"/knowledge-medium/pr-preview/pr-1790/src/data/kernelValuePresetCores.js\":\"99d02860a0343812\",\"/knowledge-medium/pr-preview/pr-1790/src/data/localDbCorruptionSignal.js\":\"244633963edd1125\",\"/knowledge-medium/pr-preview/pr-1790/src/data/localDbStorage.js\":\"d65f80b08b3889b7\",\"/knowledge-medium/pr-preview/pr-1790/src/data/localDbVfs.js\":\"ceeb1031f60a38ec\",\"/knowledge-medium/pr-preview/pr-1790/src/data/localSchema.js\":\"047faf58849f53ae\",\"/knowledge-medium/pr-preview/pr-1790/src/data/maintenance.js\":\"605b7c2ace96733b\",\"/knowledge-medium/pr-preview/pr-1790/src/data/mergeProperties.js\":\"b49a22c948697b11\",\"/knowledge-medium/pr-preview/pr-1790/src/data/metricsConsoleHook.js\":\"9c15c4c24b6f68d0\",\"/knowledge-medium/pr-preview/pr-1790/src/data/migrationsPage.js\":\"ccb2e70bd4b412c8\",\"/knowledge-medium/pr-preview/pr-1790/src/data/mutators.js\":\"92d1c2641f5eb1e0\",\"/knowledge-medium/pr-preview/pr-1790/src/data/orderKey.js\":\"f0c9539ac39a9465\",\"/knowledge-medium/pr-preview/pr-1790/src/data/orderKeyPlacement.js\":\"791318ce7ac7b9df\",\"/knowledge-medium/pr-preview/pr-1790/src/data/outlineSurface.js\":\"5ab6d277d20ad329\",\"/knowledge-medium/pr-preview/pr-1790/src/data/pendingEditorContent.js\":\"3c2eeac7321b3cd1\",\"/knowledge-medium/pr-preview/pr-1790/src/data/pendingUploadsSql.js\":\"992489998fc1db72\",\"/knowledge-medium/pr-preview/pr-1790/src/data/pluginStateExtensions.js\":\"1fc9a514609b17ae\",\"/knowledge-medium/pr-preview/pr-1790/src/data/powerSyncLogger.js\":\"01e291c7c3ed595a\",\"/knowledge-medium/pr-preview/pr-1790/src/data/projectorRuntime.js\":\"b683df597f469003\",\"/knowledge-medium/pr-preview/pr-1790/src/data/properties.js\":\"ab85bba16cabaa19\",\"/knowledge-medium/pr-preview/pr-1790/src/data/propertiesPage.js\":\"f40c1119f6c0fb07\",\"/knowledge-medium/pr-preview/pr-1790/src/data/propertyChildren.js\":\"c3a2d632dc2a3351\",\"/knowledge-medium/pr-preview/pr-1790/src/data/propertyDefinitionFanout.js\":\"46ff6dc3f2b808d6\",\"/knowledge-medium/pr-preview/pr-1790/src/data/propertyDefinitionMetadata.js\":\"697532ce57d41465\",\"/knowledge-medium/pr-preview/pr-1790/src/data/propertyDefinitionRegistry.js\":\"7d329e0d7c68f2ea\",\"/knowledge-medium/pr-preview/pr-1790/src/data/propertyDisplayMode.js\":\"1f63334a0805231d\",\"/knowledge-medium/pr-preview/pr-1790/src/data/propertyRowCreation.js\":\"8dc3c96cf26b87d8\",\"/knowledge-medium/pr-preview/pr-1790/src/data/propertySchemaCreation.js\":\"b9ac23121af495ef\",\"/knowledge-medium/pr-preview/pr-1790/src/data/propertySeeds.js\":\"3493008a90a225d7\",\"/knowledge-medium/pr-preview/pr-1790/src/data/recentsPage.js\":\"2f7d6aed24bbe98a\",\"/knowledge-medium/pr-preview/pr-1790/src/data/refTargetComparableProperty.js\":\"d9357481f184f67b\",\"/knowledge-medium/pr-preview/pr-1790/src/data/referenceBlock.js\":\"d0319b8d7a8a2919\",\"/knowledge-medium/pr-preview/pr-1790/src/data/rejectedUploads.js\":\"b8967c2a4c3654d7\",\"/knowledge-medium/pr-preview/pr-1790/src/data/releasePowerSyncConnection.js\":\"81a9530a01eee3ff\",\"/knowledge-medium/pr-preview/pr-1790/src/data/repo.js\":\"bd0157f4f068948a\",\"/knowledge-medium/pr-preview/pr-1790/src/data/repoProvider.js\":\"9c6aac15b49eae06\",\"/knowledge-medium/pr-preview/pr-1790/src/data/rowProperty.js\":\"08c8f6ed3c4af93b\",\"/knowledge-medium/pr-preview/pr-1790/src/data/searchFilter.js\":\"06fdb936c31279df\",\"/knowledge-medium/pr-preview/pr-1790/src/data/seedIdentityLedger.js\":\"1f8e534ac277c153\",\"/knowledge-medium/pr-preview/pr-1790/src/data/stateBlocks.js\":\"5f8fdf79a532c410\",\"/knowledge-medium/pr-preview/pr-1790/src/data/structuralEditPolicy.js\":\"61baf2d9dd887b06\",\"/knowledge-medium/pr-preview/pr-1790/src/data/structuralInsert.js\":\"f79b7d3d380defc5\",\"/knowledge-medium/pr-preview/pr-1790/src/data/subtreeDelete.js\":\"8e3ad90d0abd543f\",\"/knowledge-medium/pr-preview/pr-1790/src/data/syncStreamLock.js\":\"01a66b3e1ecc4161\",\"/knowledge-medium/pr-preview/pr-1790/src/data/syncedTableSqlRecognizer.js\":\"82ad3dc5a38f4942\",\"/knowledge-medium/pr-preview/pr-1790/src/data/syncedTableWriteGuard.js\":\"0f4632f6cac4434e\",\"/knowledge-medium/pr-preview/pr-1790/src/data/targets.js\":\"66fffd4102022146\",\"/knowledge-medium/pr-preview/pr-1790/src/data/typeColors.js\":\"fc53c81e2ec50039\",\"/knowledge-medium/pr-preview/pr-1790/src/data/typeDefinitionMetadata.js\":\"f25bc6b31a9485b5\",\"/knowledge-medium/pr-preview/pr-1790/src/data/typeDefinitionRegistry.js\":\"19cd8dcec0885bc0\",\"/knowledge-medium/pr-preview/pr-1790/src/data/typeExtraction.js\":\"2664d337f8fbcc0e\",\"/knowledge-medium/pr-preview/pr-1790/src/data/typeInitialValues.js\":\"07e2aba75edc4a60\",\"/knowledge-medium/pr-preview/pr-1790/src/data/typePropertyGroups.js\":\"96f8a806dc20630e\",\"/knowledge-medium/pr-preview/pr-1790/src/data/typeSeeds.js\":\"af80448b41b9ca60\",\"/knowledge-medium/pr-preview/pr-1790/src/data/typeTagger.js\":\"6ac3b4a1ae4b01fe\",\"/knowledge-medium/pr-preview/pr-1790/src/data/typedRecords.js\":\"73bcb96362ecc19a\",\"/knowledge-medium/pr-preview/pr-1790/src/data/typesPage.js\":\"be39bd40da90debe\",\"/knowledge-medium/pr-preview/pr-1790/src/data/userPrefs.js\":\"c5b8e71d70fca3db\",\"/knowledge-medium/pr-preview/pr-1790/src/data/userSchemasService.js\":\"f562c808c40c886b\",\"/knowledge-medium/pr-preview/pr-1790/src/data/userTypesService.js\":\"008ea5a8cefce287\",\"/knowledge-medium/pr-preview/pr-1790/src/data/valuePresetRegistry.js\":\"8f69f2ab7dd4887e\",\"/knowledge-medium/pr-preview/pr-1790/src/data/visibleChildren.js\":\"6962d6a77b3252d1\",\"/knowledge-medium/pr-preview/pr-1790/src/data/workspaceConversion.js\":\"0be3ceaa89fe3882\",\"/knowledge-medium/pr-preview/pr-1790/src/data/workspaceFirstSync.js\":\"b0995a2edde12539\",\"/knowledge-medium/pr-preview/pr-1790/src/data/workspaceIdNamespace.js\":\"9de157857391305d\",\"/knowledge-medium/pr-preview/pr-1790/src/data/workspaceSchema.js\":\"09f1ff78800cc562\",\"/knowledge-medium/pr-preview/pr-1790/src/data/workspaces.js\":\"de2811fea60e94d4\",\"/knowledge-medium/pr-preview/pr-1790/src/data/writeAheadLog.js\":\"1b437346ed32d94f\",\"/knowledge-medium/pr-preview/pr-1790/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1790/src/editor/BlockPasteShellDecorator.js\":\"d88140bff42df3e9\",\"/knowledge-medium/pr-preview/pr-1790/src/editor/atTrigger.js\":\"31cb0c6376286eda\",\"/knowledge-medium/pr-preview/pr-1790/src/editor/autocomplete.js\":\"233392ae94cbd235\",\"/knowledge-medium/pr-preview/pr-1790/src/editor/codeMirrorExtensions.js\":\"293ed0a8e8c74886\",\"/knowledge-medium/pr-preview/pr-1790/src/editor/contentFlush.js\":\"182dd15f16987b4f\",\"/knowledge-medium/pr-preview/pr-1790/src/editor/defaultInteractions.js\":\"e4a3b137d0ea07e6\",\"/knowledge-medium/pr-preview/pr-1790/src/editor/editSettleSignal.js\":\"93146a800e793852\",\"/knowledge-medium/pr-preview/pr-1790/src/editor/insertImage.js\":\"0c4d3aaaeb02ebb3\",\"/knowledge-medium/pr-preview/pr-1790/src/editor/referenceCompletionRange.js\":\"a0189dabc2ae505d\",\"/knowledge-medium/pr-preview/pr-1790/src/editor/referenceTargetTypes.js\":\"bef7b1f598ef138e\",\"/knowledge-medium/pr-preview/pr-1790/src/editor/syntaxContext.js\":\"ff9543f768cf56f6\",\"/knowledge-medium/pr-preview/pr-1790/src/editor/triggerMatch.js\":\"4b6284a76344f87f\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/AppRuntimeProvider.js\":\"2d5dc2523532a10d\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/BlockFocusShellDecorator.js\":\"63950933ca028602\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/ExtensionRenderBoundary.js\":\"08568312ca8b19e3\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/PanelContentRecovery.js\":\"aacbad2939e84d62\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/apiCatalog.js\":\"039f71955e102eb4\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/appRuntimeController.js\":\"40ed99fcda903590\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/approveExtensionHere.js\":\"fd4a7a9b219b8cc9\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/armedCutAppMount.js\":\"628402b4d3622080\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/batchableKeyedStore.js\":\"c91f58332bb5b815\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/blockInteraction.js\":\"34421287f627bd5a\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/blockSelectionAction.js\":\"0425c2955e54c3ce\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/buildApprovalRecord.js\":\"3c22c38a6ed374de\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/compileExtensionModule.js\":\"dac6c720a5588dc7\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/compiledModuleCache.js\":\"984bde21c63a9c9f\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/continuousGestures.js\":\"8d7e1e51584ffae4\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/core.js\":\"4ce6cf09a3c39dcc\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/defaultRenderers.js\":\"77cfd70af8696acc\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/definitionFanoutAppMount.js\":\"189c9daae410bd84\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/dialogAppMount.js\":\"cbb63717f93591a2\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/dynamicExtensionSeeds.js\":\"06c906f9c1e97584\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/dynamicExtensions.js\":\"b25a0d39e09d8532\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/exampleExtensions.js\":\"bed21782a558088d\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/extensionApprovalStatus.js\":\"b8c9955fd4760c1c\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/extensionImportPolicy.js\":\"a34f1551fd143bbd\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/extensionLoadErrorToast.js\":\"04bc97e990233ef7\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/extensionLoadErrors.js\":\"e0daa8f3d942fac5\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/extensionLookup.js\":\"544c0b6e7761fd45\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/extensionToggles.js\":\"e7e6ade801baaf86\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/extensionUtilitiesCss.js\":\"894f899ea4de8f0d\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/kernelPageDeletionGuard.js\":\"11e6b8af7fcf1071\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/liveRuntime.js\":\"7306ca2fe9ff14c0\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/normalizeExtensionSource.js\":\"17f7f67739ff8691\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/openExtensionsSettings.js\":\"df2904c1a4cad470\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/overridesCache.js\":\"46de9b240a887726\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/pluginIds.js\":\"0bc97c88040bcf72\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/processorRejectionToast.js\":\"a76adb4c877819e3\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/runtimeActions.js\":\"23fafdc124a4c091\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/runtimeContext.js\":\"a5e521eb2300e0ad\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/staticAppExtensions.js\":\"324e0bc746537389\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/staticDataExtensions.js\":\"217462847d0fe252\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/toastAppMount.js\":\"d99d99dce939f8c0\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/transpileExtension.js\":\"f6d8f41823f2ef1e\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/useOverrides.js\":\"5a00dd65c23195ec\",\"/knowledge-medium/pr-preview/pr-1790/src/extensions/useShortcutSurfaceActivations.js\":\"6539e25170a738e5\",\"/knowledge-medium/pr-preview/pr-1790/src/facets/discoverToggleTree.js\":\"7b54e02b7cca7632\",\"/knowledge-medium/pr-preview/pr-1790/src/facets/facet.js\":\"f3a1944a283e2d43\",\"/knowledge-medium/pr-preview/pr-1790/src/facets/resolveAppRuntime.js\":\"0e972f31a5fca1e2\",\"/knowledge-medium/pr-preview/pr-1790/src/facets/runtimeEvents.js\":\"b2ef06677487ef62\",\"/knowledge-medium/pr-preview/pr-1790/src/facets/togglable.js\":\"81560601ecb762cb\",\"/knowledge-medium/pr-preview/pr-1790/src/facets/variantFacet.js\":\"c9e2b3e0816f2993\",\"/knowledge-medium/pr-preview/pr-1790/src/facets/verbFacet.js\":\"245736f27074334c\",\"/knowledge-medium/pr-preview/pr-1790/src/hooks/block.js\":\"d6df5db3467bff4d\",\"/knowledge-medium/pr-preview/pr-1790/src/hooks/focusedChild.js\":\"d9283ba68ccae66d\",\"/knowledge-medium/pr-preview/pr-1790/src/hooks/propertySchemas.js\":\"10127f765bff5a3c\",\"/knowledge-medium/pr-preview/pr-1790/src/hooks/typeRegistry.js\":\"a2946314d269f26e\",\"/knowledge-medium/pr-preview/pr-1790/src/hooks/useAncestorCrumbs.js\":\"8ba80980248116c5\",\"/knowledge-medium/pr-preview/pr-1790/src/hooks/useAutocompleteListbox.js\":\"b490bc4d25a23044\",\"/knowledge-medium/pr-preview/pr-1790/src/hooks/useDebouncedSearch.js\":\"e0b67dfb3b0430e4\",\"/knowledge-medium/pr-preview/pr-1790/src/hooks/useDebouncedValue.js\":\"4e4d637241e07b93\",\"/knowledge-medium/pr-preview/pr-1790/src/hooks/useFacetValue.js\":\"44f99f3d243cc06c\",\"/knowledge-medium/pr-preview/pr-1790/src/hooks/useIsFocalRender.js\":\"80658a573f50d1e6\",\"/knowledge-medium/pr-preview/pr-1790/src/hooks/useIsReadOnly.js\":\"db67a7b577a0e3f5\",\"/knowledge-medium/pr-preview/pr-1790/src/hooks/useMaterializeBacklog.js\":\"42a52e8e293ab58c\",\"/knowledge-medium/pr-preview/pr-1790/src/hooks/useMinuteClock.js\":\"c2c14023770f6cb1\",\"/knowledge-medium/pr-preview/pr-1790/src/hooks/usePanelLayoutProjection.js\":\"a00c6ddd27507dc0\",\"/knowledge-medium/pr-preview/pr-1790/src/hooks/usePendingInvitations.js\":\"e6da7dadf35367fb\",\"/knowledge-medium/pr-preview/pr-1790/src/hooks/useRendererRegistry.js\":\"3e19cdee06640d5b\",\"/knowledge-medium/pr-preview/pr-1790/src/hooks/useRetainedFieldRows.js\":\"324f6360d32c7c9b\",\"/knowledge-medium/pr-preview/pr-1790/src/hooks/useWorkspaces.js\":\"a2bc0168dba7cc20\",\"/knowledge-medium/pr-preview/pr-1790/src/lib/utils.js\":\"95ec03ab24b76253\",\"/knowledge-medium/pr-preview/pr-1790/src/main.js\":\"85abdb9b540aecef\",\"/knowledge-medium/pr-preview/pr-1790/src/markdown/MarkdownImage.js\":\"fdab64ffc9be209e\",\"/knowledge-medium/pr-preview/pr-1790/src/markdown/blockSeparators.js\":\"dff8290ba8bda140\",\"/knowledge-medium/pr-preview/pr-1790/src/markdown/context.js\":\"5c41f553ca84033b\",\"/knowledge-medium/pr-preview/pr-1790/src/markdown/defaultMarkdownExtension.js\":\"ac8afbe1fdbc2c32\",\"/knowledge-medium/pr-preview/pr-1790/src/markdown/extensions.js\":\"df45f3fa889f3c53\",\"/knowledge-medium/pr-preview/pr-1790/src/markdown/renderMarkdownHtml.js\":\"c73c3817092b17e1\",\"/knowledge-medium/pr-preview/pr-1790/src/minimal-editor.js\":\"4ced7627f6a47a69\",\"/knowledge-medium/pr-preview/pr-1790/src/paste/armedCut.js\":\"d648a0b2d0d9a272\",\"/knowledge-medium/pr-preview/pr-1790/src/paste/captureMediaVerb.js\":\"14e644c141d038cc\",\"/knowledge-medium/pr-preview/pr-1790/src/paste/clipboard.js\":\"f121f9ec05eb8323\",\"/knowledge-medium/pr-preview/pr-1790/src/paste/decision.js\":\"c3846d2e36506b45\",\"/knowledge-medium/pr-preview/pr-1790/src/paste/operations.js\":\"c6dce488d8982913\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/account-header/AccountHeaderItem.js\":\"3031a6e852af4189\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/account-header/index.js\":\"0eb79d66e9a146d0\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"bbb6d48d2c80c1b0\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-dispatch-companion/askAgent.js\":\"223f38b7a5b2861b\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-dispatch-companion/askedStore.js\":\"2cbe88cd4fdcc169\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"5038909b01d3d451\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-dispatch-companion/chipState.js\":\"67c5793a5a1ec5b5\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-dispatch-companion/dataExtension.js\":\"5fa9ce0823f3bb21\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-dispatch-companion/index.js\":\"e010798161165103\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"637efc8e06c718d3\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-dispatch-companion/retryAgent.js\":\"4d6062e1b8361665\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-dispatch-companion/schema.js\":\"22396b7413b1db88\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/AgentTokensDialog.js\":\"ca9adebcc9500015\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/BridgePairingDialog.js\":\"61a6898887f889c6\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/addMedia.js\":\"ad77ce641e50b443\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/agentViews/backlinks.js\":\"340339480738988b\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/agentViews/block.js\":\"6049147ebaf715b5\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/agentViews/context.js\":\"8afac7b69f334336\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/agentViews/displayIds.js\":\"f76b50d951a1b92f\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/agentViews/index.js\":\"188d59095e90142f\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/agentViews/outline.js\":\"5af7b5d7836dd0a9\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/agentViews/properties.js\":\"d4939c67d1c907ad\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/agentViews/refs.js\":\"e43cfbfc43534623\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"3a862dea525b132d\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/agentViews/search.js\":\"63234bd2e2bd4800\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/agentViews/shared.js\":\"5839d53fe67c6065\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"ea4873fd111c3992\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/agentViews/text.js\":\"273be9b6694e3f5e\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/agentWrites.js\":\"84627b21417d3dd2\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/authoringCatalog.js\":\"6617747660cc8f6c\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/blockRefTargets.js\":\"ae87793f042682b4\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/bridge.js\":\"780c12d2622bff46\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/bridgeLoop.js\":\"b6532a9ff23693e6\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/changeHistory.js\":\"8e06fd6b7b75c50a\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/commands.js\":\"46a2c3d888aecc75\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/commentsCommands.js\":\"de8614ede58f8f3f\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/dataExtension.js\":\"e4f5e7924b5335e1\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/dataModelGuide.js\":\"2c81cdffb5cd4858\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/dayPropertyInputs.js\":\"87072a25645d2502\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/describeRuntime.js\":\"ccf499c431c1e06d\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/extensionLint.js\":\"9a2d6660fe75a47b\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/grainAudit.js\":\"96d3b39dd4175dd4\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/healthCommand.js\":\"344c6b19f37b804d\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/index.js\":\"2af2ea442210032c\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/presetIdentity.js\":\"66630f205e103c3b\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"8519f906a4bc54d2\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/readMedia.js\":\"702800611cf93be3\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/schema.js\":\"db584536f12b3500\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/serialization.js\":\"c3cc5b36da7d2305\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/targets.js\":\"35e895f82d03e943\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/tokens.js\":\"034386cf7443825a\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/watchEvents.js\":\"5f3e7e8bb78cf90a\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/workspaceGuard.js\":\"0ec462255a1c3010\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/agent-runtime/writeCommands.js\":\"4876a07bf262bef8\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/alias/AliasCollisionToast.js\":\"a2ca0f1a8c0efdc7\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/alias/DuplicateNameBanner.js\":\"207f54c139ee94b2\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/alias/collisionMerge.js\":\"aed17664da75ba31\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/alias/dataExtension.js\":\"6860835eefde0730\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/alias/index.js\":\"692caccc69bcbbbd\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/alias/mergeCollisionAction.js\":\"dee818cf00f34ac5\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/alias/pageStyling.js\":\"356cb340a82e3d51\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/alias/rejectionToast.js\":\"ee78a6d6d886e434\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/alias/syncProcessor.js\":\"9d24d8d7d344a781\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/actions.js\":\"d0a34d3922fdf767\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/addComment.js\":\"a7bd0c3d3b0d6da0\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/anchor.js\":\"11fbf2ba4cbe557e\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/anchorState.js\":\"16409bd79db18414\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/commentCard.js\":\"6f2f615f4d1d7390\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/commentLinks.js\":\"e887e12f36ca3854\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/commentMoveActions.js\":\"a1ba204f9cc0b42e\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/commentTargetPicker.js\":\"705132c259263ce5\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/confirmThreadDeletion.js\":\"78afd41e459878b6\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/container.js\":\"38274fe3be9f2885\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/dataExtension.js\":\"335e14137e5b80d8\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/deleteComment.js\":\"ed515f1d068dd8f2\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/highlights.js\":\"364e21aaae2baa70\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/index.js\":\"50e4dbebb22414b3\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/linkedCommentsPill.js\":\"415bfba5c1f1f6f8\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/margin.js\":\"7a7adc9063ac57c4\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/marginAnchorLinks.js\":\"d60949beca823f89\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/marginSchema.js\":\"c5b4f1150b637049\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/newComment.js\":\"3e21b2031b90f10a\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/placement.js\":\"bd3e8e1d6952db5c\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/queries.js\":\"84189fd35fa9c750\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/quotePosition.js\":\"9b87a14624e49b74\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/quotedIn.js\":\"36e3890c59d6a57c\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/quotedRange.js\":\"5fc7de4f2b6b254c\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/rangeRefs.js\":\"36d5698921695be4\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/readHighlights.js\":\"d8f2bcfbb506e44f\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/readSelection.js\":\"9f759cb5c33e1318\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/readSelectionUi.js\":\"da345d9f0b0718a6\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/reanchor.js\":\"87c2362a4831d472\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/schema.js\":\"1469bd55ed822e75\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/scope.js\":\"ed8149b28f5d8e1f\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/scopeThreads.js\":\"c291e09b44d19314\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/splitRetarget.js\":\"3b97a68357ffc2e0\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/suggestionCard.js\":\"392f1b14d3031ab4\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/suggestions.js\":\"50c39cf19214f625\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/summaries.js\":\"1c9fb6a54abe7c40\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/summaryBatch.js\":\"a4e40ae42a9ef732\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/surface.js\":\"9c2af4c4966be75a\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/threadNavigation.js\":\"ce0f1a2c074abdfd\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/threads.js\":\"76dd774effe4e6e8\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/ui.js\":\"914a3218f8c3bf81\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/annotations/uiStore.js\":\"8df5eb5934de0d07\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/app-intents/appIntents.js\":\"1aa2887dd3c7c5a0\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/app-intents/index.js\":\"02cd8ee96fd176bf\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/app-update-prompt/index.js\":\"210ca846d9f7fb18\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/app-update-prompt/status.js\":\"b316f9bd77e99193\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"2ab5f2af39ed81dc\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/MediaBlockRenderer.js\":\"45b7c332a38447b1\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/MediaDownLaneReplicator.js\":\"afe9755deb3da3fe\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/MediaUploadReconciler.js\":\"04322e5c9395b222\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/assetDownLane.js\":\"c7910d8953bb7aee\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/assetResolver.js\":\"58b28bf74ecf18d3\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/assetUpload.js\":\"ab56b5b03f85acfe\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/attachmentCleanerIO.js\":\"aa05ad7698c0be21\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/audit/supabaseAuditIO.js\":\"f3acc7367e361108\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/blobStore.js\":\"a19db5484a184b45\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/browserMedia.js\":\"911168e07ec7e081\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/byteStore.js\":\"698633ece07cbbd0\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/cleanerIO.js\":\"2d04886f7ebf6f65\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/cleanupAttachments.js\":\"a4c0ddabcc12ffa0\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/dataExtension.js\":\"0a6d3a2817295cda\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/downLane.js\":\"60eb0e22a47b4a52\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/index.js\":\"6d36587234449b84\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/insertImageContribution.js\":\"81817c6f07e3c52a\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/laneArming.js\":\"8a0f80405da18c51\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/laneLock.js\":\"1daaf37aea4f46ee\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/mediaBlock.js\":\"171615656d546467\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/mediaCapture.js\":\"dad298d1625b57b7\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/mediaLanes.js\":\"0c54fb84ba8f2370\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/mediaViewers.js\":\"b56043ecbcfd93f1\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/mediaViewersFacet.js\":\"387018b32667bbf2\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/pasteCapture.js\":\"9be1955c4483b91d\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/resolver.js\":\"03ffab2da6e746a4\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/retryUploadsAction.js\":\"6a9991f4cfb4ea3c\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/storagePaths.js\":\"e1bf648d8f0af967\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/uploadDrain.js\":\"0355a8a96b26fa67\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/uploadLaneStatus.js\":\"aaaf2797c904902a\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/uploadReconcile.js\":\"66809e342d5497e2\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/uploadRecovery.js\":\"a5e2e7336d5ab4a5\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/uploadStore.js\":\"ad4d24e3e2ea231f\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/attachments/useAssetObjectUrl.js\":\"8ee2ae757eab2b8d\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"8717858420d98f29\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/backlinks-view/BacklinksViewSection.js\":\"efaa39dbb818228d\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/backlinks-view/facet.js\":\"cc7cd27871cf9d6f\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/backlinks-view/index.js\":\"61a0638d2dd7231e\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/backlinks-view/prop.js\":\"3ac49ff383769f60\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/backlinks/BacklinkFilters.js\":\"b02d1b6ad3981341\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"cd8f3ae26b5aff34\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/backlinks/BlockEntry.js\":\"2697e3d107177b94\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/backlinks/LinkedReferences.js\":\"b392a0fda3ed89d7\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"070b7daacb61436f\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/backlinks/dailyNoteDefaults.js\":\"2937c943699624b8\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/backlinks/dataExtension.js\":\"fe13c4efbe3fe427\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/backlinks/edgeExclusions.js\":\"28076a9b6ce3a497\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/backlinks/filterProperty.js\":\"c2e95623726d0a93\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/backlinks/index.js\":\"dd8244b6d2275be4\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"f88e096081a06cce\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/backlinks/inline-counts/applies.js\":\"4058f02f0f0d548a\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/backlinks/inline-counts/countQuery.js\":\"8aa810423aa26481\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/backlinks/inline-counts/expansionStore.js\":\"4f4dccda120c5fe4\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/backlinks/inline-counts/index.js\":\"63944bd233cbf368\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"b89558e96b7dfaae\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/backlinks/presentationInvalidation.js\":\"b61f3ab93e6991ef\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/backlinks/propertyEditorOverride.js\":\"02ca99a3e993253e\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/backlinks/propertyFilter.js\":\"3f7091d7a06f502a\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/backlinks/query.js\":\"6f94d1334cc8c5c3\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/backlinks/resolveFilter.js\":\"f273bb5ad64c9497\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/backlinks/sourceBatch.js\":\"1e8ce14ad6002e0a\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/backlinks/sources.js\":\"57fbe29f68493527\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/backlinks/useBacklinks.js\":\"0132d39d1ca6d0e3\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"9c7f33ddb903994f\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/birthday/BirthdayCelebration.js\":\"981b454af41a82eb\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/birthday/BirthdayOverlay.js\":\"7122a4490cc9ea03\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/birthday/gate.js\":\"64cc42a6c8f52baa\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/birthday/index.js\":\"f1e2a23e1b7ced90\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/birthday/wolfTheme.js\":\"7f7dbd4cd7f9dcf2\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/block-drag/BlockDragLayer.js\":\"41cf1f4f97ed537d\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/block-drag/dragController.js\":\"9034e44b2af809c4\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/block-drag/dropTarget.js\":\"2582c4348fbb982d\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/block-drag/index.js\":\"3da6f7cc11769957\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/block-drag/projection.js\":\"0373c3a5eca9c6f5\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/block-info/BlockMetaCard.js\":\"f06178c57961e8ed\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/block-info/index.js\":\"f2a6bfa58150aede\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/block-tagging/AddTagDialog.js\":\"c7163e673c7c61c1\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"c6ba63036aac7f98\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/block-tagging/TagNameIssueHint.js\":\"61639f588151122d\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/block-tagging/addTagAction.js\":\"4ac2908b65e9de28\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/block-tagging/appendTag.js\":\"e0d56f9fa64f7adc\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/block-tagging/config.js\":\"acf4350c882d530b\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/block-tagging/dataExtension.js\":\"fa5535a0f90e309d\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/block-tagging/index.js\":\"36f5d8e45214b1a3\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/block-tagging/propertyEditorOverride.js\":\"93b7467763a56a8d\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/breadcrumbs/BreadcrumbList.js\":\"638992c205530ccd\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"9abd21740c63b2bc\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/breadcrumbs/Breadcrumbs.js\":\"a3450ae2187578c1\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"0d77cfcf3c461d00\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"6bb0d5d1d85a2282\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/breadcrumbs/index.js\":\"f1a7db8c79a869ae\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"b790a9311eac573b\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/character-counter/CharacterCountItem.js\":\"aec25a4012a679b6\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/character-counter/ProfilePropertyEditor.js\":\"b00a4fb898d71285\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/character-counter/actions.js\":\"5081b49273c414ba\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/character-counter/blockType.js\":\"8b10d820bad5c4e5\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/character-counter/charCount.js\":\"8e2181685be0f080\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/character-counter/dataExtension.js\":\"c30bc01b1c4ae28d\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/character-counter/index.js\":\"9ca8423ad3d5f8a0\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/character-counter/profiles.js\":\"c954c8100461b3ad\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/character-counter/properties.js\":\"999268777ed40573\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/character-counter/subtree.js\":\"282acee5474f7d05\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/character-counter/textCounts.js\":\"64471dd24b75ddbb\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/colemak-keybindings/index.js\":\"d01da76d264ba6b5\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/command-palette/CommandPalette.js\":\"c0c798c3eccb5417\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/command-palette/HeaderItem.js\":\"4884c7ac03e418db\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/command-palette/context.js\":\"f214b1d8539a8beb\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/command-palette/index.js\":\"67b4866034effa6a\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/command-palette/selection.js\":\"ebeef9506bb6d6c9\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/command-palette/toggleStore.js\":\"2f7bd1a78f9ff6b8\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/command-palette/useCommandPaletteActions.js\":\"de98bec14ee81baf\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/contributors/ContributorBadges.js\":\"8d9fc91afd70580c\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/contributors/ProfilePicture.js\":\"9a713e2902a5ced4\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/contributors/author.js\":\"fb19894d11e16d6f\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/contributors/codeMirrorExtensions.js\":\"6cdde00a2cad0e26\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/contributors/dataExtension.js\":\"3f8b519b73540333\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/contributors/index.js\":\"7e1cb1c242812d20\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/contributors/mentionAutocomplete.js\":\"9ae93294e0cc5579\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/contributors/processor.js\":\"bc8eb979791616e9\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/contributors/profiles.js\":\"4f28531d3f3378c4\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/contributors/queries.js\":\"b37032f5d7c57463\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/contributors/schema.js\":\"8fc9d3bf4ef97944\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/contributors/useCommentAuthor.js\":\"814f18c9f6c196d3\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"adf07ce01ad1205b\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/cursor-follows-scroll/followOrigin.js\":\"5ca7a980b8007dab\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/cursor-follows-scroll/index.js\":\"dcb880d2eb2b9b2f\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"80163de63ad35000\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"7ec62fc063e8592c\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/daily-notes/CalendarGrid.js\":\"74d083a6e8dd589e\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/daily-notes/DailyNotePicker.js\":\"8af58cb8bf3abd3d\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"897a4b0affe2ab53\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/daily-notes/DateNavDecorator.js\":\"8f774b112d6a6329\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/daily-notes/DateScrubOverlay.js\":\"dcad2b215b06cfc5\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/daily-notes/DayPropertyControl.js\":\"6cbef72428d29474\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/daily-notes/DayValueReferenceControl.js\":\"1f21ee723503b181\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/daily-notes/HeaderItem.js\":\"e2d2358c7f23a6a0\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/daily-notes/ReschedulePicker.js\":\"7adc0e99c67efd90\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/daily-notes/SpreadDatesDialog.js\":\"4ddc53fa29c36f84\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/daily-notes/actions.js\":\"161b06377ee65ce9\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/daily-notes/blockDateAdapter.js\":\"646da9234e14d2d5\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/daily-notes/calendar.js\":\"de128889614dfa0f\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/daily-notes/dailyNotes.js\":\"8967b3fe405539e5\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/daily-notes/dataExtension.js\":\"e1e7634debe2f6ab\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/daily-notes/dateScrubActions.js\":\"ba460f4e4f2be7f9\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/daily-notes/dateScrubGesture.js\":\"83cbd7dffd499983\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/daily-notes/dateScrubGestureActions.js\":\"b599e591a158e166\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/daily-notes/dateScrubRecognizer.js\":\"e7df1d7b39a90b2d\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/daily-notes/dayProperty.js\":\"2289fd0424b7cb5c\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"05853c3560926d85\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/daily-notes/deletionGuard.js\":\"31fda19346b2ce46\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/daily-notes/dueQuery.js\":\"defbc09ac0c7fcfb\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/daily-notes/index.js\":\"2e783ea313e66b94\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/daily-notes/landing.js\":\"667cae52bbfa657d\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/daily-notes/localSchema.js\":\"6c37e14ad380e58c\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/daily-notes/referenceDateAdapter.js\":\"7ab7a21e5daa0142\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/daily-notes/rescheduleAction.js\":\"c6a7ae0f70ce004d\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/daily-notes/schema.js\":\"660a37c112bcf2da\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/daily-notes/spreadBlockDates.js\":\"a6611412600cee4c\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/daily-notes/spreadDatesAction.js\":\"54dd09ec8378cadd\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/daily-notes/today.js\":\"60d22d8d5c65e3b1\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"084d96cea7840671\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"f139dca670706ffd\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/data-integrity/audit.js\":\"edf710566e9ddbe2\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/data-integrity/auditAction.js\":\"283d9f12f253569e\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/data-integrity/auditRanges.js\":\"9b1e3e7b6d3f137e\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/data-integrity/diagnosticsSource.js\":\"f69477c348f7e58f\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/data-integrity/divergenceScan.js\":\"c0fdc37401dadd20\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/data-integrity/index.js\":\"d8827bb7c2754c5e\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/data-integrity/propertyChildrenChecks.js\":\"55c06cb54b605669\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/data-integrity/referencesMirror.js\":\"95403b537033a074\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/data-integrity/rowJson.js\":\"25d6000c8ef5aa75\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/data-integrity/schedule.js\":\"61b047bfb10cf610\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/data-integrity/store.js\":\"24286d797eec692f\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/db-maintenance/action.js\":\"0cf212d1ce6531de\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/db-maintenance/index.js\":\"7ad6d70fc3c4a81f\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/db-maintenance/plugin.js\":\"34bafb3c50528acd\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"3904f88c664a0eba\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/db-mirror/actions.js\":\"d2a40ce3667d990b\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/db-mirror/changeMarker.js\":\"67b05de190776193\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/db-mirror/diagnostics.js\":\"d4fa15e613a58f6b\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/db-mirror/fileSystemAccess.js\":\"5987ff1cb0680d35\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/db-mirror/filenames.js\":\"ab4dc4169464470b\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/db-mirror/index.js\":\"d2d0aaa94cbeabd7\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/db-mirror/mirror.js\":\"4a4040597dd82d67\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/db-mirror/runLock.js\":\"6a5640affa7aa5e0\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/db-mirror/runtimeHealth.js\":\"18f138ff7963a434\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/db-mirror/schedule.js\":\"5a405728eab4ea51\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/db-mirror/store.js\":\"c0ef0f27201c09d6\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/default-themes/index.js\":\"74b830d3398ddfd5\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/default-themes/themes.js\":\"59a0d90a9bd56306\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/diagnostics/facet.js\":\"2eec56756baad2d5\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/diagnostics/useDiagnostics.js\":\"2c85ba52c51421d1\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/extension-prompts/dismissals.js\":\"199f12017bc2d16b\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/extension-prompts/index.js\":\"9573e9cb2dbf8228\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/extension-prompts/status.js\":\"31aed17c3f6d093f\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/extension-prompts/store.js\":\"e1de984ee828d2d0\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"fde6aeb78e4bc9d2\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/extensions-settings/ExtensionsSettings.js\":\"ee965062782bffc5\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/extensions-settings/actions.js\":\"088328797e159b9d\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/extensions-settings/config.js\":\"a9ec6cc58a4739bf\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/extensions-settings/dataExtension.js\":\"ccc2588e04e39fc9\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/extensions-settings/effect.js\":\"9c4844983ae8ab5d\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/extensions-settings/index.js\":\"8aeba1803cbba039\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/extensions-settings/propertyEditorOverride.js\":\"a1db176c8738fbbc\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/extensions-settings/useToggleTree.js\":\"f989a9af5a25b683\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/extract-type/ExtractTypeDialog.js\":\"5331816440fa168b\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"956dabbbf1ca6787\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/extract-type/PropertyShapePicker.js\":\"9c38f34e4498e9af\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/extract-type/action.js\":\"8feedf6fb45b22ff\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/extract-type/index.js\":\"200ffde76045f0b4\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/find-replace/FindReplaceDialog.js\":\"b75cf89cfdaac9b2\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/find-replace/HeaderItem.js\":\"893fee31bdda4c3f\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/find-replace/dataExtension.js\":\"12fd33c31392bac1\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/find-replace/index.js\":\"c8090572edc5fe87\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/find-replace/search.js\":\"dfd1ed3112894e8d\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/find-replace/toggleStore.js\":\"d1d771a7ef477802\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/geo/LocationPropertyEditor.js\":\"bf3111569f2b8599\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/geo/MapView.js\":\"70dd03ffa621eb31\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/geo/blockTypes.js\":\"df81ec4e1efdb55e\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/geo/codeMirrorExtensions.js\":\"3dc88f706d007eb2\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/geo/createOrFindPlace.js\":\"709f97147be395f3\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/geo/currentLocation.js\":\"2392d33a2828ee57\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/geo/dataExtension.js\":\"26e367e2889d8a71\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/geo/geoContentDecorator.js\":\"21792c2852b947c1\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/geo/googlePlacesClient.js\":\"421b340f7abcbc67\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/geo/index.js\":\"fa492786f327c661\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/geo/locationsPage.js\":\"ecdbf0143feb2346\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/geo/mapViewport.js\":\"ceee35926797acef\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/geo/pickCurrentLocation.js\":\"8311b96e479337d7\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/geo/placeAutocomplete.js\":\"9381c599a277e0b9\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/geo/placeNameCollision.js\":\"14aeea08d366a1f9\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/geo/properties.js\":\"e889e145e8ff32ca\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/geo/propertyEditorOverrides.js\":\"f9b5e47412f41311\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/geo/query.js\":\"30c87d98c81c7db1\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/geo/usePlaceSearch.js\":\"2227accfba967f9a\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"ef04390c09a44474\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"d81f08480676ae08\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"9cc254427ed89824\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/grouped-backlinks/config.js\":\"cfc95ab8be3c053f\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/grouped-backlinks/dataExtension.js\":\"0b48d2da01210844\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/grouped-backlinks/facet.js\":\"1a2cf5bc347da727\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/grouped-backlinks/grouping.js\":\"16e0259ca70a9efe\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/grouped-backlinks/index.js\":\"94da04470c3857d0\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"5cbeb80a77623101\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/grouped-backlinks/query.js\":\"d563ef0c90d28db9\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/grouped-backlinks/resolveConfig.js\":\"e1ffe6281f29b39b\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"fffb5df100b2d470\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"fc5186b6917b4b84\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/html-document/HtmlDocumentContent.js\":\"5038329aa100de27\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/html-document/HtmlFrame.js\":\"58154b5ae33146b4\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/html-document/actions.js\":\"ac0125ec72d9cafe\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/html-document/blockType.js\":\"00145f75a60dc425\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/html-document/confirmRunScripts.js\":\"299c56cc1c18637d\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/html-document/dataExtension.js\":\"76a77cd0c1e56384\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/html-document/frameAnnotations.js\":\"fbc1d89ac026a810\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/html-document/frameDocument.js\":\"b3f2462b79d24c3f\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/html-document/frameTheme.js\":\"a4494518fdda9de2\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/html-document/index.js\":\"99ed0db589c7c4ee\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/html-document/scriptConsent.js\":\"39953c147968a019\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/html-document/sourceMap.js\":\"d70bd1c2e5241fc5\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/html-document/useDocumentScripts.js\":\"52197673d669ae67\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/interaction-metrics/index.js\":\"26ba3b5f09dfafa3\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/interaction-metrics/record.js\":\"fb57fe867dcf7587\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/interaction-metrics/recordStore.js\":\"7037bbbd593758cf\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/interaction-metrics/responsiveness.js\":\"165561e52b5245f4\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/interaction-metrics/schedule.js\":\"32933a5779fa7cef\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/interaction-metrics/sessionContext.js\":\"f4695dbb78df38cc\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"7da699b20e76a598\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"a6121952393e61de\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/keybindings-settings/actions.js\":\"83dcc2fc59aa2133\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/keybindings-settings/config.js\":\"e257ad410c747c26\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/keybindings-settings/dataExtension.js\":\"7116318ea565b57c\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/keybindings-settings/effect.js\":\"331e22274db9bcf3\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/keybindings-settings/index.js\":\"3e6cbf81a398b964\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/keybindings-settings/keyCapture.js\":\"32c4409677771ecb\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/keybindings-settings/overrideStore.js\":\"a1efaf875ff07e3c\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"2383e67226921a8b\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/left-sidebar/HeaderItem.js\":\"cd3440f46ed64096\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/left-sidebar/LeftSidebar.js\":\"7d705ee2cf02608c\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/left-sidebar/actions.js\":\"22c31c8320833eba\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/left-sidebar/facet.js\":\"92c92fc5975b0619\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/left-sidebar/index.js\":\"4984ed7700ebaa4b\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/left-sidebar/shortcuts.js\":\"cbc940fef8e3461e\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/left-sidebar/toggleStore.js\":\"277945501ba9854c\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/merge-blocks/MergePicker.js\":\"973d5de892fed91e\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/merge-blocks/index.js\":\"adf71ee3143b492e\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/merge-blocks/mergeAction.js\":\"1c942118d425a7f7\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/merge-blocks/strategy.js\":\"42b0556238fec600\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/mobile-bottom-nav/Button.js\":\"b44c2cb57e199bf5\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"ba63b7e5f8e0555d\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/mobile-bottom-nav/defaultItems.js\":\"9c20d2c6d05442ba\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/mobile-bottom-nav/facet.js\":\"bb2dc1dffad442dd\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/mobile-bottom-nav/index.js\":\"ffb75c5862bb0502\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"b1c197af7af0ac06\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/mobile-keyboard-toolbar/actions.js\":\"2a0d210dada7e38e\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"4c9d2dbee162fce4\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/mobile-keyboard-toolbar/facet.js\":\"78a65cfbec411312\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/mobile-keyboard-toolbar/index.js\":\"30845a3d7266c366\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/move-blocks/MoveDestinationPicker.js\":\"3318af34662da653\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/move-blocks/blockSubtreeMembership.js\":\"a04379350cb1fbd2\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/move-blocks/contextMenuItem.js\":\"35e8fff863b282dc\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/move-blocks/index.js\":\"fb8d226aef24f6ca\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/move-blocks/moveAction.js\":\"1fee20064ef9558e\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/move-blocks/moveBlocks.js\":\"b7f42ab3ac48d6c4\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/move-blocks/selectionAfterMove.js\":\"2f35f56e767aca8e\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/onboarding/TutorialBanner.js\":\"b7bb361cb0212609\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/onboarding/action.js\":\"0b5c44388498aa1b\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/onboarding/bannerDismissal.js\":\"37e33361bb92fa0a\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/onboarding/documents/cheatSheet.js\":\"e6b6e01321e4c2a3\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/onboarding/index.js\":\"3b0a660ce6894528\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/onboarding/keys.js\":\"a3b77c315079c462\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/onboarding/landing.js\":\"a81623ec5cd24119\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/onboarding/outline.js\":\"ff6bdced6b3c04bd\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/onboarding/seed.js\":\"985ea5c6a36adbaf\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/perf-monitor/PerfTrendDialog.js\":\"3331bcd7588854d9\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/perf-monitor/analyze.js\":\"4bc5958f5205208e\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/perf-monitor/diagnosticsSource.js\":\"c7db778f4ae3e2e8\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/perf-monitor/index.js\":\"d97678de61594931\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/perf-monitor/load.js\":\"b18704dd5410ce76\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/perf-monitor/monitorRun.js\":\"2660b86ae8f00005\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/perf-monitor/schedule.js\":\"983b581fc3af46b4\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/perf-monitor/series.js\":\"0f1f0dc8bde20912\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/perf-monitor/store.js\":\"5c71c9bc46706ed5\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/perf-monitor/trendAction.js\":\"94828fb3336b861e\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/perf-monitor/verdict.js\":\"28490ea457e02c10\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/plain-outliner/clickToEditAction.js\":\"8b3e93425f317b5c\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/plain-outliner/index.js\":\"61f43bdb50fb6dab\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/plain-outliner/interactions.js\":\"4d153f758d1ff132\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"fb60093730aa25d8\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/properties-migration/MigrationGate.js\":\"13c6b56d10ef1154\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/properties-migration/MigrationGateDialog.js\":\"226ab0c7645af413\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/properties-migration/action.js\":\"c953df1a4390e5e5\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/properties-migration/index.js\":\"a5fea4743533c85d\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/properties-migration/localRunMessage.js\":\"ee7d3a7ec9226884\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/properties-migration/plugin.js\":\"33074aafb053ecef\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/properties-migration/progressReport.js\":\"1a339e624b5f7988\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/properties-migration/sweepProgress.js\":\"752afae5400d5647\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/property-rows/FieldRowRenderer.js\":\"63a194fe8c71295b\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/property-rows/ValueRowRenderer.js\":\"4e61d78e8bd322df\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/property-rows/actions.js\":\"2329beebc2063190\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/property-rows/autocomplete.js\":\"7f0a60bdf87d26b5\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/property-rows/fieldRow.js\":\"078dda97901e98fd\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/property-rows/index.js\":\"21c4ff76275f518c\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/property-rows/referenceWarning.js\":\"1ffe4cffdc0ff4cb\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/property-rows/valueAutocomplete.js\":\"d6eac34d8502241e\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/property-rows/valueSchema.js\":\"53b7b5fd71c9efa5\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/quick-find/HeaderItem.js\":\"20d84befe70eccb2\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/quick-find/QuickFind.js\":\"884d79d28f1bd848\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/quick-find/index.js\":\"dfca2fc51f86cf02\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/quick-find/recents.js\":\"5a35e2e16b029ba7\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/quick-find/resultItems.js\":\"0319473a7e29886f\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/quick-find/selection.js\":\"6596822e90acd93e\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/quick-find/toggleStore.js\":\"e2e9b11b95b872f7\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/recents/HeaderItem.js\":\"de2508dad26c27be\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/recents/RecentsPageBlockRenderer.js\":\"738733a7d7626c69\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/recents/grouping.js\":\"27cc7719867a62cb\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/recents/index.js\":\"95a2b315c0d3ff0d\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/recents/target.js\":\"7210396b6de8a02a\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/references/codeMirrorExtensions.js\":\"10eb3eeeb4377ca5\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/references/contentPrefill.js\":\"effa926438e7d73b\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/references/dataExtension.js\":\"22ef8ce4ddf8725e\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/references/index.js\":\"030deb4deb5bff91\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"9259ff1f67a750fc\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/references/invalidation.js\":\"275f608fb980b3e5\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/references/localSchema.js\":\"75dacf0e907ebdd4\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/references/markdown/blockrefs/index.js\":\"77e0f5a6d2d813d9\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"1a6d4096d44f9d22\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/references/markdown/index.js\":\"da90f3e24e3cbcb9\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/references/markdown/referenceNode.js\":\"d6ff943a943bd47b\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/references/markdown/remark-reference-occurrences.js\":\"97a5a70eb8704524\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"ce5c8c58e9b4ad01\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/references/markdown/wikilinks/index.js\":\"e2899664d7817dd3\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"ea07ec5e36f1ab05\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"30b11189008819cb\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/references/mergeRetargetProcessor.js\":\"65e6e86575cc2553\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/references/parseFence.js\":\"7e46c49cc581bf14\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/references/referenceParser.js\":\"bcb234ee182d1f1e\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/references/referenceProjection.js\":\"bc4321d97a729591\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/references/referencesProcessor.js\":\"a66266d314fb9a53\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/references/renameProcessor.js\":\"5124da69eb8c13e4\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/references/spanReplacement.js\":\"d590a98d78412875\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/rich-paste/htmlToOutline.js\":\"305a86a3c04cd740\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/rich-paste/index.js\":\"65ad198e0dbf7618\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/rich-paste/normalizeClipboardDom.js\":\"ac81d7f034a3b21c\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/rich-paste/pasteDecision.js\":\"ddc7a874ab4e6ed6\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/roam-import/action.js\":\"06f4ac27c6aa9c44\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/roam-import/blockIds.js\":\"68f8f016d2c3656b\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/roam-import/content.js\":\"707b02b244a52428\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/roam-import/effect.js\":\"2bf93a3ef0baa6ad\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/roam-import/ids.js\":\"ce0d5bf37eed8c07\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/roam-import/import.js\":\"ee134af90df130fd\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/roam-import/index.js\":\"72615a211ba75255\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/roam-import/plan.js\":\"2abd4790749957f4\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/roam-import/plugin.js\":\"1bc4cc1f802f6082\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/roam-import/promotion.js\":\"736957362d922c9c\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/roam-import/properties.js\":\"a14cc5504ece8cf3\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/roam-import/references.js\":\"2043cf20dee11f37\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/roam-import/report.js\":\"286f651822896002\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/roam-import/roamMemo.js\":\"89a5f33a8db8330e\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/roam-import/runtime.js\":\"2acaf3ee25d71228\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/roam-import/schemaReconciliation.js\":\"421947189a97efb3\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/roam-import/srsMarkers.js\":\"e56f921466f42e34\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/roam-import/todo.js\":\"f9446625c7895df3\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/roam-import/typeCandidates.js\":\"e0fe04cdeb9561c4\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/roam-import/types.js\":\"ab587793f335eaa3\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/search-health/index.js\":\"6a6bbbab2294b7f5\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/search-health/store.js\":\"645d1e36d1f42ded\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/shortcut-help/HeaderItem.js\":\"137f60b0bc39cb9d\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"5c4d4a94c119478c\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/shortcut-help/index.js\":\"4f3b49b6db1aa61d\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/shortcut-help/model.js\":\"5b2981124e27d574\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/shortcut-help/toggleStore.js\":\"037e774818c78fd6\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/shortcut-help/useKeyInspector.js\":\"b7c75039023689e0\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"784bc6dbd20e53c6\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/spatial-navigation/ShellDecorator.js\":\"8a69853fb5753122\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/spatial-navigation/actions.js\":\"0f8dc4db60500b24\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/spatial-navigation/exclusionsFacet.js\":\"74e376f00821aacc\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/spatial-navigation/index.js\":\"0427c6c6c1365836\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/spatial-navigation/shell.js\":\"6638663370bb06f2\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/spatial-navigation/surface.js\":\"35fba7c2d7826c6d\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/spatial-navigation/walker.js\":\"ad72b1ad0f9c3345\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/srs-rescheduling/RescheduleToast.js\":\"f9ae88ce2ac4bcd6\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/srs-rescheduling/dataExtension.js\":\"fdaa79f16d29831a\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/srs-rescheduling/index.js\":\"080e2c3ef0850def\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/srs-rescheduling/indicator.js\":\"c44076f8752707d6\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/srs-rescheduling/moveSrsState.js\":\"7002d4677e0d889c\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"aa9cc7b30d9881bd\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/srs-rescheduling/scheduler.js\":\"ab5f3217f496091d\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/srs-rescheduling/schema.js\":\"0c18766a73b8c220\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"2356b0473f7db8a0\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/srs-rescheduling/srsClipboard.js\":\"5f29f9ca291d704d\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"6beeef3d8752e40f\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/srs-review/DailyNoteReviewHint.js\":\"d54596efe2b7a0f8\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/srs-review/DeckPicker.js\":\"013432cc3d49cd75\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/srs-review/ReviewControls.js\":\"bc11352becd4d74f\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/srs-review/ReviewDeckRenderer.js\":\"c4aa1c365acc5ca7\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/srs-review/ReviewSession.js\":\"ff0935ccadd56a24\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/srs-review/actions.js\":\"bf03e9b12396eedf\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/srs-review/archive.js\":\"4fef931248a6332b\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/srs-review/dataExtension.js\":\"080ad0a3cb95401c\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/srs-review/deck.js\":\"6857d200197cf6d0\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/srs-review/dueQuery.js\":\"033f8a077a584862\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/srs-review/gradeDecision.js\":\"db5074d60d3d3551\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/srs-review/index.js\":\"16ded69e7447c641\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/srs-review/keyHints.js\":\"94ae20358c513eeb\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/srs-review/reviewCardLayout.js\":\"69d2d44e8392dece\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/srs-review/reviewProgress.js\":\"8613ad19e511b64d\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/srs-review/schema.js\":\"3c995f215a348dcc\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/srs-review/useDueCards.js\":\"2830502476607576\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/startup-metrics/index.js\":\"f391b5d8af39c45a\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/startup-metrics/record.js\":\"daa891b5b085a7f0\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/storage-persistence/index.js\":\"19057a706c8d777b\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/storage-persistence/persistenceStatus.js\":\"960bd7715be6e9c1\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/storage-persistence/requestAction.js\":\"6929f5362baa2766\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/supertags/TypeChipsDecorator.js\":\"ee781684262824b9\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/supertags/codeMirrorExtensions.js\":\"d4e6a73e8c3b7d5c\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/supertags/index.js\":\"2cde33583c5cedda\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/supertags/typeAutocomplete.js\":\"0939d2d74def8b3c\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"7eee103eee0ba560\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/swipe-quick-actions/actions.js\":\"1ee3ef85eaa3e566\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/swipe-quick-actions/anchor.js\":\"15013f7cb130e3ba\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/swipe-quick-actions/events.js\":\"2374f36ee71eed30\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/swipe-quick-actions/gestureActions.js\":\"fb498a9fd668fc44\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/swipe-quick-actions/index.js\":\"6abb3f3e32caccb1\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"3461572f2f913fbb\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/sync-metrics/collect.js\":\"4539623da60634c2\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/sync-metrics/index.js\":\"6784dd694001b7bf\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/sync-metrics/record.js\":\"38ee92896a9f8272\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/system-status/RejectionDialog.js\":\"29eeacf27a33ab6b\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/system-status/SystemStatusHeaderItem.js\":\"cf91dbfc0ea48e7a\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/system-status/index.js\":\"72db18661320c788\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/system-status/model.js\":\"e1738b68bc70aa56\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/system-status/queueCounts.js\":\"af7cba0f79747255\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/system-status/rejectedHelpers.js\":\"b8492c489765cb6c\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/system-status/rematerializeAction.js\":\"7384d4adf26b9ed6\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/system-status/useHysteresis.js\":\"60c58024b35bd8e2\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/tables/ColumnHeaders.js\":\"6f8776fa65e9a5f6\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/tables/QueryUi.js\":\"361cafdfe2795c6a\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/tables/TableLayout.js\":\"73b4086ade4a5946\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/tables/actions.js\":\"47526969f3767634\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/tables/cellEdits.js\":\"54ffce74cc3f4d9e\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/tables/childrenViews.js\":\"628c1fbf916fd0ca\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/tables/columns.js\":\"ca5305787db9fdb9\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/tables/controller.js\":\"179a180302beeec9\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/tables/convert.js\":\"2c05a9a701102470\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/tables/dataExtension.js\":\"538302b476b88092\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/tables/index.js\":\"391ac4f770ecef13\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/tables/keys.js\":\"511e174e613ff48e\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/tables/model.js\":\"2f78ce911af0dae2\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/tables/query/QueryText.js\":\"6f23f0c3e91ffea9\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/tables/query/backfill.js\":\"0115d9a72944856a\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/tables/query/completion.js\":\"0e839136d049278c\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/tables/query/format.js\":\"339db5d144607019\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/tables/query/parse.js\":\"a1fae871fc052d1d\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/tables/query/queryValue.js\":\"b810415ed2268c1d\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/tables/query/registrations.js\":\"8ea37a4797761fb5\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/tables/query/source.js\":\"339da1aaff40a631\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/tables/registry.js\":\"c8926c0c5d041a26\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/tables/rowGutter.js\":\"898be5679b03de42\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/tables/rowVerbs.js\":\"430b94d85eba482c\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/tables/schema.js\":\"bc7642122dd0169e\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/tables/sort.js\":\"faa4c7720c4d9b09\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/theme-toggle/effect.js\":\"211c2a9da373cce1\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/theme-toggle/index.js\":\"a31127f4bff7bd12\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/theme-toggle/theme.js\":\"be65fb68dffbf343\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/todo/actions.js\":\"70411e7544a5bbba\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/todo/dataExtension.js\":\"c76db268c0b162f5\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/todo/index.js\":\"0904882b70477dfd\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/todo/schema.js\":\"ec5c8e2a709a1cc8\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/touch-selection/TouchSelectionLayer.js\":\"6e68de992e1f5723\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/touch-selection/actions.js\":\"a8aa6547034e8192\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/touch-selection/defaultItems.js\":\"28530618a1bcf17c\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/touch-selection/facet.js\":\"08e53142a3f9994a\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/touch-selection/holdRecognizer.js\":\"0afd1f1f8016f50f\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/touch-selection/index.js\":\"c25fdc5ca59c4416\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/update-indicator/UpdateIndicator.js\":\"ff2b0e9df76054e1\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/update-indicator/index.js\":\"d9918b84c2b09ae7\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/update-indicator/loadTimes.js\":\"cb5dbff06e5230e3\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/video-player/VideoNotesRenderer.js\":\"c89c2d4d4be9384b\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/video-player/VideoPlayerRenderer.js\":\"aec8da15d63624ce\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/video-player/VideoTimeStamp.js\":\"c448ab1a873fedd3\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/video-player/actions.js\":\"45dbfdae5c4ea470\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/video-player/index.js\":\"f7248095e06d4416\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/video-player/markdown.js\":\"1666ce3cbb368a0d\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/video-player/notes.js\":\"436205f3438ce547\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/video-player/registry.js\":\"90cbc0f87a2ffe79\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/video-player/remark-timestamps.js\":\"5131d08b65ea3391\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/video-player/view.js\":\"92f0d61bf8f10d75\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/vim-link-hints/LinkHints.js\":\"316462dcbff040ab\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/vim-link-hints/index.js\":\"53d116f019e4c663\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/vim-link-hints/model.js\":\"1cd9f4d2ad54372b\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/vim-link-hints/settings.js\":\"90ba6d0e67d591d5\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/vim-normal-mode/actions.js\":\"1e32665ca7b08c0d\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/vim-normal-mode/index.js\":\"6d5222c3d26ed025\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/vim-normal-mode/interactions.js\":\"de97e293ddfd2528\",\"/knowledge-medium/pr-preview/pr-1790/src/plugins/workspace-header/index.js\":\"ccb87edd0629cccc\",\"/knowledge-medium/pr-preview/pr-1790/src/registerServiceWorker.js\":\"0a6b273deb0c81fb\",\"/knowledge-medium/pr-preview/pr-1790/src/requestPersistentStorage.js\":\"495888a4a86a685e\",\"/knowledge-medium/pr-preview/pr-1790/src/services/authRequestDeadline.js\":\"41c8439947bc9f62\",\"/knowledge-medium/pr-preview/pr-1790/src/services/authStorage.js\":\"461c153854310096\",\"/knowledge-medium/pr-preview/pr-1790/src/services/powersync.js\":\"b5b6462e45b79f3b\",\"/knowledge-medium/pr-preview/pr-1790/src/services/supabase.js\":\"80d71092c1959b17\",\"/knowledge-medium/pr-preview/pr-1790/src/services/uploadErrorClassifier.js\":\"f69a9e53481d44ad\",\"/knowledge-medium/pr-preview/pr-1790/src/shortcuts/ActiveContexts.js\":\"d2bfaf670a77d1b8\",\"/knowledge-medium/pr-preview/pr-1790/src/shortcuts/HotkeyReconciler.js\":\"52d97f06cbd668b3\",\"/knowledge-medium/pr-preview/pr-1790/src/shortcuts/WipeLocalDataDialog.js\":\"b301c8df4c8aef86\",\"/knowledge-medium/pr-preview/pr-1790/src/shortcuts/actionDispatch.js\":\"46138d7d90707a87\",\"/knowledge-medium/pr-preview/pr-1790/src/shortcuts/actionKeyHints.js\":\"d44331bd7c26a194\",\"/knowledge-medium/pr-preview/pr-1790/src/shortcuts/actionRefItems.js\":\"ce8fe6100c50cfd0\",\"/knowledge-medium/pr-preview/pr-1790/src/shortcuts/applyKeybindingOverrides.js\":\"737894432d116864\",\"/knowledge-medium/pr-preview/pr-1790/src/shortcuts/blockActions.js\":\"be4521f32f5dca30\",\"/knowledge-medium/pr-preview/pr-1790/src/shortcuts/blockMergeGesture.js\":\"2234fe21696f7321\",\"/knowledge-medium/pr-preview/pr-1790/src/shortcuts/canonicalizeChord.js\":\"10a7c244d2a1f861\",\"/knowledge-medium/pr-preview/pr-1790/src/shortcuts/defaultContexts.js\":\"4fe97eab0e4f3c7d\",\"/knowledge-medium/pr-preview/pr-1790/src/shortcuts/defaultShortcuts.js\":\"98d5db593a4c98f5\",\"/knowledge-medium/pr-preview/pr-1790/src/shortcuts/effectiveActions.js\":\"38bf9553a94a5722\",\"/knowledge-medium/pr-preview/pr-1790/src/shortcuts/formatChord.js\":\"3545d4c9e95d781a\",\"/knowledge-medium/pr-preview/pr-1790/src/shortcuts/gestureAction.js\":\"dd46a4fee371962e\",\"/knowledge-medium/pr-preview/pr-1790/src/shortcuts/gestureBinding.js\":\"1f5ef300ce769360\",\"/knowledge-medium/pr-preview/pr-1790/src/shortcuts/holdRegistry.js\":\"f0013366d2964da3\",\"/knowledge-medium/pr-preview/pr-1790/src/shortcuts/keybindingConflicts.js\":\"3022aa3edaaf8b77\",\"/knowledge-medium/pr-preview/pr-1790/src/shortcuts/keybindingOverrides.js\":\"83a97481cf508a35\",\"/knowledge-medium/pr-preview/pr-1790/src/shortcuts/pointerAction.js\":\"e2661eef429ed027\",\"/knowledge-medium/pr-preview/pr-1790/src/shortcuts/resolve.js\":\"68311cc3b22a7e56\",\"/knowledge-medium/pr-preview/pr-1790/src/shortcuts/runAction.js\":\"1a70dfdbe739d874\",\"/knowledge-medium/pr-preview/pr-1790/src/shortcuts/sequenceMatcher.js\":\"1cfea7bbde1e29eb\",\"/knowledge-medium/pr-preview/pr-1790/src/shortcuts/types.js\":\"216e7560265bbfe2\",\"/knowledge-medium/pr-preview/pr-1790/src/shortcuts/useActionContext.js\":\"25d8ba9525c60e1d\",\"/knowledge-medium/pr-preview/pr-1790/src/shortcuts/useActionDiscovery.js\":\"f5f5145a3843739c\",\"/knowledge-medium/pr-preview/pr-1790/src/shortcuts/utils.js\":\"e8b83860e864feb1\",\"/knowledge-medium/pr-preview/pr-1790/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1790/src/sw/bootStore.js\":\"0e40399f31709328\",\"/knowledge-medium/pr-preview/pr-1790/src/sw/previewDatabases.js\":\"73a1dcb5cffc2352\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/byteTransform.js\":\"807c88417db8da80\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/conversion/attachmentCleaner.js\":\"142549bdede7b88e\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/conversion/bundle/attachmentParts.js\":\"b66085e8479aed44\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/conversion/bundle/bundleParts.js\":\"ef6195bfdb45c2bb\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/conversion/bundle/bundleRecord.js\":\"b8083ef5943656b5\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/conversion/bundle/manifest.js\":\"1dac730b57d26f94\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/conversion/bundle/takeBundle.js\":\"a225c90605a6a8b9\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/conversion/bundle/verifyBundle.js\":\"1dffbc1ed2302e1a\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/conversion/cleaningStage.js\":\"c09011266ba35495\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/conversion/conversionKey.js\":\"5f5f698a02165351\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/conversion/conversionServer.js\":\"64314bc55f205836\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/conversion/flip.js\":\"1bce348db04ca353\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/conversion/flipAttempts.js\":\"51a22b11de319fcc\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/conversion/pages.js\":\"cb40e927cd026c29\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/conversion/preflight.js\":\"ccdd7d555f167e74\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/conversion/reseal.js\":\"c344cf01204ac794\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/conversion/runConversion.js\":\"502928f72f5fefbd\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/conversion/runLock.js\":\"1c35538c612ab92e\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/conversion/sealing.js\":\"ca95be79ed05a87a\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/conversion/sealingStage.js\":\"194077b76e1ffe5f\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/conversion/stage.js\":\"0b8f59de15a44507\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/conversion/verifyReseal.js\":\"4451ed1239b7b8f6\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/crypto/aad.js\":\"4ffc2ccc520dbef3\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/crypto/aead.js\":\"867feab370e71604\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/crypto/base32.js\":\"1bbdf9ce34d75d79\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/crypto/base64url.js\":\"b63dcec1a5227445\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/crypto/binaryEnvelope.js\":\"6c9b02716c65542b\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/crypto/byteAead.js\":\"668c47236674bf1b\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/crypto/canary.js\":\"38c86d30fb7a53e2\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/crypto/contentHash.js\":\"bb94a33f5bd9af3e\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/crypto/contentKey.js\":\"d6a4e0d69470a729\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/crypto/derivedIdNamespace.js\":\"221bf826c3534eb2\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/crypto/envelope.js\":\"3c95ec6e054529c5\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/crypto/hex.js\":\"5ff53cf1f5425623\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/crypto/sha256Hex.js\":\"3f08e648204d3962\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/crypto/workspaceKey.js\":\"0a2029048818d843\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/keys/conversionState.js\":\"6b071797d0bae26b\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/keys/flows/createEncryptedWorkspace.js\":\"a861a2b78c85bef3\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/keys/flows/pastedKey.js\":\"7030affaa49423ab\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"394fdf7f8029fc3b\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/keys/flows/upgradeWorkspacePin.js\":\"4d48496902fde8fa\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/keys/keyStore.js\":\"dfa0908b7356a758\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/keys/mintWorkspaceKey.js\":\"63738b62594ac399\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/keys/modePin.js\":\"bc29bfbfe9add4c9\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/keys/openWorkspaceKeys.js\":\"6e218a4ebc3c35d1\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/keys/resolveWorkspaceEntry.js\":\"8a4689c390422ecb\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/keys/resolver.js\":\"b08e90c92b04a096\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/keys/workspaceAccess.js\":\"51a907d4424e29e8\",\"/knowledge-medium/pr-preview/pr-1790/src/sync/transform.js\":\"918a579a613ee561\",\"/knowledge-medium/pr-preview/pr-1790/src/themeBootDefaults.js\":\"bfe5f9af2ac6a5bc\",\"/knowledge-medium/pr-preview/pr-1790/src/types.js\":\"18cf36d7847bd8b8\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/ClientLocalSettings.js\":\"0c3778512662b298\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/abortableSleep.js\":\"1b739e01f61eb596\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/array.js\":\"f4c5f962017c427c\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/backlinkAutocomplete.js\":\"049fa0975bc5bd74\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/blockCrumbs.js\":\"9017a375f04e9aa2\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/blockrefAutocomplete.js\":\"1a49f10933520e78\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/cadencedIdleJob.js\":\"13b6830ccf52672d\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/callbackSet.js\":\"88487603a59ecba3\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/clientId.js\":\"ed957591ae0d1ef4\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/codemirror.js\":\"dbf8ffdb897f327a\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/codemirrorCompletion.js\":\"3d471835afac99b1\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/copy.js\":\"baa3884d151f5edf\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/dailyPage.js\":\"61944c4b3a5cdfff\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/dbForensics.js\":\"99f084b502190663\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/dbForensicsHooks.js\":\"bbb42b2a9a919ded\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/deleteBlockThroughUi.js\":\"28b54353950d9db7\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/dialogs.js\":\"9028280412416f20\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/dom.js\":\"cb2c718c40f1d078\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/downloadBlob.js\":\"47451bb971af3e83\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/drawnWalk.js\":\"d4c453d97b50406c\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/exportSqliteDb.js\":\"849ee772f6481320\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/fileSystemAccess.js\":\"dea2168f494e16b7\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/flipSlide.js\":\"6958613409eb3e5f\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/fnv1a.js\":\"2a3c15a3610c22fe\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/formatBytes.js\":\"a87c32b2fab590b3\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/fuzzyRank.js\":\"a166024b8d05bb11\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/idbKeyedStore.js\":\"5e31328e36d4da2e\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/idleCallbackPolyfill.js\":\"fd595724c2233715\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/keyboardAwareScroll.js\":\"6b61b281f1a76f0e\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/keyboardViewport.js\":\"ca2b037b40b90def\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/lastWorkspace.js\":\"3d04b3979bdf79ef\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/layoutColumns.js\":\"641d3b90726dc716\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/layoutSessionDom.js\":\"ec44059161aacad3\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/layoutSessionId.js\":\"0d6e9410e8c81447\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/linkClickGestures.js\":\"8b1b7d1e3ca62d97\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/linkTargetAutocomplete.js\":\"a0ce744c5ee71534\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/localDbCorruption.js\":\"875e3e113c044a1c\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/localDbRecovery.js\":\"9365a7d8ab86268a\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/markdownParser.js\":\"189a96cf27152b07\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/memoize.js\":\"6e01221b33574791\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/nameFieldCommit.js\":\"09623433df5a8d18\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/nameList.js\":\"99be28324ba93c62\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/navigation.js\":\"0695bc7a141ef15b\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/omnilinerNamespace.js\":\"00c13d8292724af8\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/opfsPageScan.js\":\"ab04617a052c6ef7\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/panelClearance.js\":\"2b0c930956548f52\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/panelHistory.js\":\"d619bbf9c6dac4d8\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/panelLanes.js\":\"5772ce397fb385bc\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/panelLayoutProjection.js\":\"4f2767af4af3fa4e\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/panelScrollAnchor.js\":\"2b9b6a434aa3c94c\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/panelUrlFlags.js\":\"52e00aade58af8fc\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/platform.js\":\"add910e4deec3931\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/pluralize.js\":\"0c8dd4793cc86583\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/propertyCreation.js\":\"d777970b7ab594d2\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/propertyNavigation.js\":\"226130c9a31c58f6\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/propertyValueContext.js\":\"59806db6c2fa2f95\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/react.js\":\"dbf5a418c0a34e09\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/relativeDate.js\":\"b93248343f5fe0a8\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/relativeTime.js\":\"69f5739a523cee76\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/renderScope.js\":\"51e7bf04526371db\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/resolvedThenable.js\":\"fb28a51e9c14e1b6\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/routing.js\":\"dc3929c0c08c0bc9\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/safeMode.js\":\"2cb9b28de6c32efc\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/scheduleIdle.js\":\"609aad8017b0f93f\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/screenWakeLock.js\":\"2e10091ee6f2c7a7\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/selection.js\":\"be5ecfc2ebcf3251\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/softKeyboardGrab.js\":\"9958ac4ced3fc85c\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/startupTimeline.js\":\"7a97b6cc0237071e\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/state.js\":\"f8b9fb71e0483c32\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/string.js\":\"d754749cde5a9b7c\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/surfaceZoom.js\":\"36d1371929a9eaef\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/time.js\":\"bf0720309ac34d0f\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/toast.js\":\"fe72cbeeee4ad348\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/toggleStore.js\":\"3811a4bd3f4d52ca\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/untilStopped.js\":\"59e8eb9976f45236\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/userActivity.js\":\"33687eebaf3f52b9\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/viewTransition.js\":\"5f73223dc296a02a\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/viewport.js\":\"f4bc4a2568edda39\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/webLock.js\":\"5c39aa7d95facb27\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/workspaceRecovery.js\":\"74aecc12a7600094\",\"/knowledge-medium/pr-preview/pr-1790/src/utils/workspaceSnapshotStore.js\":\"397bafc7533ada04\",\"/knowledge-medium/pr-preview/pr-1790/src/vendor/react-compiler-runtime.js\":\"52b8183f32963285\",\"/knowledge-medium/pr-preview/pr-1790/src/vendor/react-dom-client.js\":\"94bec47040e7ee93\",\"/knowledge-medium/pr-preview/pr-1790/src/vendor/react-dom-server-edge.js\":\"ae5c17da119dc501\",\"/knowledge-medium/pr-preview/pr-1790/src/vendor/react-dom-server.js\":\"09dd191da51f64b6\",\"/knowledge-medium/pr-preview/pr-1790/src/vendor/react-dom-static-edge.js\":\"77a9cccb40783bfd\",\"/knowledge-medium/pr-preview/pr-1790/src/vendor/react-dom-static.js\":\"fcd4aa5b5d27a995\",\"/knowledge-medium/pr-preview/pr-1790/src/vendor/react-dom-test-utils.js\":\"3ee5560e867da0bf\",\"/knowledge-medium/pr-preview/pr-1790/src/vendor/react-dom.js\":\"30123fb50b4e478b\",\"/knowledge-medium/pr-preview/pr-1790/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1790/src/vendor/react-jsx-runtime.js\":\"5651d80569d135be\",\"/knowledge-medium/pr-preview/pr-1790/src/vendor/react.js\":\"700d7308cfe03381\",\"/knowledge-medium/pr-preview/pr-1790/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1790/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1790/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

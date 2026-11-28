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
		buildId: "213b8b5d6ab6-595b8ce2",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1928/\":\"4afc10cc43102216\",\"/knowledge-medium/pr-preview/pr-1928/index.html\":\"4afc10cc43102216\",\"/knowledge-medium/pr-preview/pr-1928/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1928/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1928/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1928/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1928/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1928/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1928/app.css\":\"636abd7c6bcf3d23\",\"/knowledge-medium/pr-preview/pr-1928/assets/FacadeVFS-CRZxYFb_.js\":\"880f8f095ae23b25\",\"/knowledge-medium/pr-preview/pr-1928/assets/OPFSCoopSyncVFS-CfAWntqp.js\":\"d1dce119ebc6837c\",\"/knowledge-medium/pr-preview/pr-1928/assets/OPFSWriteAheadVFS-DAxUWEmV.js\":\"fe982d97f1fb5075\",\"/knowledge-medium/pr-preview/pr-1928/assets/wa-sqlite-C1GWxKbM.js\":\"a9919635dd345c7e\",\"/knowledge-medium/pr-preview/pr-1928/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1928/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1928/assets/wa-sqlite-async-Cd5xvQif.js\":\"a3ac5ca4fdb0ade5\",\"/knowledge-medium/pr-preview/pr-1928/assets/worker-Bcd4UEir.js\":\"7ed3adf38aae62f6\",\"/knowledge-medium/pr-preview/pr-1928/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1928/chunks/app-39iH_Nz3.js\":\"85ac274e04884645\",\"/knowledge-medium/pr-preview/pr-1928/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1928/index.js\":\"2aa6217ea75cc913\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1928/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1928/assets/AccessHandlePoolVFS-BNHV6cBt.js\":\"72205b36b284c237\",\"/knowledge-medium/pr-preview/pr-1928/assets/IDBBatchAtomicVFS-CKCbZUhl.js\":\"bba5b1fab0f89d11\",\"/knowledge-medium/pr-preview/pr-1928/assets/MemoryVFS-C3eOMYXB.js\":\"55278a506ebbe8a3\",\"/knowledge-medium/pr-preview/pr-1928/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1928/assets/mc-wa-sqlite-CzIgSSxK.js\":\"fc9e606f96da1c42\",\"/knowledge-medium/pr-preview/pr-1928/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1928/assets/mc-wa-sqlite-async-m4Vc2K06.js\":\"db347b366876f1c6\",\"/knowledge-medium/pr-preview/pr-1928/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1928/chunks/AccessHandlePoolVFS-6z71SRtO.js\":\"b6aeec40e00710f1\",\"/knowledge-medium/pr-preview/pr-1928/chunks/FacadeVFS-WPCwsno3.js\":\"c6bbd14b1f25d15c\",\"/knowledge-medium/pr-preview/pr-1928/chunks/IDBBatchAtomicVFS-BN76HEJN.js\":\"740d5bdb2467636f\",\"/knowledge-medium/pr-preview/pr-1928/chunks/MemoryVFS-CEFrCNzs.js\":\"96976778997c8879\",\"/knowledge-medium/pr-preview/pr-1928/chunks/OPFSCoopSyncVFS-BMOkOMDE.js\":\"4dd299e16fb00bb3\",\"/knowledge-medium/pr-preview/pr-1928/chunks/OPFSWriteAheadVFS-DtQ_my7e.js\":\"4a9fa83877f550ae\",\"/knowledge-medium/pr-preview/pr-1928/chunks/Preview-BZwyLPMv.js\":\"fdf6faf2ef23d1be\",\"/knowledge-medium/pr-preview/pr-1928/chunks/babel-BHJmTJNa.js\":\"e63d95d8ac2f299c\",\"/knowledge-medium/pr-preview/pr-1928/chunks/card-Cg0v1IGB.js\":\"03f79ddba5222d2c\",\"/knowledge-medium/pr-preview/pr-1928/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1928/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1928/chunks/dist-BemEzUfZ.js\":\"a07e0bf24f92aebd\",\"/knowledge-medium/pr-preview/pr-1928/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1928/chunks/freezeExtensionImports-C9aaeSPQ.js\":\"53d6736e1c3bfdb6\",\"/knowledge-medium/pr-preview/pr-1928/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1928/chunks/lib-sLsWaEIT.js\":\"54ea87940a765649\",\"/knowledge-medium/pr-preview/pr-1928/chunks/mc-wa-sqlite-E5ChMKJo.js\":\"f2ca067048bfdf61\",\"/knowledge-medium/pr-preview/pr-1928/chunks/mc-wa-sqlite-async-CyVwS-Px.js\":\"f46750e24ab95dc9\",\"/knowledge-medium/pr-preview/pr-1928/chunks/react-AraExSze.js\":\"09f5afee7b78e537\",\"/knowledge-medium/pr-preview/pr-1928/chunks/react-B8ltvrmm.js\":\"1b6b84ff4c14aeca\",\"/knowledge-medium/pr-preview/pr-1928/chunks/react-B_lqaAFv.js\":\"53ca16c4f5d4a3b1\",\"/knowledge-medium/pr-preview/pr-1928/chunks/react-BwWRpR1j.js\":\"fa8142aea5999ae3\",\"/knowledge-medium/pr-preview/pr-1928/chunks/react-CYIVmNCF.js\":\"412465585670526a\",\"/knowledge-medium/pr-preview/pr-1928/chunks/react-Cj1U1d6R.js\":\"5e4315d585f65763\",\"/knowledge-medium/pr-preview/pr-1928/chunks/react-DGPdyUqT.js\":\"5fe2a0838a027301\",\"/knowledge-medium/pr-preview/pr-1928/chunks/react-DxSAn9pq.js\":\"9b1975ba035da091\",\"/knowledge-medium/pr-preview/pr-1928/chunks/react-dom-server-legacy.browser.production-C6AfgpYv.js\":\"5bad72f40f7e73f9\",\"/knowledge-medium/pr-preview/pr-1928/chunks/react-dom-server.browser.production-D6ZquAto.js\":\"9947971c2806b192\",\"/knowledge-medium/pr-preview/pr-1928/chunks/react-dom-server.edge.production-BjwptxQ0.js\":\"2c5fb95aea6dea99\",\"/knowledge-medium/pr-preview/pr-1928/chunks/server.browser-CCDn3jqS.js\":\"c85afc9f66591e67\",\"/knowledge-medium/pr-preview/pr-1928/chunks/textarea-BGUBHzX1.js\":\"f8c56c3b61352733\",\"/knowledge-medium/pr-preview/pr-1928/chunks/ui-D6IsY20P.js\":\"e4c1471949f2158d\",\"/knowledge-medium/pr-preview/pr-1928/chunks/wa-sqlite-CBSbcSTT.js\":\"bfdde3903204a5e8\",\"/knowledge-medium/pr-preview/pr-1928/chunks/wa-sqlite-async-CEpt2dAp.js\":\"aaaf960b4e52b332\",\"/knowledge-medium/pr-preview/pr-1928/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1928/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1928/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1928/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1928/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1928/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1928/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1928/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1928/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1928/src/App.js\":\"e519b944f2b9efc7\",\"/knowledge-medium/pr-preview/pr-1928/src/appUpdate.js\":\"8f9f4d20bfd5fdd6\",\"/knowledge-medium/pr-preview/pr-1928/src/appVersion.js\":\"f945b0fec55f6d68\",\"/knowledge-medium/pr-preview/pr-1928/src/bootstrap/initialLayout.js\":\"ff280dc379910ff2\",\"/knowledge-medium/pr-preview/pr-1928/src/bootstrap/openWorkspaceData.js\":\"d872f8796cbaf567\",\"/knowledge-medium/pr-preview/pr-1928/src/bootstrap/resolveWorkspace.js\":\"6a47289ad977077a\",\"/knowledge-medium/pr-preview/pr-1928/src/bootstrap/workspaceBootstrap.js\":\"09180a0e63ec20ff\",\"/knowledge-medium/pr-preview/pr-1928/src/components/BlockComponent.js\":\"bf321276e30c39cb\",\"/knowledge-medium/pr-preview/pr-1928/src/components/BlockCrumbs.js\":\"d1dc6f0b0f0620b1\",\"/knowledge-medium/pr-preview/pr-1928/src/components/BlockEditor.js\":\"dad77147f499ed04\",\"/knowledge-medium/pr-preview/pr-1928/src/components/BlockLoadingPlaceholder.js\":\"24181505e612825f\",\"/knowledge-medium/pr-preview/pr-1928/src/components/BlockProperties.js\":\"46d9352a3d01fb5e\",\"/knowledge-medium/pr-preview/pr-1928/src/components/BlockSearchPicker.js\":\"a1690fb6da57473e\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ConfirmBulkDeleteDialog.js\":\"cee74ee95e3266e5\",\"/knowledge-medium/pr-preview/pr-1928/src/components/DividerHandle.js\":\"cabfbdae9b4c71d7\",\"/knowledge-medium/pr-preview/pr-1928/src/components/DraftEditor.js\":\"9ef42e6869f3dc07\",\"/knowledge-medium/pr-preview/pr-1928/src/components/GutterPill.js\":\"7dd8f0b492824a5d\",\"/knowledge-medium/pr-preview/pr-1928/src/components/Header.js\":\"d8fe07c9e4bf6ee1\",\"/knowledge-medium/pr-preview/pr-1928/src/components/LazyBlockComponent.js\":\"f98fb53d2846afd9\",\"/knowledge-medium/pr-preview/pr-1928/src/components/Login.js\":\"bfeceaf3126f612f\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ZoomableSurface.js\":\"1978fcbe46423e62\",\"/knowledge-medium/pr-preview/pr-1928/src/components/editModeKeepalive.js\":\"bfd423cc8281f130\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyDisplay/PropertyDisplayScope.js\":\"fa02a70a9b5feaa6\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"9481514e060daf6a\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyEditors/RefPropertyEditor.js\":\"55d2d08c77f644f6\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyEditors/RefTargetTypePicker.js\":\"245794cecccec0b2\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyEditors/SelectPropertyEditor.js\":\"e4cbf0302e4fce90\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyEditors/TypesPropertyEditor.js\":\"66ad9416ea71c5d9\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyEditors/defaults.js\":\"e6281d4c352a051f\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyEditors/kernelValuePresets.js\":\"57b7b85c0276dc34\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyEditors/selectablePresets.js\":\"d5e3f7b131341f66\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyEditors/typesPropertyUi.js\":\"5e617cad2f5a4a0d\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanel/AddPropertyForm.js\":\"0f13034aedfa76db\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanel/PropertyPicker.js\":\"1468333bef4de595\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanel/PropertyRow.js\":\"cc5e496265ff3ce4\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanel/Rows.js\":\"c45a1aeeb3125449\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanel/actions.js\":\"5feae3280759308a\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanel/declarationOnly.js\":\"af34be5b4b11a27b\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanel/layout.js\":\"8fccd334e994e004\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanel/model.js\":\"5a741ac62b369c4a\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanel/shapeUi.js\":\"20aba772e5c28fa5\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanel/shapes.js\":\"be055215c893edf5\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanel/usePropertyEditingActivation.js\":\"3259c65a48d2aba3\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanel/visibility.js\":\"36717e0a5602fba6\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanelSections.js\":\"f89587f442602f6e\",\"/knowledge-medium/pr-preview/pr-1928/src/components/references/BlockEmbed.js\":\"4baa66ebd0088e42\",\"/knowledge-medium/pr-preview/pr-1928/src/components/references/BlockLink.js\":\"d779fc59b0b22359\",\"/knowledge-medium/pr-preview/pr-1928/src/components/references/BlockRef.js\":\"74e7bb8ab516319b\",\"/knowledge-medium/pr-preview/pr-1928/src/components/references/CompactReferenceLink.js\":\"bc3cbeece5cd1197\",\"/knowledge-medium/pr-preview/pr-1928/src/components/references/ReferenceLink.js\":\"442e764cb3c25aba\",\"/knowledge-medium/pr-preview/pr-1928/src/components/references/cycleGuard.js\":\"02e524f35aa80165\",\"/knowledge-medium/pr-preview/pr-1928/src/components/references/cycleGuardContext.js\":\"7d3f65efe82df4fd\",\"/knowledge-medium/pr-preview/pr-1928/src/components/references/linkInteraction.js\":\"bd46f30cb1def8f5\",\"/knowledge-medium/pr-preview/pr-1928/src/components/references/referenceLayout.js\":\"ced6da5a95a69dbd\",\"/knowledge-medium/pr-preview/pr-1928/src/components/references/useBlockRefAncestors.js\":\"340149e3fbaa4c56\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/BlockGutter.js\":\"0ce1f9f12f2bfb08\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/BlockInfoDialog.js\":\"be16a3b51443e25d\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/BlockReadText.js\":\"650457167c83e7ab\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/BlockTypeBlockRenderer.js\":\"d71f4155f3936550\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/BulletHoverCard.js\":\"c23c2bcc26805663\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/CodeMirrorContentRenderer.js\":\"0e26a0d01ff6faf6\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"d5f47900ebcab5a4\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/ColumnResizeHandles.js\":\"b69e23ba800e4a78\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"9860410e91f1f0ca\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/DefaultBlockRenderer.js\":\"797afa37fbcc910a\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/LayoutRenderer.js\":\"e8394f3296bc2bbe\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/MarkdownContentRenderer.js\":\"4366d5d2c652bd72\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/MissingDataRenderer.js\":\"594c8d860a43a7d5\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/PanelRenderer.js\":\"dbb0fb4e8c007fe8\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/PropertySchemaBlockRenderer.js\":\"a4603f62b62851b5\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/TopLevelRenderer.js\":\"b2ff269246aa63c4\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/blockGutterMode.js\":\"92a42f727342ed23\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/blockTitleText.js\":\"6ff624ae10854b36\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/fieldCreationKeydown.js\":\"c7e2a62fc5c8585c\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/layoutRootContext.js\":\"a78815ffb4663c04\",\"/knowledge-medium/pr-preview/pr-1928/src/components/typeChip/TypeChip.js\":\"46e3e90b29692d68\",\"/knowledge-medium/pr-preview/pr-1928/src/components/typeChip/chipStyle.js\":\"71d0f2a32f07ba51\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/anchored-floating.js\":\"68e91ed03ca2cc5a\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/button.js\":\"897e3477c3abdaaa\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/card.js\":\"74988fccea976d99\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/checkbox.js\":\"1ac67754f03ebae1\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/collapsible.js\":\"a13d3de3b0abf9d9\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/command.js\":\"b6191a83991ee125\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/context-menu.js\":\"6700dd9cfdd17a2a\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/dialog.js\":\"c5a88784f01ca649\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/dropdown-menu.js\":\"d67ac590b133b9c1\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/floating-listbox.js\":\"2c9763f25d4df97e\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/index.js\":\"a751b23747699f76\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/input.js\":\"3d96d4f977c3a5e5\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/kbd.js\":\"873dddfed789096d\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/label.js\":\"3fe504a16a78bfe8\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/textarea.js\":\"5d7dda38ac35d289\",\"/knowledge-medium/pr-preview/pr-1928/src/components/useEditModeYieldKeepalive.js\":\"57e8c4615d4c458f\",\"/knowledge-medium/pr-preview/pr-1928/src/components/util/BootFallback.js\":\"f7abc0251dbb7ebe\",\"/knowledge-medium/pr-preview/pr-1928/src/components/util/FocusedRowLazyMount.js\":\"ed604cb18f14b5cb\",\"/knowledge-medium/pr-preview/pr-1928/src/components/util/LazyViewportMount.js\":\"537fd9c92ea2dc08\",\"/knowledge-medium/pr-preview/pr-1928/src/components/util/LocalDbCorruptionFallback.js\":\"093842c4ba03e338\",\"/knowledge-medium/pr-preview/pr-1928/src/components/util/error.js\":\"8858db1679618084\",\"/knowledge-medium/pr-preview/pr-1928/src/components/util/lazyMountRegistry.js\":\"049fdb51dcf090a2\",\"/knowledge-medium/pr-preview/pr-1928/src/components/util/suspense.js\":\"517216c0ff40bbad\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/CreateWorkspaceDialog.js\":\"e2c03e69ab81b74a\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/PendingInvitations.js\":\"aab781a6dda3b39b\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/SyncProgress.js\":\"2dda328e2421d96d\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/UnlockProgress.js\":\"51df6da58c182763\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/WorkspaceKeyGate.js\":\"6ff78a486cc07b67\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/WorkspaceSettingsDialog.js\":\"7482d898f09b742a\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/WorkspaceSwitcher.js\":\"298dcb7d0e1295fd\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/WorkspaceSyncGate.js\":\"e47c74b793bd2c39\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/conversion/ConversionFlow.js\":\"f9a8d9e683727f20\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/conversion/ConversionFlowHost.js\":\"10103dd8d71cd8dc\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/conversion/EncryptionSection.js\":\"4d335c61e5f75966\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/conversion/attachmentPrompts.js\":\"e842cb8ddd229d4f\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/conversion/bundleFolderPrompts.js\":\"8830d8cf0fb5fc7c\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/conversion/conversionFlowDeps.js\":\"cf1bad7bd50ff481\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/conversion/conversionFlowStore.js\":\"ca087b06294abaa0\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/conversion/flowUi.js\":\"18f89fba820e1909\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/conversion/useConversionRun.js\":\"a1ff8fee9399537e\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/keyUi.js\":\"44732bd6e07d8d4c\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/useCloseOnKeyLoss.js\":\"e25ac618fd314dac\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/useCloseOnServerE2ee.js\":\"1fc71b7bdf631e0f\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/workspaceUnlocked.js\":\"7c8214e3cc1e3ddd\",\"/knowledge-medium/pr-preview/pr-1928/src/context/backgroundSubtree.js\":\"c1d775c3bdd41567\",\"/knowledge-medium/pr-preview/pr-1928/src/context/block.js\":\"6f5ef5ea2f4c07bd\",\"/knowledge-medium/pr-preview/pr-1928/src/context/layoutWsContext.js\":\"b4ca571301e54371\",\"/knowledge-medium/pr-preview/pr-1928/src/context/propertyDisplay.js\":\"76935fa7662e7e14\",\"/knowledge-medium/pr-preview/pr-1928/src/context/repo.js\":\"f1c397f9c0d45486\",\"/knowledge-medium/pr-preview/pr-1928/src/data/aliasClaim.js\":\"9f1b78334c9de171\",\"/knowledge-medium/pr-preview/pr-1928/src/data/aliasSeatNamespace.js\":\"c28df44dc007392f\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/blockData.js\":\"6c3b7e561363795b\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/blockType.js\":\"73e231e8b36d0643\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/changeScope.js\":\"766aacb486259464\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/codecs.js\":\"d1a23b9b4038a247\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/derivedData.js\":\"bf0786addab1aec7\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/errors.js\":\"976d9ce313ca2485\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/events.js\":\"c0d34385cb6b4df5\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/handle.js\":\"0edd47213bc831f1\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/index.js\":\"6f1fdd43cf0609f3\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/mutator.js\":\"b297d041b4415ed4\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/processor.js\":\"92a5e8f3bd50b7a6\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/propertySchema.js\":\"f25089632c12844d\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/query.js\":\"7fb700e8c0cd32df\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/sameTxProcessor.js\":\"974ac23a1842f36b\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/schema.js\":\"0edd47213bc831f1\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/tx.js\":\"0edd47213bc831f1\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/typedBlockQuery.js\":\"21bb304805417f57\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/user.js\":\"30e801da72d40984\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/valuePresetCore.js\":\"979a54e8ec9ac43a\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/valuePresets.js\":\"336501053800cc73\",\"/knowledge-medium/pr-preview/pr-1928/src/data/attachmentCleanerIOVerb.js\":\"57a2dae66d11c099\",\"/knowledge-medium/pr-preview/pr-1928/src/data/block.js\":\"2d2eeba6f859a87c\",\"/knowledge-medium/pr-preview/pr-1928/src/data/blockCache.js\":\"bbe2b605faffc94a\",\"/knowledge-medium/pr-preview/pr-1928/src/data/blockId.js\":\"08d0b4620e196775\",\"/knowledge-medium/pr-preview/pr-1928/src/data/blockLiveness.js\":\"5d21004a0faf786c\",\"/knowledge-medium/pr-preview/pr-1928/src/data/blockMerge.js\":\"cb7bcf3820b6e5cd\",\"/knowledge-medium/pr-preview/pr-1928/src/data/blockSchema.js\":\"3ba36d96591cf004\",\"/knowledge-medium/pr-preview/pr-1928/src/data/blockTypeLookup.js\":\"7136f669e661e79e\",\"/knowledge-medium/pr-preview/pr-1928/src/data/blockTypes.js\":\"a4ea7b3db768122e\",\"/knowledge-medium/pr-preview/pr-1928/src/data/childrenView.js\":\"7897de7337e1346c\",\"/knowledge-medium/pr-preview/pr-1928/src/data/clientContext.js\":\"5c7667faede053c6\",\"/knowledge-medium/pr-preview/pr-1928/src/data/dbFileSiblings.js\":\"4f143712463b08eb\",\"/knowledge-medium/pr-preview/pr-1928/src/data/definitionSeeds.js\":\"4dcb3e68eb64f1cc\",\"/knowledge-medium/pr-preview/pr-1928/src/data/derivedIds.js\":\"737d44788fb0cf8e\",\"/knowledge-medium/pr-preview/pr-1928/src/data/drawnSubtree.js\":\"c0aec59993e33636\",\"/knowledge-medium/pr-preview/pr-1928/src/data/facetBridge.js\":\"1ded1db458d1082e\",\"/knowledge-medium/pr-preview/pr-1928/src/data/facets.js\":\"bb901286a78ec3ef\",\"/knowledge-medium/pr-preview/pr-1928/src/data/globalState.js\":\"31be265de162c00f\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/aliasClaimRederiveProcessor.js\":\"307042f1048d56d9\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/ancestorBatch.js\":\"ae6eeb9649d53721\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/blockTypeTypeifyProcessor.js\":\"36fb4dcdf568c8c3\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/clientSchema.js\":\"e2ef243af258c827\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/commitPipeline.js\":\"ce80da5860d5c14e\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/devAssertions.js\":\"c7b37842883da6aa\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/firstSync.js\":\"4895f79d5fd4d2b4\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/freshInitialLoad.js\":\"9655be257fbddfae\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/graphBackfillClaim.js\":\"76be230fff425712\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/handleStore.js\":\"78cf0e0fc8b3dd35\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/idleMarkerJobs.js\":\"2631654bab5882d9\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/initialDownload.js\":\"1a1181adf483713d\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/initializeClientDatabase.js\":\"0784d16152800814\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/jsonCanonical.js\":\"7aadd26216aa4062\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/kernelInvalidation.js\":\"205aacc3b44e5695\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/kernelProcessors.js\":\"35c6713c5662c26f\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/kernelQueries.js\":\"91b4aa2ff2902770\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/mergeTypeMembershipProcessor.js\":\"7e8aa279dc0e938f\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/normalizeReferencesProcessor.js\":\"d4d6b716bb01ba46\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/poolInstrumentation.js\":\"49a70897cc64f788\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/processorRunner.js\":\"e99051890598ada7\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/propertyCellBackfill.js\":\"ffa355d878c0b5db\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/propertyChildMint.js\":\"8f75d17c2dca12c4\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/propertyChildrenProcessor.js\":\"cbe9f60809d0c914\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/propertyDefinitionChangeProcessor.js\":\"28f67b3013af0966\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/propertyDefinitionSynthesis.js\":\"a14ff4c22884875c\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/propertyKeyScan.js\":\"05052a13f036bc1b\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/propertySchemaResolution.js\":\"986bdb1a1293967e\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/propertyValueEdits.js\":\"516cc564b8020882\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/raiseProtocol.js\":\"4f29e8efdfd1799e\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/readBatch.js\":\"556d257e8462e8ae\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/refProjection.js\":\"3679dc54a6e5f3f4\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/referenceTargetLookups.js\":\"b917406b02f0ee42\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/referenceTargetProcessor.js\":\"bd6a2aee988d8492\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/replayMerge.js\":\"fe50f2d2bf832583\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/sqlBinds.js\":\"76cb9d705d5a2f74\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"00ca3214105fe6a6\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/syncObserver/arrivalProcessors.js\":\"c66a9c313f24230d\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/syncObserver/invalidate.js\":\"e12acc08c5b46763\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/syncObserver/materialize.js\":\"a3e4d85526478b4c\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/syncObserver/observer.js\":\"4eb0f8cf2c67f438\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/syncObserver/reconcile.js\":\"190f9c315610a2f9\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/timingMetrics.js\":\"2246dfb67cfa94a3\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/treeQueries.js\":\"0ba8f1e1796b8067\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/txEngine.js\":\"e148ebdbe98e3182\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/txSnapshots.js\":\"fcf3f31c66648f67\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/typedBlockQuery.js\":\"9533b43c14c75822\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/undoManager.js\":\"bf0942ae799df47b\",\"/knowledge-medium/pr-preview/pr-1928/src/data/invalidation.js\":\"787bf114887df237\",\"/knowledge-medium/pr-preview/pr-1928/src/data/kernelDataExtension.js\":\"ba72315981ad058b\",\"/knowledge-medium/pr-preview/pr-1928/src/data/kernelPage.js\":\"d2f63530a0a944c4\",\"/knowledge-medium/pr-preview/pr-1928/src/data/kernelValuePresetCores.js\":\"e9234d06b2b48311\",\"/knowledge-medium/pr-preview/pr-1928/src/data/localDbCorruptionSignal.js\":\"191a8bf8982c1af2\",\"/knowledge-medium/pr-preview/pr-1928/src/data/localDbStorage.js\":\"148900fd74207c23\",\"/knowledge-medium/pr-preview/pr-1928/src/data/localDbVfs.js\":\"ec3351b07d4120c3\",\"/knowledge-medium/pr-preview/pr-1928/src/data/localSchema.js\":\"e95a555585a9d20f\",\"/knowledge-medium/pr-preview/pr-1928/src/data/maintenance.js\":\"47aa96f29551ea48\",\"/knowledge-medium/pr-preview/pr-1928/src/data/mergeProperties.js\":\"9addf8ce7e5ededf\",\"/knowledge-medium/pr-preview/pr-1928/src/data/metricsConsoleHook.js\":\"181813bb0af15834\",\"/knowledge-medium/pr-preview/pr-1928/src/data/migrationsPage.js\":\"288797a08de2e907\",\"/knowledge-medium/pr-preview/pr-1928/src/data/mutators.js\":\"6442f8b37b82e340\",\"/knowledge-medium/pr-preview/pr-1928/src/data/orderKey.js\":\"06092667856ce5d4\",\"/knowledge-medium/pr-preview/pr-1928/src/data/orderKeyPlacement.js\":\"9ba5c48715af7038\",\"/knowledge-medium/pr-preview/pr-1928/src/data/outlineSurface.js\":\"d338dd52db7e486d\",\"/knowledge-medium/pr-preview/pr-1928/src/data/pendingEditorContent.js\":\"5fda7a79e92cfb31\",\"/knowledge-medium/pr-preview/pr-1928/src/data/pendingUploadsSql.js\":\"35663570ee7e0243\",\"/knowledge-medium/pr-preview/pr-1928/src/data/pluginStateExtensions.js\":\"a81652262f8984c3\",\"/knowledge-medium/pr-preview/pr-1928/src/data/powerSyncLogger.js\":\"0aa4f14de7d7972d\",\"/knowledge-medium/pr-preview/pr-1928/src/data/projectorRuntime.js\":\"b953bfb64d6b4e82\",\"/knowledge-medium/pr-preview/pr-1928/src/data/properties.js\":\"6f5ed151571f4310\",\"/knowledge-medium/pr-preview/pr-1928/src/data/propertiesPage.js\":\"7b7a422d589a575a\",\"/knowledge-medium/pr-preview/pr-1928/src/data/propertyChildren.js\":\"115a2e3f61c865d4\",\"/knowledge-medium/pr-preview/pr-1928/src/data/propertyDefinitionFanout.js\":\"78883e96a18abefc\",\"/knowledge-medium/pr-preview/pr-1928/src/data/propertyDefinitionMetadata.js\":\"7975f3626ee3a7c6\",\"/knowledge-medium/pr-preview/pr-1928/src/data/propertyDefinitionRegistry.js\":\"1f64cd85b32ccd70\",\"/knowledge-medium/pr-preview/pr-1928/src/data/propertyDisplayMode.js\":\"c377cf22277d26d1\",\"/knowledge-medium/pr-preview/pr-1928/src/data/propertyRowCreation.js\":\"560af67131470f67\",\"/knowledge-medium/pr-preview/pr-1928/src/data/propertySchemaCreation.js\":\"81761337004b49bb\",\"/knowledge-medium/pr-preview/pr-1928/src/data/propertySeeds.js\":\"472a66dbae90f65c\",\"/knowledge-medium/pr-preview/pr-1928/src/data/recentsPage.js\":\"d59c78a97c3a093c\",\"/knowledge-medium/pr-preview/pr-1928/src/data/refTargetComparableProperty.js\":\"c152b8c5a9f2ea23\",\"/knowledge-medium/pr-preview/pr-1928/src/data/referenceBlock.js\":\"07936b80f876fb2c\",\"/knowledge-medium/pr-preview/pr-1928/src/data/rejectedUploads.js\":\"5a54479e6b3f1a8b\",\"/knowledge-medium/pr-preview/pr-1928/src/data/releasePowerSyncConnection.js\":\"6c7d3a71d472f9e8\",\"/knowledge-medium/pr-preview/pr-1928/src/data/repo.js\":\"37481d5556eddc75\",\"/knowledge-medium/pr-preview/pr-1928/src/data/repoProvider.js\":\"c6cec0c0a6d27ede\",\"/knowledge-medium/pr-preview/pr-1928/src/data/rowProperty.js\":\"ff3760c8827129eb\",\"/knowledge-medium/pr-preview/pr-1928/src/data/searchFilter.js\":\"a10ad5a099c70815\",\"/knowledge-medium/pr-preview/pr-1928/src/data/seedIdentityLedger.js\":\"41381198e5996058\",\"/knowledge-medium/pr-preview/pr-1928/src/data/stateBlocks.js\":\"3f63ca1353dc0072\",\"/knowledge-medium/pr-preview/pr-1928/src/data/structuralEditPolicy.js\":\"cc2c66f3ca7bb659\",\"/knowledge-medium/pr-preview/pr-1928/src/data/structuralInsert.js\":\"1cbaf1b78eb57470\",\"/knowledge-medium/pr-preview/pr-1928/src/data/subtreeDelete.js\":\"a207225dfa27eb65\",\"/knowledge-medium/pr-preview/pr-1928/src/data/syncStreamLock.js\":\"7259d5ba2af44fcb\",\"/knowledge-medium/pr-preview/pr-1928/src/data/syncedTableSqlRecognizer.js\":\"c698aa3e7aec39dc\",\"/knowledge-medium/pr-preview/pr-1928/src/data/syncedTableWriteGuard.js\":\"3cddd51e1ad6f173\",\"/knowledge-medium/pr-preview/pr-1928/src/data/targets.js\":\"2b160837b04c093e\",\"/knowledge-medium/pr-preview/pr-1928/src/data/typeColors.js\":\"0fbf7e93196ff0c4\",\"/knowledge-medium/pr-preview/pr-1928/src/data/typeDefinitionMetadata.js\":\"6cf108af6f3d96ce\",\"/knowledge-medium/pr-preview/pr-1928/src/data/typeDefinitionRegistry.js\":\"54b273286dd52471\",\"/knowledge-medium/pr-preview/pr-1928/src/data/typeExtraction.js\":\"2ed1cd91b53693c5\",\"/knowledge-medium/pr-preview/pr-1928/src/data/typeInitialValues.js\":\"adce28c2f5fdcc03\",\"/knowledge-medium/pr-preview/pr-1928/src/data/typePropertyGroups.js\":\"ec44f9880f8aa6fa\",\"/knowledge-medium/pr-preview/pr-1928/src/data/typeSeeds.js\":\"5a6e16f534c0c838\",\"/knowledge-medium/pr-preview/pr-1928/src/data/typeTagger.js\":\"53aa43069623fb18\",\"/knowledge-medium/pr-preview/pr-1928/src/data/typedRecords.js\":\"2daa75727ba606bb\",\"/knowledge-medium/pr-preview/pr-1928/src/data/typesPage.js\":\"414f18dd8f279857\",\"/knowledge-medium/pr-preview/pr-1928/src/data/userPrefs.js\":\"57c4b6aabada1271\",\"/knowledge-medium/pr-preview/pr-1928/src/data/userSchemasService.js\":\"55cb23a892c45ffb\",\"/knowledge-medium/pr-preview/pr-1928/src/data/userTypesService.js\":\"3c38f617f6f4e7ff\",\"/knowledge-medium/pr-preview/pr-1928/src/data/valuePresetRegistry.js\":\"2eb212687d3dc519\",\"/knowledge-medium/pr-preview/pr-1928/src/data/visibleChildren.js\":\"cbda1eb7d97b7193\",\"/knowledge-medium/pr-preview/pr-1928/src/data/workspaceConversion.js\":\"175baed4a11a76c2\",\"/knowledge-medium/pr-preview/pr-1928/src/data/workspaceFirstSync.js\":\"5c1b60c06ee638ef\",\"/knowledge-medium/pr-preview/pr-1928/src/data/workspaceIdNamespace.js\":\"1cc032b6c5170b29\",\"/knowledge-medium/pr-preview/pr-1928/src/data/workspaceSchema.js\":\"e113a5e47b367352\",\"/knowledge-medium/pr-preview/pr-1928/src/data/workspaces.js\":\"d8d932c188a99859\",\"/knowledge-medium/pr-preview/pr-1928/src/data/writeAheadLog.js\":\"86ac071361bac3a6\",\"/knowledge-medium/pr-preview/pr-1928/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1928/src/editor/BlockPasteShellDecorator.js\":\"97e4463243c65caa\",\"/knowledge-medium/pr-preview/pr-1928/src/editor/atTrigger.js\":\"5026852febbdf201\",\"/knowledge-medium/pr-preview/pr-1928/src/editor/autocomplete.js\":\"948ed3d20ac5b697\",\"/knowledge-medium/pr-preview/pr-1928/src/editor/codeMirrorExtensions.js\":\"e282094410a7f92f\",\"/knowledge-medium/pr-preview/pr-1928/src/editor/contentFlush.js\":\"5e65ea10e8bcad34\",\"/knowledge-medium/pr-preview/pr-1928/src/editor/defaultInteractions.js\":\"f72bdd5c62f3f266\",\"/knowledge-medium/pr-preview/pr-1928/src/editor/editSettleSignal.js\":\"a2db2eecec114c02\",\"/knowledge-medium/pr-preview/pr-1928/src/editor/insertImage.js\":\"491ee2ebb6aedaa2\",\"/knowledge-medium/pr-preview/pr-1928/src/editor/referenceCompletionRange.js\":\"d94f6fbc3bddc726\",\"/knowledge-medium/pr-preview/pr-1928/src/editor/referenceTargetTypes.js\":\"6ef526a7ff257865\",\"/knowledge-medium/pr-preview/pr-1928/src/editor/syntaxContext.js\":\"0402e1be495a17cd\",\"/knowledge-medium/pr-preview/pr-1928/src/editor/triggerMatch.js\":\"bb601f30f17a7889\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/AppRuntimeProvider.js\":\"d1b3b66d73ac7f00\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/BlockFocusShellDecorator.js\":\"c328a620bb525c19\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/ExtensionRenderBoundary.js\":\"081167aaec70c373\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/PanelContentRecovery.js\":\"ed3f0935600b17f1\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/apiCatalog.js\":\"bb59f4d1b2b800d5\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/appRuntimeController.js\":\"ff92264c9e53660a\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/approveExtensionHere.js\":\"62a38405d19921c7\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/armedCutAppMount.js\":\"5d368772971de188\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/batchableKeyedStore.js\":\"0ab8a4f61d4439af\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/blockInteraction.js\":\"c4855e8b30256a71\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/blockSelectionAction.js\":\"e95f54ca3883119e\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/buildApprovalRecord.js\":\"be0246898ec677ce\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/compileExtensionModule.js\":\"8190ef6e2f5e07a4\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/compiledModuleCache.js\":\"d931542c29bbb0ea\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/continuousGestures.js\":\"f60462b6f88e6ef7\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/core.js\":\"a442f45ca062d272\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/defaultRenderers.js\":\"b92f52f514585f2e\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/definitionFanoutAppMount.js\":\"13885d2a72e4f0b7\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/dialogAppMount.js\":\"bde648603533be70\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/dynamicExtensionSeeds.js\":\"6986dbe9ed702c93\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/dynamicExtensions.js\":\"d90b9c7178b80f4d\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/exampleExtensions.js\":\"2ba4e7c876c53c34\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/extensionApprovalStatus.js\":\"ad8870db43b27839\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/extensionImportPolicy.js\":\"24a60c8cfa1e53ec\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/extensionLoadErrorToast.js\":\"d6e4d39c258ace10\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/extensionLoadErrors.js\":\"cff973715501c2e7\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/extensionLookup.js\":\"f65d3e6e36a72d86\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/extensionToggles.js\":\"654e30323e0b61af\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/extensionUtilitiesCss.js\":\"5e4ffd2cde1c2d22\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/kernelPageDeletionGuard.js\":\"f9fd61cd7a9c656b\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/liveRuntime.js\":\"9a3e0a42b5bcb1a4\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/normalizeExtensionSource.js\":\"f7553719eca4ef56\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/openExtensionsSettings.js\":\"e7b3e5579169538f\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/overridesCache.js\":\"4e5c8d491eb4ed51\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/pluginIds.js\":\"fd610905001924cb\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/processorRejectionToast.js\":\"565ccf41db086509\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/runtimeActions.js\":\"e04146d7a9c995c6\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/runtimeContext.js\":\"4eeefd68f4735652\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/staticAppExtensions.js\":\"f8fa5c6ac374cbf5\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/staticDataExtensions.js\":\"84ee9b82af7efc5c\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/toastAppMount.js\":\"5fecceb82149b51e\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/transpileExtension.js\":\"99021dbcf82eba4f\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/useOverrides.js\":\"cc414892e4536a20\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/useShortcutSurfaceActivations.js\":\"b3087326ef415604\",\"/knowledge-medium/pr-preview/pr-1928/src/facets/discoverToggleTree.js\":\"573ad5cacffe02fb\",\"/knowledge-medium/pr-preview/pr-1928/src/facets/facet.js\":\"0cdc2c6aa07542d9\",\"/knowledge-medium/pr-preview/pr-1928/src/facets/resolveAppRuntime.js\":\"035c9bfd0eb93f1a\",\"/knowledge-medium/pr-preview/pr-1928/src/facets/runtimeEvents.js\":\"34b15c733871a744\",\"/knowledge-medium/pr-preview/pr-1928/src/facets/togglable.js\":\"726fb476024cf560\",\"/knowledge-medium/pr-preview/pr-1928/src/facets/variantFacet.js\":\"5055f5a0a1d9e8a4\",\"/knowledge-medium/pr-preview/pr-1928/src/facets/verbFacet.js\":\"ef189a05e194518a\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/block.js\":\"33107cb6a5c5fdc6\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/focusedChild.js\":\"4466328588af476e\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/propertySchemas.js\":\"02bea21549fc058c\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/typeRegistry.js\":\"18758688b1fd3330\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/useAncestorCrumbs.js\":\"568ef7bad8d5b1e7\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/useAutocompleteListbox.js\":\"febde49d129dd15b\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/useDebouncedSearch.js\":\"b8fdae09bb40860c\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/useDebouncedValue.js\":\"083a8b0f7e46f04e\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/useFacetValue.js\":\"8a806a615b239856\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/useIsFocalRender.js\":\"21e45fbd6b9b425b\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/useIsReadOnly.js\":\"571ebe11bbe3e116\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/useMaterializeBacklog.js\":\"c59d029550de3c61\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/useMinuteClock.js\":\"5992eeffe11e6de6\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/usePanelLayoutProjection.js\":\"d4f307a91a852a63\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/usePendingInvitations.js\":\"b99ccbd29e1bbb28\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/useRendererRegistry.js\":\"9c2b97df7646f932\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/useRetainedFieldRows.js\":\"fa1ff8252b58c5f5\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/useWorkspaces.js\":\"4d625875b3f5bc39\",\"/knowledge-medium/pr-preview/pr-1928/src/lib/utils.js\":\"242f67864c7bb90d\",\"/knowledge-medium/pr-preview/pr-1928/src/main.js\":\"744900f302c25a74\",\"/knowledge-medium/pr-preview/pr-1928/src/markdown/MarkdownImage.js\":\"0f8dc553d31c7195\",\"/knowledge-medium/pr-preview/pr-1928/src/markdown/blockSeparators.js\":\"2b2e0ad854e2eabf\",\"/knowledge-medium/pr-preview/pr-1928/src/markdown/context.js\":\"bc850fbc36f91743\",\"/knowledge-medium/pr-preview/pr-1928/src/markdown/defaultMarkdownExtension.js\":\"ae6d316cd9618556\",\"/knowledge-medium/pr-preview/pr-1928/src/markdown/extensions.js\":\"f57ad0b2d407ff09\",\"/knowledge-medium/pr-preview/pr-1928/src/markdown/renderMarkdownHtml.js\":\"faedf15d54a0d3b4\",\"/knowledge-medium/pr-preview/pr-1928/src/minimal-editor.js\":\"03ab6028b964967a\",\"/knowledge-medium/pr-preview/pr-1928/src/paste/armedCut.js\":\"7943b8b1b6f26a8a\",\"/knowledge-medium/pr-preview/pr-1928/src/paste/captureMediaVerb.js\":\"e659363dc08fbd84\",\"/knowledge-medium/pr-preview/pr-1928/src/paste/clipboard.js\":\"e8465c5e338ea41f\",\"/knowledge-medium/pr-preview/pr-1928/src/paste/decision.js\":\"a3b8138cb16e3be4\",\"/knowledge-medium/pr-preview/pr-1928/src/paste/operations.js\":\"f87a027e12bf40a4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/account-header/AccountHeaderItem.js\":\"a23ba1c48e3d4ed1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/account-header/index.js\":\"3c01bca909c90bcd\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"c4af7aff6daa809d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-dispatch-companion/askAgent.js\":\"5133abdfb41342b9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-dispatch-companion/askedStore.js\":\"bb4cdedb3f08827f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"96695dcb13df5c12\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-dispatch-companion/chipState.js\":\"fef19cbc4a855bc5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-dispatch-companion/dataExtension.js\":\"67f4a52f1b320472\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-dispatch-companion/index.js\":\"3a69e849a694ebee\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"4e27294b9b510406\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-dispatch-companion/retryAgent.js\":\"b3c4a954a35db5f1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-dispatch-companion/schema.js\":\"83b0e65ae71dc598\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/AgentTokensDialog.js\":\"f8a30166022c94f2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/BridgePairingDialog.js\":\"604fdd5028574309\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/addMedia.js\":\"28f3a39b9227b189\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/backlinks.js\":\"ae6486b23ae931b0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/block.js\":\"0553c135e64a5b4e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/context.js\":\"2e21c158d0c6e644\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/displayIds.js\":\"aa089106a393123c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/index.js\":\"c7f865f091d418b9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/outline.js\":\"0872c27deff285c2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/properties.js\":\"807f968cadba44bd\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/refs.js\":\"c6c014fa79471150\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"bd9c483a52e2bb5a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/search.js\":\"498ef176da0331ec\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/shared.js\":\"e02e40fd53095363\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"425bcf32fcf5b8df\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/text.js\":\"9f2f6283e5b3323b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentWrites.js\":\"2e34d6719f39bdbb\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/authoringCatalog.js\":\"a11dbbb8b7bca309\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/blockRefTargets.js\":\"77dc4eeb0005da84\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/bridge.js\":\"cc07346939112e2f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/bridgeLoop.js\":\"7181f26de07fcb01\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/changeHistory.js\":\"91e1201af0655bec\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/commands.js\":\"10a5e4e4baacdb75\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/commentsCommands.js\":\"e804db7a32457928\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/dataExtension.js\":\"f416d7dc1493ace0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/dataModelGuide.js\":\"938feddc7ac8b8e0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/dayPropertyInputs.js\":\"3a0b38dc2c947ae6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/describeRuntime.js\":\"c1045bdb97edb365\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/extensionLint.js\":\"4cf5d0206f2ce817\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/grainAudit.js\":\"20a9e20bdc6d3bb0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/healthCommand.js\":\"42c9943b8857029a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/index.js\":\"6f9a72a4479d9faf\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/presetIdentity.js\":\"e28c0b323ed75e54\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"f4e0140efb069586\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/readMedia.js\":\"9bc03f8e3c43601a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/schema.js\":\"500ce09055994f59\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/serialization.js\":\"08b7b60f077b9de1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/targets.js\":\"5a6c9214d294587e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/tokens.js\":\"c8870ef61f826684\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/watchEvents.js\":\"f64b73f243a8130f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/workspaceGuard.js\":\"f5eae741fc7bc162\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/writeCommands.js\":\"e165cc4717194906\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/alias/AliasCollisionToast.js\":\"d3bb00306cefa5a7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/alias/DuplicateNameBanner.js\":\"ac111bbd86611c89\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/alias/collisionMerge.js\":\"2c12fbee0bf634b3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/alias/dataExtension.js\":\"67d51263efcefaa5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/alias/index.js\":\"e2446a78cf2f070c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/alias/mergeCollisionAction.js\":\"d66315512dd8f298\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/alias/pageStyling.js\":\"cb1b6395522d0888\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/alias/rejectionToast.js\":\"0076a076fc968bb8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/alias/syncProcessor.js\":\"2039ae33e2fe712e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/actions.js\":\"69e4ca064ddbcff9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/addComment.js\":\"71bf65af3785ec4d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/anchor.js\":\"9b453dff10e8a716\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/anchorState.js\":\"425a935d42951937\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/commentLinks.js\":\"e9a59f1a3ce5e67e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/confirmThreadDeletion.js\":\"f0d248f6d6c4a335\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/container.js\":\"3ebe8d95cf9b4653\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/dataExtension.js\":\"6473ea22be2d5cb3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/deleteComment.js\":\"545fd1324ef92cb6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/highlights.js\":\"32c0e7ac7370b847\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/index.js\":\"626978adc7330195\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/linkedCommentsPill.js\":\"0b6b58db36fa4d12\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/margin.js\":\"8b5794f93b10606a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/marginAnchorLinks.js\":\"4e1abd14eb707eb6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/marginSchema.js\":\"3c0795bc96a10f42\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/newComment.js\":\"d47c23a8f6995d51\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/ownThreadPicker.js\":\"6160ea0e229e8e2b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/placement.js\":\"ea21387242afff58\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/queries.js\":\"7edf73eb82f0529f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/quotePosition.js\":\"b5c9d07988397ded\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/quotedIn.js\":\"62dc8f8dc961e5eb\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/quotedRange.js\":\"83f4915774aea938\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/rangeRefs.js\":\"5c357b51c9ea238a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/readHighlights.js\":\"7dbc378fe6616637\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/readSelection.js\":\"c4bc363e90fec5f1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/readSelectionUi.js\":\"bd3e14a6c99afa5a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/reanchor.js\":\"46d50fe5a34d4ed6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/schema.js\":\"bc58bb08b236e5da\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/scope.js\":\"1adc0601dab43b1d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/scopeThreads.js\":\"9e84ed19b521560c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/splitRetarget.js\":\"d9524185ec8492c5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/suggestionCard.js\":\"15f11dc5adeccdef\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/suggestions.js\":\"83b8794ff426148d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/summaries.js\":\"f06a9d827f966c20\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/summaryBatch.js\":\"cf29548e54064259\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/surface.js\":\"409d97a9b515e571\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/threadNavigation.js\":\"6ccd8eaa36259388\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/threads.js\":\"fbaf987d636286a0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/ui.js\":\"20a7f146c93e8173\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/uiStore.js\":\"bb4177d4ec8d73ea\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/app-intents/appIntents.js\":\"fe34d57154b1fa8e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/app-intents/index.js\":\"aeb644427b444e7a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/app-update-prompt/index.js\":\"27247f67d93033b4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/app-update-prompt/status.js\":\"d997b2d2deb1eb39\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"2b313edab1f6b760\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/MediaBlockRenderer.js\":\"094a7b02b29ffc0d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/MediaDownLaneReplicator.js\":\"9be8a983f57294d8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/MediaUploadReconciler.js\":\"7cfee1d467cc67ca\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/assetDownLane.js\":\"4b5792da99c4ada9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/assetResolver.js\":\"f75fce0094025789\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/assetUpload.js\":\"ea0a64be32ce45ec\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/attachmentCleanerIO.js\":\"dead15fa1da17c2d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/audit/supabaseAuditIO.js\":\"a2745eb13564bddc\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/blobStore.js\":\"2428e97d554d3313\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/browserMedia.js\":\"e1b4e56ef0ead791\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/byteStore.js\":\"0223c5dd44596779\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/cleanerIO.js\":\"164a115de61a2855\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/cleanupAttachments.js\":\"10f16d6cceb5676a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/dataExtension.js\":\"ba3c433aae63fc42\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/downLane.js\":\"65239de0008a580d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/index.js\":\"d767d40c9fd794b8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/insertImageContribution.js\":\"24ae798bd5f4a91c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/laneArming.js\":\"b559afed079c9028\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/laneLock.js\":\"ca5dc179b7bbf129\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/mediaBlock.js\":\"22db540cf65d22e0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/mediaCapture.js\":\"b70251e34bc0b996\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/mediaLanes.js\":\"45dc71cb49caa375\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/mediaViewers.js\":\"46150ba3b23f45ac\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/mediaViewersFacet.js\":\"17ab4ca970b08733\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/pasteCapture.js\":\"d8136ae0f26c70c6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/resolver.js\":\"3606127f5c53f929\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/retryUploadsAction.js\":\"8611580996b14d2e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/storagePaths.js\":\"7b69ca9440230af3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/uploadDrain.js\":\"5f8b6a0214e6afb0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/uploadLaneStatus.js\":\"4a5828d6a4731dd7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/uploadReconcile.js\":\"93f074598612929f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/uploadRecovery.js\":\"48fb581ecd49dbc2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/uploadStore.js\":\"9c6ffaba553f2910\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/useAssetObjectUrl.js\":\"f3a36f1ab90ec892\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"fe4fd7887e7552e6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks-view/BacklinksViewSection.js\":\"df147df455b12512\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks-view/facet.js\":\"fa6a3ecf0e620057\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks-view/index.js\":\"674705f02055f7d7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks-view/prop.js\":\"bd4dae9cc775461d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/BacklinkFilters.js\":\"9ab0af9f6d39a7e6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"09319d625f608ce3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/BlockEntry.js\":\"02394a3f6bd002ad\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/LinkedReferences.js\":\"3d56442c6abb6d2d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"b8f585034f3ca31e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/dailyNoteDefaults.js\":\"098c7763df64b8e7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/dataExtension.js\":\"7e0dff8aa80a1a5b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/edgeExclusions.js\":\"16a96a3eee9684b3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/filterProperty.js\":\"4517628e8d180352\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/index.js\":\"65abef5d8e758844\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"0055a0cc1c5a3bbc\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/inline-counts/applies.js\":\"b68e7120f726570e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/inline-counts/countQuery.js\":\"daed5680cd046d53\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/inline-counts/expansionStore.js\":\"941ed85ddad0e7cd\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/inline-counts/index.js\":\"b1fc8425edac0279\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"a7dead6eb9430cba\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/presentationInvalidation.js\":\"7d806216962ec2af\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/propertyEditorOverride.js\":\"9802cb86490914b3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/propertyFilter.js\":\"767294a37465a026\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/query.js\":\"b6df8376323ca28b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/resolveFilter.js\":\"880cbb4e8c9dcc69\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/sourceBatch.js\":\"7c53742252694068\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/sources.js\":\"21abe6ee38db6495\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/useBacklinks.js\":\"67a9797e4fe43ac0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"f492d17fbdad15e7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/birthday/BirthdayCelebration.js\":\"ddda7630cd800ccd\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/birthday/BirthdayOverlay.js\":\"c1b64ffab410c6a4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/birthday/gate.js\":\"4893107cb9cf52a2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/birthday/index.js\":\"255be428685f1ce1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/birthday/wolfTheme.js\":\"9a6bea28deb88469\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-drag/BlockDragLayer.js\":\"290fdc609c641a8e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-drag/dragController.js\":\"8f07e254b67f70b8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-drag/dropTarget.js\":\"f33f44995788bc2a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-drag/index.js\":\"738d0d1678e183ac\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-drag/projection.js\":\"cbc340a418c47fbe\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-info/BlockMetaCard.js\":\"f410aab056877ff2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-info/index.js\":\"40144db8420623c2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-tagging/AddTagDialog.js\":\"929bd1ea284a539a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"64c85bcbaf2b3e61\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-tagging/TagNameIssueHint.js\":\"51c42440554e311b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-tagging/addTagAction.js\":\"9f0064da63a74e5e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-tagging/appendTag.js\":\"748c8d0f27f7a659\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-tagging/config.js\":\"c4978c992aa3894c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-tagging/dataExtension.js\":\"f068cfea8c52e16a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-tagging/index.js\":\"66ab50362e627ab0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-tagging/propertyEditorOverride.js\":\"33069995d859bef2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/breadcrumbs/BreadcrumbList.js\":\"cc9e50b30039dacc\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"c74df6877d5b91bb\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/breadcrumbs/Breadcrumbs.js\":\"72190c16d084dafd\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"1db0a2e562dc64eb\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"5dcf948574d8ffb3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/breadcrumbs/index.js\":\"75359c2682af495f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"e86e55a6d504424c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/character-counter/CharacterCountItem.js\":\"27ef44b0c2d3e1f4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/character-counter/ProfilePropertyEditor.js\":\"e5347a5c0da4fe9a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/character-counter/actions.js\":\"d19f90e9817e5b4b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/character-counter/blockType.js\":\"0b18ddb70089bba5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/character-counter/charCount.js\":\"1c66453966bc368c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/character-counter/dataExtension.js\":\"4808d878756691a6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/character-counter/index.js\":\"4fe9701fc7ad6245\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/character-counter/profiles.js\":\"7fd15a38f1e3b8c3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/character-counter/properties.js\":\"4886bd9602a1912b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/character-counter/subtree.js\":\"3cb1f7a47a28551e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/character-counter/textCounts.js\":\"54a49dae6da9644e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/colemak-keybindings/index.js\":\"a38951e4a34df540\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/command-palette/CommandPalette.js\":\"f666ab1829033069\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/command-palette/HeaderItem.js\":\"c97a4d1b6bae01cf\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/command-palette/context.js\":\"86efe0549a6752e9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/command-palette/index.js\":\"fb2fb4fc7d7c9f27\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/command-palette/selection.js\":\"162596610ef2dae3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/command-palette/toggleStore.js\":\"36648fb301d7d1c1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/command-palette/useCommandPaletteActions.js\":\"33ae3cfa3a2efaaf\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/contributors/ContributorBadges.js\":\"c30f4ddea0c338ee\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/contributors/ProfilePicture.js\":\"cdd912a434e0c228\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/contributors/author.js\":\"0d9b8d0d49407c65\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/contributors/codeMirrorExtensions.js\":\"a3dedb57c0da59e0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/contributors/dataExtension.js\":\"2ff99949a12ea965\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/contributors/index.js\":\"c43c145c0476fd8a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/contributors/mentionAutocomplete.js\":\"a670028a94a96e99\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/contributors/processor.js\":\"c8072d1148463cc8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/contributors/profiles.js\":\"2cb32891a6aa00a9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/contributors/queries.js\":\"602817dae785d290\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/contributors/schema.js\":\"928e2735ad5abce1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/contributors/useCommentAuthor.js\":\"0f9a0afb5d8c591c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"4837092467819d0a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/cursor-follows-scroll/followOrigin.js\":\"7d0c53b61ec93d85\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/cursor-follows-scroll/index.js\":\"ff9eb0e16e4d30ea\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"5b861225202f1780\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"9474c16475e44869\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/CalendarGrid.js\":\"9682cf3932f6144e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/DailyNotePicker.js\":\"28f99045e2e41508\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"04cec811ca986045\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/DateNavDecorator.js\":\"7976b35911daac66\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/DateScrubOverlay.js\":\"3ddd62ff9fd45cf0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/DayPropertyControl.js\":\"919cd6f83be50bf3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/DayValueReferenceControl.js\":\"f15d73189ab3dbbe\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/HeaderItem.js\":\"25114ac611ed39b7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/ReschedulePicker.js\":\"dc6e9fc1ba3926e5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/SpreadDatesDialog.js\":\"60c8357562dbdd52\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/actions.js\":\"cbc215501f66bf8d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/blockDateAdapter.js\":\"69cc20bdbd0fa088\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/calendar.js\":\"171aa256caa8788f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/dailyNotes.js\":\"4db04610aa5c4ef0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/dataExtension.js\":\"d609bae3015572a3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/dateScrubActions.js\":\"d244a0150c0b8c3a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/dateScrubGesture.js\":\"f333ecdfc37b21f7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/dateScrubGestureActions.js\":\"af149fd39ce16933\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/dateScrubRecognizer.js\":\"23cbb8ec4a5a33d6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/dayProperty.js\":\"6094dd6bb6b0fb89\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"39e313d272e04566\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/deletionGuard.js\":\"52ceac7c93517cd4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/dueQuery.js\":\"990491bb01700787\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/index.js\":\"44d878c564bdcece\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/landing.js\":\"f02b3349c6e1f782\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/localSchema.js\":\"723a1efe18d953e4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/referenceDateAdapter.js\":\"17f13ee9db64a9ea\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/rescheduleAction.js\":\"8a0543eb4248680b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/schema.js\":\"7e8b4850e0225bc4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/spreadBlockDates.js\":\"ea81cc1122754951\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/spreadDatesAction.js\":\"cbbe4f3d3fc37b41\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/today.js\":\"cdfe9f7974e9ae7b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"dac71be6642efb9a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"30ac8e1d9dc031d9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/data-integrity/audit.js\":\"acb97b74a59430fe\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/data-integrity/auditAction.js\":\"fbdeb9d9e07d7aba\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/data-integrity/auditRanges.js\":\"8912239dd06d5cdd\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/data-integrity/diagnosticsSource.js\":\"63a681c2ff52cc4b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/data-integrity/divergenceScan.js\":\"80b1b0bff58fa37d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/data-integrity/index.js\":\"cf5fe7e801ed3fbf\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/data-integrity/propertyChildrenChecks.js\":\"da2a78f0b778c388\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/data-integrity/referencesMirror.js\":\"bd3a8ba4dc05e0c4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/data-integrity/rowJson.js\":\"4c53b1776f1e4c16\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/data-integrity/schedule.js\":\"e01f2a66528bcb85\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/data-integrity/store.js\":\"db055087ea74fc91\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-maintenance/action.js\":\"93ccf0f42dc594ac\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-maintenance/index.js\":\"bf193a68d0754b37\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-maintenance/plugin.js\":\"8e31129aea830818\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"18efe15c282f39a4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-mirror/actions.js\":\"0824ace5d9319699\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-mirror/changeMarker.js\":\"8a41c091277aa5e1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-mirror/diagnostics.js\":\"a71915a8f6d9d88a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-mirror/fileSystemAccess.js\":\"ed4de182acae3b24\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-mirror/filenames.js\":\"be6b6a51d5a2e038\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-mirror/index.js\":\"4e33888b975f28a2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-mirror/mirror.js\":\"8eb5cba7691f30d1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-mirror/runLock.js\":\"764a18a22f19f705\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-mirror/runtimeHealth.js\":\"5e5e5c62fe866f59\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-mirror/schedule.js\":\"f2a2c1111a49042f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-mirror/store.js\":\"25c5d695368b87b4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/default-themes/index.js\":\"fd155cbc03529f44\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/default-themes/themes.js\":\"9272fd4357685716\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/diagnostics/facet.js\":\"01bb184bcf383f01\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/diagnostics/useDiagnostics.js\":\"b8d95a65546d69a6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extension-prompts/dismissals.js\":\"1a77d855071f347c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extension-prompts/index.js\":\"9b51ef49f45dae16\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extension-prompts/status.js\":\"3d64ae4fb6ad3cb1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extension-prompts/store.js\":\"663d778edaffb43d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"6e46889bf5f17933\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extensions-settings/ExtensionsSettings.js\":\"a1712a0ce013b4ac\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extensions-settings/actions.js\":\"52a48120337e1529\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extensions-settings/config.js\":\"9a4f8191d9b2a43d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extensions-settings/dataExtension.js\":\"a090215708b117f7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extensions-settings/effect.js\":\"7ae8fb16f566fe80\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extensions-settings/index.js\":\"6e8ad8c3015cb396\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extensions-settings/propertyEditorOverride.js\":\"784da67b6cbd4e56\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extensions-settings/useToggleTree.js\":\"d595eac50ceb6e34\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extract-type/ExtractTypeDialog.js\":\"e2eed666e8f92a39\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"2c03de2081f920ca\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extract-type/PropertyShapePicker.js\":\"eed2ab3ee6ec8a5a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extract-type/action.js\":\"08d24122a9c82079\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extract-type/index.js\":\"63c37f9b611ebb73\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/find-replace/FindReplaceDialog.js\":\"de872719ffa355a7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/find-replace/HeaderItem.js\":\"12b53796e6f88c33\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/find-replace/dataExtension.js\":\"219d0eade7d6bfde\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/find-replace/index.js\":\"93fde3053e4880e6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/find-replace/search.js\":\"d6148c696e28dff6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/find-replace/toggleStore.js\":\"a88db55835a5a476\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/LocationPropertyEditor.js\":\"8e0e4b6563488396\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/MapView.js\":\"e504776e70dd2d60\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/blockTypes.js\":\"71c686119767d206\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/codeMirrorExtensions.js\":\"4e12811105b9d451\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/createOrFindPlace.js\":\"ea8e64bfbf624f74\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/currentLocation.js\":\"7de3fc175d70a576\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/dataExtension.js\":\"428808e60ff6b823\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/geoContentDecorator.js\":\"8c4d5689a43b23f6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/googlePlacesClient.js\":\"1fc64fc79007b41a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/index.js\":\"4993e362be41d019\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/locationsPage.js\":\"c5f28a34d4495a29\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/mapViewport.js\":\"39b0b85415bb742f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/pickCurrentLocation.js\":\"635cd3f5dc35eaa8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/placeAutocomplete.js\":\"44ec50bebec9de7d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/placeNameCollision.js\":\"7ef5488a3c77eb4b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/properties.js\":\"c8576116ed969a80\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/propertyEditorOverrides.js\":\"40c51e18727d31ff\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/query.js\":\"d519e11cb5fdaf5c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/usePlaceSearch.js\":\"19a1f528fc3f86c6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"48dd70b682d55dd8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"498ff4f4e83fd200\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"4c5fedcf4aa42bab\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/config.js\":\"d83b4cfb4b20e469\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/dataExtension.js\":\"d5cd3cbb8f311023\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/facet.js\":\"1d6dba037e559815\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/grouping.js\":\"6a7f139d65cbfe19\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/index.js\":\"4789b855114a78a0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"24e39c0f1a5b11f6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/query.js\":\"829ba2cf937a244a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/resolveConfig.js\":\"d86babda3f326061\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"896b48276fe775a8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"5a1281c92cadf35f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/HtmlDocumentContent.js\":\"e0efcb49debab1d5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/HtmlFrame.js\":\"c3866782e3a4ac4c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/actions.js\":\"570b8208f07a788e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/blockType.js\":\"8a758d6c1b5b6f36\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/confirmRunScripts.js\":\"1e0bf8c7caf0e31f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/dataExtension.js\":\"8b475ed7db628d5b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/frameAnnotations.js\":\"8d64fba327654b98\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/frameDocument.js\":\"fe8c4c0d1f3fdca8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/frameTheme.js\":\"fc1acd47d48d4f48\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/index.js\":\"15d4ab79a3794fb8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/scriptConsent.js\":\"19e95ccd5ce4f3a3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/sourceMap.js\":\"61aa44ff6a84eb53\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/useDocumentScripts.js\":\"208d92ba5531daf8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/interaction-metrics/index.js\":\"633cac9a582a6914\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/interaction-metrics/record.js\":\"3668675bfb654c18\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/interaction-metrics/recordStore.js\":\"1e3f91688aca685d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/interaction-metrics/responsiveness.js\":\"8894b627b4c893f1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/interaction-metrics/schedule.js\":\"670b4f1d97a23d1c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/interaction-metrics/sessionContext.js\":\"44d7fe496cff40a2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"a99a129e6d898e9e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"246b0c6704d7382b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/keybindings-settings/actions.js\":\"1869be145ea37f0b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/keybindings-settings/config.js\":\"8917c719c86496a5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/keybindings-settings/dataExtension.js\":\"59bafaffb847a20f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/keybindings-settings/effect.js\":\"bf334fbf4680f635\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/keybindings-settings/index.js\":\"a506cd7d1a5c50f2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/keybindings-settings/keyCapture.js\":\"07ad09daae64e203\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/keybindings-settings/overrideStore.js\":\"f1ac7e8390c3f6f3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"47c29444655151af\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/left-sidebar/HeaderItem.js\":\"e6c523f0db5df337\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/left-sidebar/LeftSidebar.js\":\"3341e09cf060fda9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/left-sidebar/actions.js\":\"e327ac1b89dbe463\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/left-sidebar/facet.js\":\"eb4c427386855e5f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/left-sidebar/index.js\":\"878a3dee82e3582a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/left-sidebar/shortcuts.js\":\"84d96bacc5c240f6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/left-sidebar/toggleStore.js\":\"a4e6845b1714b170\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/merge-blocks/MergePicker.js\":\"3cdecd8ef8d63194\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/merge-blocks/index.js\":\"5387827b98dd499c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/merge-blocks/mergeAction.js\":\"321a217516820c9f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/merge-blocks/strategy.js\":\"ce55937f994f0844\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/mobile-bottom-nav/Button.js\":\"b811f2ee67d7a7e6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"424d7ba8ba0cbd1b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/mobile-bottom-nav/defaultItems.js\":\"d2e00973b6ad40ac\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/mobile-bottom-nav/facet.js\":\"3f8c8107ebccf35f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/mobile-bottom-nav/index.js\":\"f20b9d7722a0a79d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"847772b0952ed939\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/mobile-keyboard-toolbar/actions.js\":\"ff7ba89a5f0499ff\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"c38cb273dc269f2e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/mobile-keyboard-toolbar/facet.js\":\"2fe3bb1653859e9b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/mobile-keyboard-toolbar/index.js\":\"f87f83fb40693b35\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/move-blocks/MoveDestinationPicker.js\":\"ac0928dda1b49594\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/move-blocks/blockSubtreeMembership.js\":\"509a761e591731d2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/move-blocks/contextMenuItem.js\":\"732e98ebd0174482\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/move-blocks/index.js\":\"5673ee7b3b0d59c7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/move-blocks/moveAction.js\":\"2f14e9eda045dab8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/move-blocks/moveBlocks.js\":\"70058d4fc8844c5a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/move-blocks/selectionAfterMove.js\":\"c7df9550ff6349c8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/onboarding/TutorialBanner.js\":\"3c38e06c50a34a47\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/onboarding/action.js\":\"5a8c0e200d7a726f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/onboarding/bannerDismissal.js\":\"c8958bc0f47a5507\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/onboarding/documents/cheatSheet.js\":\"6be499fd20107180\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/onboarding/index.js\":\"8d006ed8b04ca31a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/onboarding/keys.js\":\"9590ebec8e3fa786\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/onboarding/landing.js\":\"996cbc2b98a3c96d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/onboarding/outline.js\":\"e25656a78e057980\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/onboarding/seed.js\":\"dd6944e76e711666\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/perf-monitor/PerfTrendDialog.js\":\"91f76f0a55778da7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/perf-monitor/analyze.js\":\"a511717025a2757f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/perf-monitor/diagnosticsSource.js\":\"d1d052ad823a55fd\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/perf-monitor/index.js\":\"43a00a53fb6ccfaf\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/perf-monitor/load.js\":\"f59e14713cc7b5f1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/perf-monitor/monitorRun.js\":\"27ac6f3667a5a8f9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/perf-monitor/schedule.js\":\"40c7bd91267a8514\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/perf-monitor/series.js\":\"d95ed1c9fe51ce11\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/perf-monitor/store.js\":\"24815a9a0f6c017c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/perf-monitor/trendAction.js\":\"173ca3c2ad9099c9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/perf-monitor/verdict.js\":\"59ec86d074d97e9d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/plain-outliner/clickToEditAction.js\":\"21a18f4fcb29c5d6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/plain-outliner/index.js\":\"818ed7e3dbd0b74c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/plain-outliner/interactions.js\":\"1db8fbc18333f377\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"2a481fd451d5c50c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/properties-migration/MigrationGate.js\":\"71584c0a6ba59280\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/properties-migration/MigrationGateDialog.js\":\"019d8f8b0610322a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/properties-migration/action.js\":\"c75956740d999341\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/properties-migration/index.js\":\"99f38432b1a82170\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/properties-migration/localRunMessage.js\":\"3e2466ac576ec090\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/properties-migration/plugin.js\":\"e7ca991dc8036b3c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/properties-migration/progressReport.js\":\"8e7c7dd2eefe15f3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/properties-migration/sweepProgress.js\":\"43315c0761a9b881\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/property-rows/FieldRowRenderer.js\":\"f78f178c7b3c9e6a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/property-rows/ValueRowRenderer.js\":\"edcf601b8b4e747b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/property-rows/actions.js\":\"e39ca9caaea57293\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/property-rows/autocomplete.js\":\"2623e637d058a48e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/property-rows/fieldRow.js\":\"57f9e7b935663548\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/property-rows/index.js\":\"e3d963f50781d4d2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/property-rows/referenceWarning.js\":\"b15deba88063cc37\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/property-rows/valueAutocomplete.js\":\"98a36fb518b3fdc4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/property-rows/valueSchema.js\":\"7a7289d55ce37f5e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/quick-find/HeaderItem.js\":\"c5c4077ef80d0fd9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/quick-find/QuickFind.js\":\"f231824e8238bfaf\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/quick-find/index.js\":\"0706db428110ad3a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/quick-find/recents.js\":\"5af2b495b01e157f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/quick-find/resultItems.js\":\"76f7f2ddd55c81c6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/quick-find/selection.js\":\"cc3bb77b1778988e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/quick-find/toggleStore.js\":\"2ed44d2dc1cdca66\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/recents/HeaderItem.js\":\"7369f92a5b204713\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/recents/RecentsPageBlockRenderer.js\":\"89b5a6ab26e7d334\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/recents/grouping.js\":\"2446c4a3c089ab86\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/recents/index.js\":\"5aecdfb4f05f7283\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/recents/target.js\":\"824b7d2289c26cc3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/codeMirrorExtensions.js\":\"0002c32215386ed0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/contentPrefill.js\":\"d30e1f1397ae86a5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/dataExtension.js\":\"7b0b4f2904987aeb\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/index.js\":\"a9cffb01eb44b5bd\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"12b0968dfaa9cfa5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/invalidation.js\":\"8da522212af84b60\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/localSchema.js\":\"4780b775f1ba8d11\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/markdown/blockrefs/index.js\":\"cad9846767583aa3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"c9445f79b200e729\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/markdown/index.js\":\"8b5742bfc8d7f226\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/markdown/referenceNode.js\":\"3f0268625ed94f67\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/markdown/remark-reference-occurrences.js\":\"d268af7428a8388f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"510d43b275ed7eab\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/markdown/wikilinks/index.js\":\"62d5f7523cd7bc5b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"6f2bf4081386ec78\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"0edabcc700d64971\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/mergeRetargetProcessor.js\":\"01cd34a974041f3b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/parseFence.js\":\"fa0caff12f21a2a8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/referenceParser.js\":\"9ddb64a508c69f1a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/referenceProjection.js\":\"1ffd09e4136efac7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/referencesProcessor.js\":\"ebd4f8684bdc1367\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/renameProcessor.js\":\"d9cbcdde6c432ff8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/spanReplacement.js\":\"d2c3e23eb5420f78\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/rich-paste/htmlToOutline.js\":\"8803563d4ea174e0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/rich-paste/index.js\":\"68610ea7b5233422\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/rich-paste/normalizeClipboardDom.js\":\"0ff2f51d9cea2837\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/rich-paste/pasteDecision.js\":\"1245e7155c6984fd\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/action.js\":\"06015fa57ed46cc4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/blockIds.js\":\"59f8a5587a72c728\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/content.js\":\"8bf3c5b27ba2c61b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/effect.js\":\"4f12549e92dd49c7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/ids.js\":\"2b5c8cae084e7e72\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/import.js\":\"57002292a667db4c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/index.js\":\"b88b36e026456ed3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/plan.js\":\"31f38aa2ec649507\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/plugin.js\":\"c95c5ed3504a7421\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/promotion.js\":\"67ad20d45242a97b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/properties.js\":\"9cd722cec4c8d393\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/references.js\":\"abba64b7c4271fd5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/report.js\":\"1abeb8e4649d7bcf\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/roamMemo.js\":\"87c676bc7f048bfc\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/runtime.js\":\"01498310767b7cc7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/schemaReconciliation.js\":\"fd1b507d23c1bced\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/srsMarkers.js\":\"cc4694c042b54268\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/todo.js\":\"00d324fa25173ab1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/typeCandidates.js\":\"c2e20a3df9f95410\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/types.js\":\"c602fc621fc4b5be\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/search-health/index.js\":\"fb227697fff3e2b3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/search-health/store.js\":\"ff976aac16a07d60\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/shortcut-help/HeaderItem.js\":\"4514c269a2917a4e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"d60c76b9badd9890\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/shortcut-help/index.js\":\"3c82f64272e42d6d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/shortcut-help/model.js\":\"04cd9c5ac0532957\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/shortcut-help/toggleStore.js\":\"2f51c4af7d0efd1e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/shortcut-help/useKeyInspector.js\":\"5516ad0aa26b4dbc\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"ddc8f264d7cf4618\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/spatial-navigation/ShellDecorator.js\":\"f3779126cac39cf5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/spatial-navigation/actions.js\":\"25eec8cad8101d9c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/spatial-navigation/exclusionsFacet.js\":\"ea9381c08712ba5f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/spatial-navigation/index.js\":\"30524329bfd2f5b0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/spatial-navigation/shell.js\":\"79a8e44e6c32376e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/spatial-navigation/surface.js\":\"ed69fefa78c7a2ec\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/spatial-navigation/walker.js\":\"ed4ac56333ba2e14\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-rescheduling/RescheduleToast.js\":\"290bae79885c9b54\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-rescheduling/dataExtension.js\":\"12ce66906941d326\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-rescheduling/index.js\":\"42bfaf004700b634\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-rescheduling/indicator.js\":\"7d0aae23b15f6cd8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-rescheduling/moveSrsState.js\":\"22a686355c5d83c0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"9200f16e26633094\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-rescheduling/scheduler.js\":\"ef5304058b842bd5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-rescheduling/schema.js\":\"6034fb13a402b17c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"48daae89ab771ae8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-rescheduling/srsClipboard.js\":\"ed3ab6a13ba5a86a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"88d807974a3b0231\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/DailyNoteReviewHint.js\":\"08f6ba6d309da678\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/DeckPicker.js\":\"9d3f7026a6f7624a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/ReviewControls.js\":\"5781dfb23c7c2b1c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/ReviewDeckRenderer.js\":\"14724eb51faed757\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/ReviewSession.js\":\"ad9a08e44cbba350\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/actions.js\":\"9a8ac984fdb2ec05\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/archive.js\":\"6d541b60f79b6cac\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/dataExtension.js\":\"f937d590371c972e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/deck.js\":\"385f502e9d4bba56\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/dueQuery.js\":\"e09b8540400693c8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/gradeDecision.js\":\"f0b2191b795a74ad\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/index.js\":\"fe7ca42cebbe7d54\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/keyHints.js\":\"3a1f5ae16cb89fa9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/reviewCardLayout.js\":\"8281c8292f95c2a8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/reviewProgress.js\":\"4d8a4530a08484f6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/schema.js\":\"447e5cc00fc4d0ca\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/useDueCards.js\":\"fbf8d4952045c229\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/startup-metrics/index.js\":\"86e184300ca7b9b8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/startup-metrics/record.js\":\"b0806883e45bac5a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/storage-persistence/index.js\":\"fb889d968f4fd2c2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/storage-persistence/persistenceStatus.js\":\"a546cf98f0194c60\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/storage-persistence/requestAction.js\":\"7edb26f0871650fc\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/supertags/TypeChipsDecorator.js\":\"66d5c6a9dba4ca16\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/supertags/codeMirrorExtensions.js\":\"4a65afd84e083855\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/supertags/index.js\":\"0dcc5e8466db546f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/supertags/typeAutocomplete.js\":\"b71107314d6872b9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"e56120bfdb72d8fc\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/swipe-quick-actions/actions.js\":\"9be81f8264855f88\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/swipe-quick-actions/anchor.js\":\"af149d09e6d5cfc8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/swipe-quick-actions/events.js\":\"b6307c287e6cbc85\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/swipe-quick-actions/gestureActions.js\":\"bcdab78152c64f4d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/swipe-quick-actions/index.js\":\"9bb0b437eef24726\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"adc1a7c66521fd4c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/sync-metrics/collect.js\":\"07825d57af362428\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/sync-metrics/index.js\":\"b5cfd238bd0fe26b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/sync-metrics/record.js\":\"48aba801b739c48e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/system-status/RejectionDialog.js\":\"40a2b49b9d14ee0b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/system-status/SystemStatusHeaderItem.js\":\"f181916f49484234\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/system-status/index.js\":\"eaab9972a0cd9fed\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/system-status/model.js\":\"969ce5b5e3ad50dc\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/system-status/queueCounts.js\":\"e24d737525d80861\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/system-status/rejectedHelpers.js\":\"fe821347384ea216\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/system-status/rematerializeAction.js\":\"bd0711157b9122cd\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/system-status/useHysteresis.js\":\"0547a526c06cffe8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/ColumnHeaders.js\":\"7f1f8ae26f861e7d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/QueryUi.js\":\"c5ece7e8c6351676\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/TableLayout.js\":\"aa32db9f3bd24736\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/actions.js\":\"7934ab1ae96a2443\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/cellEdits.js\":\"7913f14dff6c6c63\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/childrenViews.js\":\"6c02c5bc7caebfef\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/columns.js\":\"973968cbf02fac18\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/controller.js\":\"1f19b18ed1c6e0f2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/convert.js\":\"019c42f7d4da9f6d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/dataExtension.js\":\"e9f87bb32e12d2b1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/index.js\":\"0dd284bc64b6ddbc\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/keys.js\":\"a63db66d757f11ae\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/model.js\":\"dcceccbe286e2517\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/query/QueryText.js\":\"f87ad5345881b485\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/query/backfill.js\":\"a793cf2023b755dc\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/query/completion.js\":\"69f049599b470542\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/query/format.js\":\"01b87db5fc2f10eb\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/query/parse.js\":\"415d12f81a0efade\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/query/queryValue.js\":\"670bf92dafbdc1f0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/query/registrations.js\":\"2f569c62d28ca763\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/query/source.js\":\"ff5103e2ab1c2c17\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/registry.js\":\"a8af84d4ed21c09f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/rowGutter.js\":\"ca75815ea2d60865\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/rowVerbs.js\":\"234bc39ac453fef2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/schema.js\":\"79eb997ad5ebd1d3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/sort.js\":\"0abecc5c5d21c938\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/theme-toggle/effect.js\":\"606f67a6678c58b7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/theme-toggle/index.js\":\"121f3738bc36071c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/theme-toggle/theme.js\":\"1d8993d83e074e7e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/todo/actions.js\":\"c1908c9487bae781\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/todo/dataExtension.js\":\"76b472ce94c9276b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/todo/index.js\":\"894a7841cb00c684\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/todo/schema.js\":\"0222df63923af92a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/touch-selection/TouchSelectionLayer.js\":\"39eaeeae34316f16\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/touch-selection/actions.js\":\"e194376c98c9070a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/touch-selection/defaultItems.js\":\"717cd06ffeae9629\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/touch-selection/facet.js\":\"bf9b8b553a1f3b2f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/touch-selection/holdRecognizer.js\":\"a06af0c2432fd935\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/touch-selection/index.js\":\"75239ac5494d16db\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/update-indicator/UpdateIndicator.js\":\"d29d4516b5f98f32\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/update-indicator/index.js\":\"d0e30974f9154e1e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/update-indicator/loadTimes.js\":\"4094019ad63377e9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/video-player/VideoNotesRenderer.js\":\"f4606ed747873345\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/video-player/VideoPlayerRenderer.js\":\"dcf01c4e507d3ffa\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/video-player/VideoTimeStamp.js\":\"18b444a3cd8ee6e4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/video-player/actions.js\":\"d07e0ef1fc8a707c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/video-player/index.js\":\"9880fd7aa1e064e4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/video-player/markdown.js\":\"49a91ed6c9b74692\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/video-player/notes.js\":\"e6a569969b36f9a4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/video-player/registry.js\":\"c8adaedd760168c7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/video-player/remark-timestamps.js\":\"0511003c5a540592\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/video-player/view.js\":\"65ff859cff3ac2cf\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/vim-link-hints/LinkHints.js\":\"4d5388644c7eaef9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/vim-link-hints/index.js\":\"74386cf500b5743f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/vim-link-hints/model.js\":\"b1c1fd30ded9088b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/vim-link-hints/settings.js\":\"2377ead374b63331\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/vim-normal-mode/actions.js\":\"8edf163d53e19e6d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/vim-normal-mode/index.js\":\"cde089e9ff48d1e6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/vim-normal-mode/interactions.js\":\"96d7f3565ed6b985\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/workspace-header/index.js\":\"c36430a6f2d2e798\",\"/knowledge-medium/pr-preview/pr-1928/src/registerServiceWorker.js\":\"1f019f709a5739f7\",\"/knowledge-medium/pr-preview/pr-1928/src/requestPersistentStorage.js\":\"882da231f3e9aa9f\",\"/knowledge-medium/pr-preview/pr-1928/src/services/authRequestDeadline.js\":\"eab73bd2cee6c8cf\",\"/knowledge-medium/pr-preview/pr-1928/src/services/authStorage.js\":\"b641d0d94fec84bc\",\"/knowledge-medium/pr-preview/pr-1928/src/services/powersync.js\":\"e3909c73f5694387\",\"/knowledge-medium/pr-preview/pr-1928/src/services/supabase.js\":\"ab46dfcd3d896b7e\",\"/knowledge-medium/pr-preview/pr-1928/src/services/uploadErrorClassifier.js\":\"d8b6db3d7042cd55\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/ActiveContexts.js\":\"5bf5f54cea1f5c76\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/HotkeyReconciler.js\":\"90c8edbf6aa2fda2\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/WipeLocalDataDialog.js\":\"d8d5016793804638\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/actionDispatch.js\":\"02bc3c727888c81a\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/actionKeyHints.js\":\"f1f6776e1ce48682\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/actionRefItems.js\":\"f980768f922b24af\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/applyKeybindingOverrides.js\":\"ac7571ff05dfb932\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/blockActions.js\":\"2cfa28f0a862975e\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/blockMergeGesture.js\":\"62abd0ec2c72afdc\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/canonicalizeChord.js\":\"ef27c1564422ffc5\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/defaultContexts.js\":\"3bca02f87016ea91\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/defaultShortcuts.js\":\"ca38f52c720df585\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/effectiveActions.js\":\"434829412e196730\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/formatChord.js\":\"c892ee31f109a553\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/gestureAction.js\":\"150572fd7c83e42f\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/gestureBinding.js\":\"d5377935901f0d4a\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/holdRegistry.js\":\"01250a8e9d536433\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/keybindingConflicts.js\":\"31d7f74f535ef756\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/keybindingOverrides.js\":\"573ec3a8c0352cc4\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/pointerAction.js\":\"ea556efebc54550d\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/resolve.js\":\"0f3e9e6a28c4e211\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/runAction.js\":\"c49b94753b40b68a\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/sequenceMatcher.js\":\"66a3e1b821c4384b\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/types.js\":\"9e01f92ac8ce6b1f\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/useActionContext.js\":\"ea8ebe30f34501cc\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/useActionDiscovery.js\":\"f7d2f96504d7a990\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/utils.js\":\"cbd0a190c7918d9a\",\"/knowledge-medium/pr-preview/pr-1928/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1928/src/sw/bootStore.js\":\"bfc85ce6b62bcf69\",\"/knowledge-medium/pr-preview/pr-1928/src/sw/previewDatabases.js\":\"8aea267bc171ce2e\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/byteTransform.js\":\"435e93435478f180\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/attachmentCleaner.js\":\"1c834fdbffc8900e\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/bundle/attachmentParts.js\":\"199ff83968b6bfca\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/bundle/bundleParts.js\":\"c6d4e2d1feb7a628\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/bundle/bundleRecord.js\":\"96149b933d481119\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/bundle/manifest.js\":\"758c47649bc593e4\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/bundle/takeBundle.js\":\"f4d26db1aa74aaef\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/bundle/verifyBundle.js\":\"3663c4d1c55de74e\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/cleaningStage.js\":\"75c3b3593e75964e\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/conversionKey.js\":\"87bfb7e751794f4b\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/conversionServer.js\":\"f2d6e79f9b31fcd1\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/flip.js\":\"03ec53989d1e350d\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/flipAttempts.js\":\"5e94ce20ca97ff00\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/pages.js\":\"d93605b817ed1722\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/preflight.js\":\"f1ac1029a42a5e6f\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/reseal.js\":\"a3aeef173387d11f\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/runConversion.js\":\"a1f740876764d3f5\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/runLock.js\":\"0bda6decc4648fe1\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/sealing.js\":\"c728da68d7e2dcd3\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/sealingStage.js\":\"8010033d528620e4\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/stage.js\":\"95dbad2ff0345d2e\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/verifyReseal.js\":\"c76abc6faa4104a1\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/aad.js\":\"e97439d3b72199a1\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/aead.js\":\"fb4b0fd9a2473f71\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/base32.js\":\"7fbb2664d9b9898a\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/base64url.js\":\"d47772cf92ac6f81\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/binaryEnvelope.js\":\"8d459de638d8a35f\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/byteAead.js\":\"b30af61afb9ed005\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/canary.js\":\"629cf36bd957c664\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/contentHash.js\":\"5b5a56bee166e8d9\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/contentKey.js\":\"fc9447f90516276e\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/derivedIdNamespace.js\":\"0b8e9f37d6eaa1bf\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/envelope.js\":\"f4e4b2c533a9be47\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/hex.js\":\"d37932d157944866\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/sha256Hex.js\":\"d97f5daf17c91928\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/workspaceKey.js\":\"f5e90077a95cfdf5\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/keys/conversionState.js\":\"73d4d867d1e7ac2c\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/keys/flows/createEncryptedWorkspace.js\":\"e11160f155ec11cf\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/keys/flows/pastedKey.js\":\"91ad50e6e6097398\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"a02dfad4eea7ac9d\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/keys/flows/upgradeWorkspacePin.js\":\"0a1eb887c00dc7c6\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/keys/keyStore.js\":\"42a56c4e47f58589\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/keys/mintWorkspaceKey.js\":\"e8dfa32432a4efc1\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/keys/modePin.js\":\"b334c731897b7527\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/keys/openWorkspaceKeys.js\":\"66cf0e0b62e1052f\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/keys/resolveWorkspaceEntry.js\":\"560a18d220c9b388\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/keys/resolver.js\":\"655cbceee1f6b3ac\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/keys/workspaceAccess.js\":\"7cf522b13df83737\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/transform.js\":\"8b0ec581eee78389\",\"/knowledge-medium/pr-preview/pr-1928/src/themeBootDefaults.js\":\"3c2a986c29a72c22\",\"/knowledge-medium/pr-preview/pr-1928/src/types.js\":\"430e1ccf86b45746\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/ClientLocalSettings.js\":\"1ccb38858f6be490\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/abortableSleep.js\":\"561ec189616dfd38\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/array.js\":\"5fd80fd5e25d80a6\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/backlinkAutocomplete.js\":\"730be2c7954276c1\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/blockCrumbs.js\":\"e4902ad6d8145f28\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/blockrefAutocomplete.js\":\"72560b46047c7ae4\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/cadencedIdleJob.js\":\"534df3a4f42401fe\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/callbackSet.js\":\"20942287107b53b4\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/clientId.js\":\"3d632f113f5f33ee\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/codemirror.js\":\"fa19ccdd8cd1ad82\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/codemirrorCompletion.js\":\"e69beca7c76f1ccd\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/copy.js\":\"61c514662c24cafa\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/dailyPage.js\":\"d0b0ae16ba3fba24\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/dbForensics.js\":\"93829eafb756049f\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/dbForensicsHooks.js\":\"60b75a1a2febc1e7\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/deleteBlockThroughUi.js\":\"da499201ba97fd0f\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/dialogs.js\":\"335776b7f6fbe00d\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/dom.js\":\"b3d30266c12b1b35\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/downloadBlob.js\":\"367d8c5945a93019\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/drawnWalk.js\":\"2a16451cfac1b5dc\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/exportSqliteDb.js\":\"35b1bb18f1b3b499\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/fileSystemAccess.js\":\"895eab12b6108cce\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/flipSlide.js\":\"6fdd9138a240036a\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/fnv1a.js\":\"7b2d4e75dbe9fb77\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/formatBytes.js\":\"bb9828003fdcbd47\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/fuzzyRank.js\":\"0466abd77e4d8924\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/idbKeyedStore.js\":\"7968370c57920ce8\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/idleCallbackPolyfill.js\":\"02b43873c6215c99\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/keyboardAwareScroll.js\":\"81a9380d49a22dac\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/keyboardViewport.js\":\"455361d1b203d802\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/lastWorkspace.js\":\"1cc1acbed6e9f5fc\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/layoutColumns.js\":\"cf4a09c607153ac4\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/layoutSessionDom.js\":\"c24bec9919b393e5\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/layoutSessionId.js\":\"be164b16e69eb61b\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/linkClickGestures.js\":\"171ce2d32b08f014\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/linkTargetAutocomplete.js\":\"8afa87fd07079815\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/localDbCorruption.js\":\"6f32cb5f4c3cfef8\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/localDbRecovery.js\":\"7031d903b7d57cef\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/markdownParser.js\":\"235921f42bc8d736\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/memoize.js\":\"8cd948cb21e9e28a\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/nameFieldCommit.js\":\"2981a7730ac77e1c\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/nameList.js\":\"55c3112f15322d72\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/navigation.js\":\"a3cceadb110d4108\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/omnilinerNamespace.js\":\"89c8c13b285da6f0\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/opfsPageScan.js\":\"b09ad6ed70bec9b5\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/panelClearance.js\":\"d72f1c0bfe123929\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/panelHistory.js\":\"f05f6799f3e4137b\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/panelLanes.js\":\"16351493e06172f5\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/panelLayoutProjection.js\":\"26f428dd599afbfd\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/panelScrollAnchor.js\":\"88652508750f9741\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/panelUrlFlags.js\":\"40e8b4c1d89150b5\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/platform.js\":\"d8d7050047432880\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/pluralize.js\":\"c2bc76271cfb059e\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/propertyCreation.js\":\"66424dc2e44e439f\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/propertyNavigation.js\":\"3afed8f7c7b62f93\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/propertyValueContext.js\":\"c798fe04c6fab448\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/react.js\":\"a8bbc745a3f1205e\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/relativeDate.js\":\"83a1d22b8b5404ab\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/relativeTime.js\":\"dec6c0e7907b0e48\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/renderScope.js\":\"018833d10f79b69e\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/resolvedThenable.js\":\"a1d9c21b1fcbee8b\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/routing.js\":\"b76d2dba8effd27f\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/safeMode.js\":\"5d7bf790829620c1\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/scheduleIdle.js\":\"121cbd1c762fffd8\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/screenWakeLock.js\":\"ce57e7ce64dfb973\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/selection.js\":\"e585261231b7b558\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/softKeyboardGrab.js\":\"772d17e7b55aa2b1\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/startupTimeline.js\":\"930fbc76cf8129ad\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/state.js\":\"f3434d46ef3693f1\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/string.js\":\"e83412d60a4364a8\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/surfaceZoom.js\":\"94cd0e8dd5ce045b\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/time.js\":\"8d564ad43d1584d0\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/toast.js\":\"b00b44b0b2e44390\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/toggleStore.js\":\"0627fa9b6873d6d1\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/untilStopped.js\":\"4053a3b4c33c084f\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/userActivity.js\":\"819d64a1496ad2a5\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/viewTransition.js\":\"807513bfdeba0fe2\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/viewport.js\":\"1e27f0203dbe7e0d\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/webLock.js\":\"c0b3efdd2bed9c4a\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/workspaceRecovery.js\":\"642de7367ac417a5\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/workspaceSnapshotStore.js\":\"bfbf863549ccc522\",\"/knowledge-medium/pr-preview/pr-1928/src/vendor/react-compiler-runtime.js\":\"ada193047aebe3a2\",\"/knowledge-medium/pr-preview/pr-1928/src/vendor/react-dom-client.js\":\"2b93eb3e4acebb3a\",\"/knowledge-medium/pr-preview/pr-1928/src/vendor/react-dom-server-edge.js\":\"b09bcc6ecb86f30e\",\"/knowledge-medium/pr-preview/pr-1928/src/vendor/react-dom-server.js\":\"9050c3acc0daad41\",\"/knowledge-medium/pr-preview/pr-1928/src/vendor/react-dom-static-edge.js\":\"7a30878cbb1a4207\",\"/knowledge-medium/pr-preview/pr-1928/src/vendor/react-dom-static.js\":\"7c71c5c59be674eb\",\"/knowledge-medium/pr-preview/pr-1928/src/vendor/react-dom-test-utils.js\":\"02c7edec767c3678\",\"/knowledge-medium/pr-preview/pr-1928/src/vendor/react-dom.js\":\"9beef720443b8097\",\"/knowledge-medium/pr-preview/pr-1928/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1928/src/vendor/react-jsx-runtime.js\":\"695d386784c05a03\",\"/knowledge-medium/pr-preview/pr-1928/src/vendor/react.js\":\"cbf073e56d094952\",\"/knowledge-medium/pr-preview/pr-1928/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1928/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1928/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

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
		buildId: "3a03a528a728-ab18e945",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1928/\":\"96e3913dd75a5c78\",\"/knowledge-medium/pr-preview/pr-1928/index.html\":\"96e3913dd75a5c78\",\"/knowledge-medium/pr-preview/pr-1928/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1928/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1928/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1928/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1928/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1928/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1928/app.css\":\"636abd7c6bcf3d23\",\"/knowledge-medium/pr-preview/pr-1928/assets/FacadeVFS-CRZxYFb_.js\":\"880f8f095ae23b25\",\"/knowledge-medium/pr-preview/pr-1928/assets/OPFSCoopSyncVFS-CfAWntqp.js\":\"d1dce119ebc6837c\",\"/knowledge-medium/pr-preview/pr-1928/assets/OPFSWriteAheadVFS-DAxUWEmV.js\":\"fe982d97f1fb5075\",\"/knowledge-medium/pr-preview/pr-1928/assets/wa-sqlite-C1GWxKbM.js\":\"a9919635dd345c7e\",\"/knowledge-medium/pr-preview/pr-1928/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1928/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1928/assets/wa-sqlite-async-Cd5xvQif.js\":\"a3ac5ca4fdb0ade5\",\"/knowledge-medium/pr-preview/pr-1928/assets/worker-Bcd4UEir.js\":\"7ed3adf38aae62f6\",\"/knowledge-medium/pr-preview/pr-1928/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1928/chunks/app-DtxUxkV4.js\":\"51fb4e638aa9e64b\",\"/knowledge-medium/pr-preview/pr-1928/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1928/index.js\":\"d13eb9df33d59048\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1928/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1928/assets/AccessHandlePoolVFS-BNHV6cBt.js\":\"72205b36b284c237\",\"/knowledge-medium/pr-preview/pr-1928/assets/IDBBatchAtomicVFS-CKCbZUhl.js\":\"bba5b1fab0f89d11\",\"/knowledge-medium/pr-preview/pr-1928/assets/MemoryVFS-C3eOMYXB.js\":\"55278a506ebbe8a3\",\"/knowledge-medium/pr-preview/pr-1928/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1928/assets/mc-wa-sqlite-CzIgSSxK.js\":\"fc9e606f96da1c42\",\"/knowledge-medium/pr-preview/pr-1928/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1928/assets/mc-wa-sqlite-async-m4Vc2K06.js\":\"db347b366876f1c6\",\"/knowledge-medium/pr-preview/pr-1928/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1928/chunks/AccessHandlePoolVFS-DbZkdFjQ.js\":\"e2f98433a08f8c91\",\"/knowledge-medium/pr-preview/pr-1928/chunks/FacadeVFS-DGZmZpZC.js\":\"10a056da24ffd328\",\"/knowledge-medium/pr-preview/pr-1928/chunks/IDBBatchAtomicVFS-Bt9KJo1J.js\":\"59ea7f1ee59c3aa7\",\"/knowledge-medium/pr-preview/pr-1928/chunks/MemoryVFS-CJ66kJwB.js\":\"257a92807cc9a1ae\",\"/knowledge-medium/pr-preview/pr-1928/chunks/OPFSCoopSyncVFS-BmE8uvdM.js\":\"e3a11f0c36921b10\",\"/knowledge-medium/pr-preview/pr-1928/chunks/OPFSWriteAheadVFS-DKXJx4NL.js\":\"39bb334b273afaec\",\"/knowledge-medium/pr-preview/pr-1928/chunks/Preview-DA127FOy.js\":\"dce35c634e434561\",\"/knowledge-medium/pr-preview/pr-1928/chunks/babel-BHJmTJNa.js\":\"e63d95d8ac2f299c\",\"/knowledge-medium/pr-preview/pr-1928/chunks/card-CPQBFBLx.js\":\"36db0703816b014b\",\"/knowledge-medium/pr-preview/pr-1928/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1928/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1928/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1928/chunks/dist-CA8b9OT8.js\":\"11b0a76fb3db33b1\",\"/knowledge-medium/pr-preview/pr-1928/chunks/freezeExtensionImports-KaG9_lPJ.js\":\"b2051a436221260e\",\"/knowledge-medium/pr-preview/pr-1928/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1928/chunks/lib-sLsWaEIT.js\":\"54ea87940a765649\",\"/knowledge-medium/pr-preview/pr-1928/chunks/mc-wa-sqlite-E5ChMKJo.js\":\"f2ca067048bfdf61\",\"/knowledge-medium/pr-preview/pr-1928/chunks/mc-wa-sqlite-async-CyVwS-Px.js\":\"f46750e24ab95dc9\",\"/knowledge-medium/pr-preview/pr-1928/chunks/react-7Z6J1ZmW.js\":\"a5210ce5d6ccd79a\",\"/knowledge-medium/pr-preview/pr-1928/chunks/react-BrYvqfGi.js\":\"25d91ac7b88aad2c\",\"/knowledge-medium/pr-preview/pr-1928/chunks/react-BuE1aYCi.js\":\"ed4c7a1c9b767308\",\"/knowledge-medium/pr-preview/pr-1928/chunks/react-C2LQnIyP.js\":\"ed68babb68cb67d3\",\"/knowledge-medium/pr-preview/pr-1928/chunks/react-C9WWkWrR.js\":\"08dd3630fe4265cd\",\"/knowledge-medium/pr-preview/pr-1928/chunks/react-CWccShG1.js\":\"e83bf13eac06238a\",\"/knowledge-medium/pr-preview/pr-1928/chunks/react-D-LJll5a.js\":\"3f6be76750af4513\",\"/knowledge-medium/pr-preview/pr-1928/chunks/react-DA5gDnbJ.js\":\"0c7db732535cadb9\",\"/knowledge-medium/pr-preview/pr-1928/chunks/react-dom-server-legacy.browser.production-ChzC-9Eo.js\":\"1da1ccf535690590\",\"/knowledge-medium/pr-preview/pr-1928/chunks/react-dom-server.browser.production-CpqouPa5.js\":\"6ce7cbf8d390157b\",\"/knowledge-medium/pr-preview/pr-1928/chunks/react-dom-server.edge.production-CIQBGp6L.js\":\"3475bd8a744d32d0\",\"/knowledge-medium/pr-preview/pr-1928/chunks/server.browser-_frhyzz1.js\":\"f24db540ef13d7f5\",\"/knowledge-medium/pr-preview/pr-1928/chunks/textarea-QCnCR0C5.js\":\"00f43ece349fdcfe\",\"/knowledge-medium/pr-preview/pr-1928/chunks/ui-DdaG3kJV.js\":\"99b718affc2a1854\",\"/knowledge-medium/pr-preview/pr-1928/chunks/wa-sqlite-CBSbcSTT.js\":\"bfdde3903204a5e8\",\"/knowledge-medium/pr-preview/pr-1928/chunks/wa-sqlite-async-CEpt2dAp.js\":\"aaaf960b4e52b332\",\"/knowledge-medium/pr-preview/pr-1928/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1928/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1928/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1928/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1928/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1928/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1928/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1928/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1928/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1928/src/App.js\":\"463d4eafb9fe89da\",\"/knowledge-medium/pr-preview/pr-1928/src/appUpdate.js\":\"48c134fb68b7323f\",\"/knowledge-medium/pr-preview/pr-1928/src/appVersion.js\":\"7338bc3286398d30\",\"/knowledge-medium/pr-preview/pr-1928/src/bootstrap/initialLayout.js\":\"74918c2e2e66d95e\",\"/knowledge-medium/pr-preview/pr-1928/src/bootstrap/openWorkspaceData.js\":\"935390f307e85523\",\"/knowledge-medium/pr-preview/pr-1928/src/bootstrap/resolveWorkspace.js\":\"1d8075a67f219093\",\"/knowledge-medium/pr-preview/pr-1928/src/bootstrap/workspaceBootstrap.js\":\"086ee1f110eb8832\",\"/knowledge-medium/pr-preview/pr-1928/src/components/BlockComponent.js\":\"4a5fb1c9161910f0\",\"/knowledge-medium/pr-preview/pr-1928/src/components/BlockCrumbs.js\":\"21fa5b51f1c910fd\",\"/knowledge-medium/pr-preview/pr-1928/src/components/BlockEditor.js\":\"551f3f8173ae1f30\",\"/knowledge-medium/pr-preview/pr-1928/src/components/BlockLoadingPlaceholder.js\":\"61043dc6e2df2e29\",\"/knowledge-medium/pr-preview/pr-1928/src/components/BlockProperties.js\":\"c82bd3916bec4738\",\"/knowledge-medium/pr-preview/pr-1928/src/components/BlockSearchPicker.js\":\"8b01abe80efb4513\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ConfirmBulkDeleteDialog.js\":\"af562c995f4ee22a\",\"/knowledge-medium/pr-preview/pr-1928/src/components/DividerHandle.js\":\"4d41efc2e18c92c2\",\"/knowledge-medium/pr-preview/pr-1928/src/components/DraftEditor.js\":\"ff35bee2bb5a38b3\",\"/knowledge-medium/pr-preview/pr-1928/src/components/GutterPill.js\":\"34f196975aff3eef\",\"/knowledge-medium/pr-preview/pr-1928/src/components/Header.js\":\"4009592794b1fbd5\",\"/knowledge-medium/pr-preview/pr-1928/src/components/LazyBlockComponent.js\":\"df940f7cc7a86115\",\"/knowledge-medium/pr-preview/pr-1928/src/components/Login.js\":\"262925b0df9f7899\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ZoomableSurface.js\":\"7d2ba1859939a380\",\"/knowledge-medium/pr-preview/pr-1928/src/components/editModeKeepalive.js\":\"139f733fd4a8029e\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyDisplay/PropertyDisplayScope.js\":\"a0a440a26c1381e1\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"7610b030e59498b8\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyEditors/RefPropertyEditor.js\":\"3accba9ac9b29fa1\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyEditors/RefTargetTypePicker.js\":\"bafa1be43ad835f3\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyEditors/SelectPropertyEditor.js\":\"c7953c9df483ba1c\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyEditors/TypesPropertyEditor.js\":\"d740bbb38c8c0f6f\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyEditors/defaults.js\":\"a8f316ca7167aa3a\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyEditors/kernelValuePresets.js\":\"51788e6795d11108\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyEditors/selectablePresets.js\":\"96ac4e7015f92fc8\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyEditors/typesPropertyUi.js\":\"342fe0fd1a8114bf\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanel/AddPropertyForm.js\":\"cd585898c61ab66c\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanel/PropertyPicker.js\":\"efef90ea737d2d28\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanel/PropertyRow.js\":\"7e8c8169bb608ad8\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanel/Rows.js\":\"861fe1caac2baa51\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanel/actions.js\":\"31da19a2b5a8f7a4\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanel/declarationOnly.js\":\"e2ad16171bfe311a\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanel/layout.js\":\"8d23219c12b35c91\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanel/model.js\":\"1582bb8506aca1e1\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanel/shapeUi.js\":\"1652baf5f7b1458a\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanel/shapes.js\":\"7906f699fc6413d7\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanel/usePropertyEditingActivation.js\":\"75df002747e6607f\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanel/visibility.js\":\"a60dabb29b419934\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanelSections.js\":\"d36fa448d75cda3b\",\"/knowledge-medium/pr-preview/pr-1928/src/components/references/BlockEmbed.js\":\"3a9cdf23dc49831c\",\"/knowledge-medium/pr-preview/pr-1928/src/components/references/BlockLink.js\":\"c0a079c0c1a43f7e\",\"/knowledge-medium/pr-preview/pr-1928/src/components/references/BlockRef.js\":\"19e67f8bb97c4897\",\"/knowledge-medium/pr-preview/pr-1928/src/components/references/CompactReferenceLink.js\":\"fc842049f70749bf\",\"/knowledge-medium/pr-preview/pr-1928/src/components/references/ReferenceLink.js\":\"d02c23130387d2ff\",\"/knowledge-medium/pr-preview/pr-1928/src/components/references/cycleGuard.js\":\"bafa84baec67bd71\",\"/knowledge-medium/pr-preview/pr-1928/src/components/references/cycleGuardContext.js\":\"ede8970faad4632e\",\"/knowledge-medium/pr-preview/pr-1928/src/components/references/linkInteraction.js\":\"8543cf97446f7850\",\"/knowledge-medium/pr-preview/pr-1928/src/components/references/referenceLayout.js\":\"b0d4a6afd6d0dfa3\",\"/knowledge-medium/pr-preview/pr-1928/src/components/references/useBlockRefAncestors.js\":\"5fdb13384e310315\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/BlockGutter.js\":\"8dcd47c9f3b5e8af\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/BlockInfoDialog.js\":\"b3179a0ce405d523\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/BlockReadText.js\":\"cda78c822411c640\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/BlockTypeBlockRenderer.js\":\"3444191c8daad2d1\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/BulletHoverCard.js\":\"681b80c28647d769\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/CodeMirrorContentRenderer.js\":\"10818f74181d90ea\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"6297caa6b79b0230\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/ColumnResizeHandles.js\":\"6d7cef74fdba7cf9\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"8bf9bb84c15fd616\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/DefaultBlockRenderer.js\":\"6bdd1b5c2f8ed563\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/LayoutRenderer.js\":\"3f4312b2be81287b\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/MarkdownContentRenderer.js\":\"07503311b4d50fd1\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/MissingDataRenderer.js\":\"2db16396c3b2d55b\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/PanelRenderer.js\":\"b48c7b2eeeded045\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/PropertySchemaBlockRenderer.js\":\"30f09e0e3c563e4c\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/TopLevelRenderer.js\":\"09d7b57341738846\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/blockGutterMode.js\":\"17cfcf11321becdd\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/blockTitleText.js\":\"002149256df63249\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/fieldCreationKeydown.js\":\"f9b2e5fd44981726\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/layoutRootContext.js\":\"d4354005694b29aa\",\"/knowledge-medium/pr-preview/pr-1928/src/components/typeChip/TypeChip.js\":\"617f0f5ef7ae4244\",\"/knowledge-medium/pr-preview/pr-1928/src/components/typeChip/chipStyle.js\":\"1cad61e70f4b839d\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/anchored-floating.js\":\"528b7bed2ac1fbca\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/button.js\":\"d6919d0bdd648040\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/card.js\":\"bf0d74f974e9d437\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/checkbox.js\":\"bd2793d22d47fbb9\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/collapsible.js\":\"ae56ef2624b87c91\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/command.js\":\"166c3edb08ee7b65\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/context-menu.js\":\"7ed7767455bc04e7\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/dialog.js\":\"f3cd9a11aca2bdf3\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/dropdown-menu.js\":\"aee7c1b003a7f850\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/floating-listbox.js\":\"8e7fc3a4bf685114\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/index.js\":\"3ed162f1d9f3a7ae\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/input.js\":\"7d0ba6d3a37dc224\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/kbd.js\":\"16923b21cb6814ed\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/label.js\":\"452d55745858b0c5\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/textarea.js\":\"1b50b357331e388a\",\"/knowledge-medium/pr-preview/pr-1928/src/components/useEditModeYieldKeepalive.js\":\"456109ad91426417\",\"/knowledge-medium/pr-preview/pr-1928/src/components/util/BootFallback.js\":\"8698e2c2903fe238\",\"/knowledge-medium/pr-preview/pr-1928/src/components/util/FocusedRowLazyMount.js\":\"6f69abc9d2a57433\",\"/knowledge-medium/pr-preview/pr-1928/src/components/util/LazyViewportMount.js\":\"ed4edc3d7dab596a\",\"/knowledge-medium/pr-preview/pr-1928/src/components/util/LocalDbCorruptionFallback.js\":\"290ccb5e1f9dafef\",\"/knowledge-medium/pr-preview/pr-1928/src/components/util/error.js\":\"6e5cd8a577ef26d8\",\"/knowledge-medium/pr-preview/pr-1928/src/components/util/lazyMountRegistry.js\":\"842f65fa5ddb0519\",\"/knowledge-medium/pr-preview/pr-1928/src/components/util/suspense.js\":\"b07494fed4194de1\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/CreateWorkspaceDialog.js\":\"88a9208a48528e3d\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/PendingInvitations.js\":\"e0b87a5076dca137\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/SyncProgress.js\":\"cd6edf053c1c693f\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/UnlockProgress.js\":\"99935ec9e4b784a0\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/WorkspaceKeyGate.js\":\"5e033f4313c5e976\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/WorkspaceSettingsDialog.js\":\"ab716e3b4ef3a14c\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/WorkspaceSwitcher.js\":\"d8882b8b687fbe4a\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/WorkspaceSyncGate.js\":\"f127936b6859227b\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/conversion/ConversionFlow.js\":\"a21721453af39c77\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/conversion/ConversionFlowHost.js\":\"44691b752df44a7f\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/conversion/EncryptionSection.js\":\"5528b0754846b84d\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/conversion/attachmentPrompts.js\":\"8b70ddb361e8dbc6\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/conversion/bundleFolderPrompts.js\":\"13985c3419b4cf88\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/conversion/conversionFlowDeps.js\":\"a38124269069b22d\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/conversion/conversionFlowStore.js\":\"7f3615075c9ee650\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/conversion/flowUi.js\":\"832ba9e910b67491\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/conversion/useConversionRun.js\":\"48073fe61cba3fe8\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/keyUi.js\":\"a56ab16b1952ce96\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/useCloseOnKeyLoss.js\":\"78392ac3dae78c4c\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/useCloseOnServerE2ee.js\":\"2ef5c254b47a38d2\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/workspaceUnlocked.js\":\"bf6736bfc7a7bb72\",\"/knowledge-medium/pr-preview/pr-1928/src/context/backgroundSubtree.js\":\"c8ac05790eecb9f5\",\"/knowledge-medium/pr-preview/pr-1928/src/context/block.js\":\"1fba92a852b8414b\",\"/knowledge-medium/pr-preview/pr-1928/src/context/layoutWsContext.js\":\"01d810a6ae27bcda\",\"/knowledge-medium/pr-preview/pr-1928/src/context/propertyDisplay.js\":\"1a9aeec176c2d883\",\"/knowledge-medium/pr-preview/pr-1928/src/context/repo.js\":\"e46d89dff55e5feb\",\"/knowledge-medium/pr-preview/pr-1928/src/data/aliasClaim.js\":\"cb08a2792a2d4881\",\"/knowledge-medium/pr-preview/pr-1928/src/data/aliasSeatNamespace.js\":\"3c73d915629f8716\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/blockData.js\":\"01ff3d70abbadfdc\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/blockType.js\":\"08e2225024848773\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/changeScope.js\":\"cc9e70ee1fd976c3\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/codecs.js\":\"62ba49726c698c9b\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/derivedData.js\":\"b86e709ba267886a\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/errors.js\":\"7793251d8ad0c2d4\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/events.js\":\"a2faa561d488d38b\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/handle.js\":\"ec3686953e8725f4\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/index.js\":\"a41d5a011329afd5\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/mutator.js\":\"9d9b7d67411ca4d9\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/processor.js\":\"387ae2d1fcf3bb6a\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/propertySchema.js\":\"e184d43916645477\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/query.js\":\"8f9ee81c92998b6d\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/sameTxProcessor.js\":\"037d9fd0a75124cc\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/schema.js\":\"ec3686953e8725f4\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/tx.js\":\"ec3686953e8725f4\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/typedBlockQuery.js\":\"2990a47bcffde3f5\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/user.js\":\"f77fbf94976d36cb\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/valuePresetCore.js\":\"bba1f256afd9d6ef\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/valuePresets.js\":\"14fc03136127f999\",\"/knowledge-medium/pr-preview/pr-1928/src/data/attachmentCleanerIOVerb.js\":\"55ede64ad25baaee\",\"/knowledge-medium/pr-preview/pr-1928/src/data/block.js\":\"893980b0d26cd01e\",\"/knowledge-medium/pr-preview/pr-1928/src/data/blockCache.js\":\"eb7ec29437b85883\",\"/knowledge-medium/pr-preview/pr-1928/src/data/blockId.js\":\"adf3a3108f3511a6\",\"/knowledge-medium/pr-preview/pr-1928/src/data/blockLiveness.js\":\"afdef84d13d0404f\",\"/knowledge-medium/pr-preview/pr-1928/src/data/blockMerge.js\":\"4a6e594fa7726835\",\"/knowledge-medium/pr-preview/pr-1928/src/data/blockSchema.js\":\"3c6780b1f8bbe99d\",\"/knowledge-medium/pr-preview/pr-1928/src/data/blockTypeLookup.js\":\"b7a0d80c882f132f\",\"/knowledge-medium/pr-preview/pr-1928/src/data/blockTypes.js\":\"671d0a788d28b471\",\"/knowledge-medium/pr-preview/pr-1928/src/data/childrenView.js\":\"ee1645cfdc7c352d\",\"/knowledge-medium/pr-preview/pr-1928/src/data/clientContext.js\":\"4bd71d06de1aefc3\",\"/knowledge-medium/pr-preview/pr-1928/src/data/dbFileSiblings.js\":\"0c316d79a558434b\",\"/knowledge-medium/pr-preview/pr-1928/src/data/definitionSeeds.js\":\"f8170ab2ee97b4db\",\"/knowledge-medium/pr-preview/pr-1928/src/data/derivedIds.js\":\"0cb58a136c0101e2\",\"/knowledge-medium/pr-preview/pr-1928/src/data/drawnSubtree.js\":\"2d03c6a308cf64c0\",\"/knowledge-medium/pr-preview/pr-1928/src/data/facetBridge.js\":\"335ead0e52eabd44\",\"/knowledge-medium/pr-preview/pr-1928/src/data/facets.js\":\"6b4b1c7660bb4b6b\",\"/knowledge-medium/pr-preview/pr-1928/src/data/globalState.js\":\"46ba84ded9139f2d\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/aliasClaimRederiveProcessor.js\":\"5c40e6d38c9a5df6\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/ancestorBatch.js\":\"a4b89a3fd0c071df\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/blockTypeTypeifyProcessor.js\":\"e9d6cfbf76dac027\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/clientSchema.js\":\"23f2748bc6759173\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/commitPipeline.js\":\"a6dd41a458336154\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/devAssertions.js\":\"7ef58320b58b3628\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/firstSync.js\":\"5b231e1d43f68d87\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/freshInitialLoad.js\":\"7e5f850268b50e4a\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/graphBackfillClaim.js\":\"1b3dc913a90cb89e\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/handleStore.js\":\"eb42f0a70bd5c1b2\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/idleMarkerJobs.js\":\"a2d4b11886b2a6d0\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/initialDownload.js\":\"cff8c395e5ad1daa\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/initializeClientDatabase.js\":\"1d706dc56c3b9d70\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/jsonCanonical.js\":\"d0e5a71fa6443e2f\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/kernelInvalidation.js\":\"50cc035cd5ec363d\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/kernelProcessors.js\":\"a50dfab1c3bdb3b6\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/kernelQueries.js\":\"011ddcd084700f48\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/mergeTypeMembershipProcessor.js\":\"91fda60f8b802cb6\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/normalizeReferencesProcessor.js\":\"5c3efddd052c1644\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/poolInstrumentation.js\":\"4a082a8540c24565\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/processorRunner.js\":\"ae79d3c2e08e67e0\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/propertyCellBackfill.js\":\"74fe304bbcc2d60e\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/propertyChildMint.js\":\"e280e93986c1af59\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/propertyChildrenProcessor.js\":\"aaf71d1c28c6b28e\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/propertyDefinitionChangeProcessor.js\":\"ee5e54fcff476196\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/propertyDefinitionSynthesis.js\":\"df32994b840f580e\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/propertyKeyScan.js\":\"7b6887a858e042d5\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/propertySchemaResolution.js\":\"17677bf120ecd790\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/propertyValueEdits.js\":\"6c3badff07bebddd\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/raiseProtocol.js\":\"77c0acd80faf837e\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/readBatch.js\":\"541a5a43ddc9dc51\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/refProjection.js\":\"596ea4dd46ed9dc7\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/referenceTargetLookups.js\":\"33ec642a64d17d0c\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/referenceTargetProcessor.js\":\"73922cf170fca52f\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/replayMerge.js\":\"385862c454a9de15\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/sqlBinds.js\":\"f762e9fecc6c66d1\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"261822f5e28c478f\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/syncObserver/arrivalProcessors.js\":\"1620dc5dae5dabc5\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/syncObserver/invalidate.js\":\"6c7cde246b8523d4\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/syncObserver/materialize.js\":\"3a950ff7b9adab2a\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/syncObserver/observer.js\":\"d0d1f14cbc1c9c5c\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/syncObserver/reconcile.js\":\"280dbe9d58cb32f4\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/timingMetrics.js\":\"8699c244941e61b4\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/treeQueries.js\":\"cff3b51edb8386c7\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/txEngine.js\":\"135aedfd857008d9\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/txSnapshots.js\":\"dd77c54392855cd0\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/typedBlockQuery.js\":\"df660194d5cfc63b\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/undoManager.js\":\"af25d8d789e1393a\",\"/knowledge-medium/pr-preview/pr-1928/src/data/invalidation.js\":\"a72c071675043e92\",\"/knowledge-medium/pr-preview/pr-1928/src/data/kernelDataExtension.js\":\"092b5620fe52a801\",\"/knowledge-medium/pr-preview/pr-1928/src/data/kernelPage.js\":\"96d9b9fbc2bb9f9d\",\"/knowledge-medium/pr-preview/pr-1928/src/data/kernelValuePresetCores.js\":\"d7a07ecb2bd7c74e\",\"/knowledge-medium/pr-preview/pr-1928/src/data/localDbCorruptionSignal.js\":\"80d50ad77c1335a8\",\"/knowledge-medium/pr-preview/pr-1928/src/data/localDbStorage.js\":\"3365b3ef80cc9c4c\",\"/knowledge-medium/pr-preview/pr-1928/src/data/localDbVfs.js\":\"4dc3827503fd1e00\",\"/knowledge-medium/pr-preview/pr-1928/src/data/localSchema.js\":\"b150e5d29453070c\",\"/knowledge-medium/pr-preview/pr-1928/src/data/maintenance.js\":\"35b714c7c38c8778\",\"/knowledge-medium/pr-preview/pr-1928/src/data/mergeProperties.js\":\"a470db377b6b9e67\",\"/knowledge-medium/pr-preview/pr-1928/src/data/metricsConsoleHook.js\":\"f07ecc303ec1ce0c\",\"/knowledge-medium/pr-preview/pr-1928/src/data/migrationsPage.js\":\"4786f856c4168e99\",\"/knowledge-medium/pr-preview/pr-1928/src/data/mutators.js\":\"bd78b9a64999ed5d\",\"/knowledge-medium/pr-preview/pr-1928/src/data/orderKey.js\":\"a9f7d82c96fded83\",\"/knowledge-medium/pr-preview/pr-1928/src/data/orderKeyPlacement.js\":\"b41d0c37e1d1b5d1\",\"/knowledge-medium/pr-preview/pr-1928/src/data/outlineSurface.js\":\"d2ac96b5fc34483e\",\"/knowledge-medium/pr-preview/pr-1928/src/data/pendingEditorContent.js\":\"f0a37ba13f660f39\",\"/knowledge-medium/pr-preview/pr-1928/src/data/pendingUploadsSql.js\":\"386564ac95962df5\",\"/knowledge-medium/pr-preview/pr-1928/src/data/pluginStateExtensions.js\":\"7e43f0d18b386cb7\",\"/knowledge-medium/pr-preview/pr-1928/src/data/powerSyncLogger.js\":\"85cce9a1103a2668\",\"/knowledge-medium/pr-preview/pr-1928/src/data/projectorRuntime.js\":\"3c979f9f1ab3aa16\",\"/knowledge-medium/pr-preview/pr-1928/src/data/properties.js\":\"bd15b2c1e2c25c82\",\"/knowledge-medium/pr-preview/pr-1928/src/data/propertiesPage.js\":\"5cbe1ea785252360\",\"/knowledge-medium/pr-preview/pr-1928/src/data/propertyChildren.js\":\"787ebbc2e71411d4\",\"/knowledge-medium/pr-preview/pr-1928/src/data/propertyDefinitionFanout.js\":\"7b086a5d06e13495\",\"/knowledge-medium/pr-preview/pr-1928/src/data/propertyDefinitionMetadata.js\":\"ed635d01a3a74cfe\",\"/knowledge-medium/pr-preview/pr-1928/src/data/propertyDefinitionRegistry.js\":\"2aa14118ac64a6a6\",\"/knowledge-medium/pr-preview/pr-1928/src/data/propertyDisplayMode.js\":\"e741785f4143cad2\",\"/knowledge-medium/pr-preview/pr-1928/src/data/propertyRowCreation.js\":\"439a2b2f80d009e2\",\"/knowledge-medium/pr-preview/pr-1928/src/data/propertySchemaCreation.js\":\"4616935d0d206a58\",\"/knowledge-medium/pr-preview/pr-1928/src/data/propertySeeds.js\":\"a73cca7006b14b3f\",\"/knowledge-medium/pr-preview/pr-1928/src/data/recentsPage.js\":\"24ad9ba60b2f60a0\",\"/knowledge-medium/pr-preview/pr-1928/src/data/refTargetComparableProperty.js\":\"832c17b438f8d526\",\"/knowledge-medium/pr-preview/pr-1928/src/data/referenceBlock.js\":\"3cfb6d75bec802cc\",\"/knowledge-medium/pr-preview/pr-1928/src/data/rejectedUploads.js\":\"02e9577904706dbf\",\"/knowledge-medium/pr-preview/pr-1928/src/data/releasePowerSyncConnection.js\":\"183e7b39a9f4c128\",\"/knowledge-medium/pr-preview/pr-1928/src/data/repo.js\":\"8e68d673469555b6\",\"/knowledge-medium/pr-preview/pr-1928/src/data/repoProvider.js\":\"d30cbcbd7a901b30\",\"/knowledge-medium/pr-preview/pr-1928/src/data/rowProperty.js\":\"a940f3c29edd7898\",\"/knowledge-medium/pr-preview/pr-1928/src/data/searchFilter.js\":\"1984e849d66b0c6d\",\"/knowledge-medium/pr-preview/pr-1928/src/data/seedIdentityLedger.js\":\"79ee08e473d014c6\",\"/knowledge-medium/pr-preview/pr-1928/src/data/stateBlocks.js\":\"656f3d6adc5beb83\",\"/knowledge-medium/pr-preview/pr-1928/src/data/structuralEditPolicy.js\":\"422b4e34a0f02e70\",\"/knowledge-medium/pr-preview/pr-1928/src/data/structuralInsert.js\":\"aaa743449a0d6812\",\"/knowledge-medium/pr-preview/pr-1928/src/data/subtreeDelete.js\":\"9fbf533bb5984220\",\"/knowledge-medium/pr-preview/pr-1928/src/data/syncStreamLock.js\":\"d97de2827246aab0\",\"/knowledge-medium/pr-preview/pr-1928/src/data/syncedTableSqlRecognizer.js\":\"2df5ecf68e65022a\",\"/knowledge-medium/pr-preview/pr-1928/src/data/syncedTableWriteGuard.js\":\"1e668a21459cd100\",\"/knowledge-medium/pr-preview/pr-1928/src/data/targets.js\":\"ea644120de72331a\",\"/knowledge-medium/pr-preview/pr-1928/src/data/typeColors.js\":\"87d2fc0b70671fff\",\"/knowledge-medium/pr-preview/pr-1928/src/data/typeDefinitionMetadata.js\":\"06718de01e54d933\",\"/knowledge-medium/pr-preview/pr-1928/src/data/typeDefinitionRegistry.js\":\"d95a783f59b2c442\",\"/knowledge-medium/pr-preview/pr-1928/src/data/typeExtraction.js\":\"d14302c65755d953\",\"/knowledge-medium/pr-preview/pr-1928/src/data/typeInitialValues.js\":\"c899629a32378de1\",\"/knowledge-medium/pr-preview/pr-1928/src/data/typePropertyGroups.js\":\"750ec10832ab0f3f\",\"/knowledge-medium/pr-preview/pr-1928/src/data/typeSeeds.js\":\"150d9fd6e79f3f3a\",\"/knowledge-medium/pr-preview/pr-1928/src/data/typeTagger.js\":\"ba00ff97f297b34b\",\"/knowledge-medium/pr-preview/pr-1928/src/data/typedRecords.js\":\"e345734e2415ba5f\",\"/knowledge-medium/pr-preview/pr-1928/src/data/typesPage.js\":\"3bc8cc775768c5b8\",\"/knowledge-medium/pr-preview/pr-1928/src/data/userPrefs.js\":\"6aa7115f91779009\",\"/knowledge-medium/pr-preview/pr-1928/src/data/userSchemasService.js\":\"71550276a26e447c\",\"/knowledge-medium/pr-preview/pr-1928/src/data/userTypesService.js\":\"210380a447601cec\",\"/knowledge-medium/pr-preview/pr-1928/src/data/valuePresetRegistry.js\":\"f03f97bef5790b20\",\"/knowledge-medium/pr-preview/pr-1928/src/data/visibleChildren.js\":\"c8c6f7981b41fb71\",\"/knowledge-medium/pr-preview/pr-1928/src/data/workspaceConversion.js\":\"41467ab3a1c085c4\",\"/knowledge-medium/pr-preview/pr-1928/src/data/workspaceFirstSync.js\":\"7725825f13a0f547\",\"/knowledge-medium/pr-preview/pr-1928/src/data/workspaceIdNamespace.js\":\"e7cbf1784b48384e\",\"/knowledge-medium/pr-preview/pr-1928/src/data/workspaceSchema.js\":\"08dc71bd126591ec\",\"/knowledge-medium/pr-preview/pr-1928/src/data/workspaces.js\":\"0d892c2e14b7b227\",\"/knowledge-medium/pr-preview/pr-1928/src/data/writeAheadLog.js\":\"b9a06bbef43e6166\",\"/knowledge-medium/pr-preview/pr-1928/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1928/src/editor/BlockPasteShellDecorator.js\":\"96f6b56b62722380\",\"/knowledge-medium/pr-preview/pr-1928/src/editor/atTrigger.js\":\"dfddad212d69a658\",\"/knowledge-medium/pr-preview/pr-1928/src/editor/autocomplete.js\":\"c9ddf50895facb97\",\"/knowledge-medium/pr-preview/pr-1928/src/editor/codeMirrorExtensions.js\":\"23d61491de20859c\",\"/knowledge-medium/pr-preview/pr-1928/src/editor/contentFlush.js\":\"da69d7e835a5f862\",\"/knowledge-medium/pr-preview/pr-1928/src/editor/defaultInteractions.js\":\"cca11e9084275145\",\"/knowledge-medium/pr-preview/pr-1928/src/editor/editSettleSignal.js\":\"a2165e01491da6fe\",\"/knowledge-medium/pr-preview/pr-1928/src/editor/insertImage.js\":\"e5cfa8eef548f054\",\"/knowledge-medium/pr-preview/pr-1928/src/editor/referenceCompletionRange.js\":\"d1becdf76a037390\",\"/knowledge-medium/pr-preview/pr-1928/src/editor/referenceTargetTypes.js\":\"8cfe5503b52fbcc0\",\"/knowledge-medium/pr-preview/pr-1928/src/editor/syntaxContext.js\":\"22c478bee71fd7c3\",\"/knowledge-medium/pr-preview/pr-1928/src/editor/triggerMatch.js\":\"05515056606205a7\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/AppRuntimeProvider.js\":\"3584cfab3db28791\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/BlockFocusShellDecorator.js\":\"e9f24ef4c158e169\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/ExtensionRenderBoundary.js\":\"621804ebbdca6cdb\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/PanelContentRecovery.js\":\"ddb1b81cdf09e0a6\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/apiCatalog.js\":\"1ec5b9442835e267\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/appRuntimeController.js\":\"8a6405b33b3edcb4\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/approveExtensionHere.js\":\"55a0c1bb214e0e5d\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/armedCutAppMount.js\":\"13b9486502761f57\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/batchableKeyedStore.js\":\"1cf2ad00af0da113\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/blockInteraction.js\":\"77709f431a2d2d19\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/blockSelectionAction.js\":\"d95c950debf9dccf\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/buildApprovalRecord.js\":\"9d4ad03498a0e043\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/compileExtensionModule.js\":\"4e271bfd5e5f22fc\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/compiledModuleCache.js\":\"563fd419c8f45d52\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/continuousGestures.js\":\"91746c56567b51c9\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/core.js\":\"24758edb9e7b7d15\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/defaultRenderers.js\":\"686791cc5f673792\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/definitionFanoutAppMount.js\":\"565835143b76f7a1\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/dialogAppMount.js\":\"3df5bcbabe62fbb8\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/dynamicExtensionSeeds.js\":\"d185fcd2d766983e\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/dynamicExtensions.js\":\"d0836079a2ef5148\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/exampleExtensions.js\":\"7b7f79c16c0c14bc\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/extensionApprovalStatus.js\":\"8a6ad1feb8b7e0f7\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/extensionImportPolicy.js\":\"dfee688aa3362df6\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/extensionLoadErrorToast.js\":\"8d22be3b0ac49d5f\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/extensionLoadErrors.js\":\"12ccb7d4ead2be5e\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/extensionLookup.js\":\"b46a63b419a2e93a\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/extensionToggles.js\":\"d2ce6da805193e94\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/extensionUtilitiesCss.js\":\"4d419dda42aebb69\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/kernelPageDeletionGuard.js\":\"36c8d2d06052e698\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/liveRuntime.js\":\"fe034287401d4836\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/normalizeExtensionSource.js\":\"388fc414f3b95118\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/openExtensionsSettings.js\":\"b4699b718be27b1a\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/overridesCache.js\":\"e16026409c364531\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/pluginIds.js\":\"e6b71c4d28c4aa7f\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/processorRejectionToast.js\":\"8a94cb389c8a4b51\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/runtimeActions.js\":\"e6de4dd8f4657aa4\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/runtimeContext.js\":\"772de2d754e3300b\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/staticAppExtensions.js\":\"9da599ed533835e9\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/staticDataExtensions.js\":\"fda1b25c499ac414\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/toastAppMount.js\":\"5b0f69adb18a3afa\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/transpileExtension.js\":\"1fa789cc026ee5a7\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/useOverrides.js\":\"dbf3079fb362c543\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/useShortcutSurfaceActivations.js\":\"fae2c52a8ad19029\",\"/knowledge-medium/pr-preview/pr-1928/src/facets/discoverToggleTree.js\":\"7047a7993b361ccb\",\"/knowledge-medium/pr-preview/pr-1928/src/facets/facet.js\":\"a13eb81810a70d50\",\"/knowledge-medium/pr-preview/pr-1928/src/facets/resolveAppRuntime.js\":\"328d5c4a30924601\",\"/knowledge-medium/pr-preview/pr-1928/src/facets/runtimeEvents.js\":\"77ba07acb023f21a\",\"/knowledge-medium/pr-preview/pr-1928/src/facets/togglable.js\":\"55463a4a86c8fb3a\",\"/knowledge-medium/pr-preview/pr-1928/src/facets/variantFacet.js\":\"77671230e0a2ec7f\",\"/knowledge-medium/pr-preview/pr-1928/src/facets/verbFacet.js\":\"eced5f468aab112a\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/block.js\":\"840ba4957a147de1\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/focusedChild.js\":\"021c0a68ec482cd2\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/propertySchemas.js\":\"2e5db8159200e9b9\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/typeRegistry.js\":\"b0279a8354bfac8c\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/useAncestorCrumbs.js\":\"1763b14ac76064f4\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/useAutocompleteListbox.js\":\"f8925eebb818ac08\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/useDebouncedSearch.js\":\"f120ab7b0eb03805\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/useDebouncedValue.js\":\"df484b3f705f4c11\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/useFacetValue.js\":\"bccdb174302500e9\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/useIsFocalRender.js\":\"8eacedf73dc10303\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/useIsReadOnly.js\":\"10e092c7fa4358a3\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/useMaterializeBacklog.js\":\"f973a55df621d268\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/useMinuteClock.js\":\"9d1f580b19315202\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/usePanelLayoutProjection.js\":\"dbe3354e90ed626e\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/usePendingInvitations.js\":\"2e3eb2719900d73c\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/useRendererRegistry.js\":\"c781009110c069d1\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/useRetainedFieldRows.js\":\"23a8b8ec21194a71\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/useWorkspaces.js\":\"8fff85658387221c\",\"/knowledge-medium/pr-preview/pr-1928/src/lib/utils.js\":\"2c016a09bde4bc21\",\"/knowledge-medium/pr-preview/pr-1928/src/main.js\":\"6f7e826bde69ea74\",\"/knowledge-medium/pr-preview/pr-1928/src/markdown/MarkdownImage.js\":\"e927b0b15c577072\",\"/knowledge-medium/pr-preview/pr-1928/src/markdown/blockSeparators.js\":\"50e19252deeb092d\",\"/knowledge-medium/pr-preview/pr-1928/src/markdown/context.js\":\"19bfd346fd42ff92\",\"/knowledge-medium/pr-preview/pr-1928/src/markdown/defaultMarkdownExtension.js\":\"faed13c92acc7dd5\",\"/knowledge-medium/pr-preview/pr-1928/src/markdown/extensions.js\":\"79367c815ddb559a\",\"/knowledge-medium/pr-preview/pr-1928/src/markdown/renderMarkdownHtml.js\":\"d7f3189ebc4ce8bc\",\"/knowledge-medium/pr-preview/pr-1928/src/minimal-editor.js\":\"bdf4fed2365e9f60\",\"/knowledge-medium/pr-preview/pr-1928/src/paste/armedCut.js\":\"f40bb8e773c4c574\",\"/knowledge-medium/pr-preview/pr-1928/src/paste/captureMediaVerb.js\":\"48608e3fe30665ef\",\"/knowledge-medium/pr-preview/pr-1928/src/paste/clipboard.js\":\"192848bbd200e3c2\",\"/knowledge-medium/pr-preview/pr-1928/src/paste/decision.js\":\"b169bbb7d1c65aeb\",\"/knowledge-medium/pr-preview/pr-1928/src/paste/operations.js\":\"f693bb6ac3f1a544\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/account-header/AccountHeaderItem.js\":\"9c0caa8ab2de669c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/account-header/index.js\":\"a9f8ea71271fc358\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"a4997e6ffdd14f27\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-dispatch-companion/askAgent.js\":\"aaf16b07e30ceeeb\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-dispatch-companion/askedStore.js\":\"9d3aa768662fe59b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"ad9effbe5f201208\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-dispatch-companion/chipState.js\":\"a527b917bbfd657e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-dispatch-companion/dataExtension.js\":\"53e617894a63204c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-dispatch-companion/index.js\":\"59642aa87f9e78fd\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"9581ec1e06763dab\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-dispatch-companion/retryAgent.js\":\"44914c08f87f49cc\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-dispatch-companion/schema.js\":\"0f201a937762b1fe\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/AgentTokensDialog.js\":\"cffd85fd2193bea5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/BridgePairingDialog.js\":\"9a6ecfc7e5ec8632\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/addMedia.js\":\"8239d1d44a3aa6da\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/backlinks.js\":\"fe3e38ce9c18188d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/block.js\":\"1d38b28efbc3c0a8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/context.js\":\"b38bce72782b4625\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/displayIds.js\":\"83f1735cdaf1edf6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/index.js\":\"5922d0f02a9e0a2a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/outline.js\":\"bf301c95c3d1d43d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/properties.js\":\"1042c49d1123aaa3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/refs.js\":\"54d1bf3c7ebad427\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"ceddb8dfc1eda0de\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/search.js\":\"9571bff23321b22a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/shared.js\":\"3193f66fdc746e22\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"c270926300339876\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/text.js\":\"c9445bc557edba4b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentWrites.js\":\"696e8b34f02d13fc\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/authoringCatalog.js\":\"23c2a09416203e34\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/blockRefTargets.js\":\"ce8daef1c6cc6f17\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/bridge.js\":\"7f2b90c5708d729f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/bridgeLoop.js\":\"33690bb0e1932463\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/changeHistory.js\":\"991ad957aa6167db\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/commands.js\":\"472cc1f1a1e6eca5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/commentsCommands.js\":\"013780017721f881\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/dataExtension.js\":\"9643e2e87fdbbcfc\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/dataModelGuide.js\":\"6d5bf9ec122f871c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/dayPropertyInputs.js\":\"6c4102a2b273fc54\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/describeRuntime.js\":\"d0e6254f73d95ab6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/extensionLint.js\":\"e21122af516a419d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/grainAudit.js\":\"5e547b7f4b5f0177\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/healthCommand.js\":\"b9d2a3e1a2cc58bc\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/index.js\":\"e540b49e20e6628e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/presetIdentity.js\":\"9e6959629e0e69bf\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"2ce04d0447c77955\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/readMedia.js\":\"4cb12d3aba396ac2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/schema.js\":\"910207c985dc49fb\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/serialization.js\":\"0f0efa654d0e583e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/targets.js\":\"7876ce7e4f2939ee\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/tokens.js\":\"51cb612da53f14a9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/watchEvents.js\":\"f319e5f95810f8b4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/workspaceGuard.js\":\"0fb56d26dea8b36e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/writeCommands.js\":\"4e168bf4f6854f41\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/alias/AliasCollisionToast.js\":\"29b83ee24d12e6cf\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/alias/DuplicateNameBanner.js\":\"6067533c3291372d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/alias/collisionMerge.js\":\"7689b2d8fc8592f8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/alias/dataExtension.js\":\"a3578934d18acb88\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/alias/index.js\":\"d830ea17083c3406\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/alias/mergeCollisionAction.js\":\"8dddebb4e6a6c27f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/alias/pageStyling.js\":\"f06e55286a9b56f3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/alias/rejectionToast.js\":\"6f53554cc788e03d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/alias/syncProcessor.js\":\"db4357e2c089d386\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/actions.js\":\"66fe9b06411b85a9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/addComment.js\":\"0e2fba11efc0b6e8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/anchor.js\":\"e4f1a9b371aff6e1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/anchorState.js\":\"9b9b54c8d609cc0a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/commentLinks.js\":\"101ce034dd013774\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/confirmThreadDeletion.js\":\"6c0135698e712bea\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/container.js\":\"1fdc6e11326041c0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/dataExtension.js\":\"ad62d36d6e209b6a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/deleteComment.js\":\"d7d9b384ac15cca7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/highlights.js\":\"a3de6566680df8fa\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/index.js\":\"90179f33ef0e2dc2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/linkedCommentsPill.js\":\"7c79ee1305306e88\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/margin.js\":\"16eb2cda27faf3d1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/marginAnchorLinks.js\":\"97f2fc5fab1bb107\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/marginSchema.js\":\"7a58735364bfd499\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/newComment.js\":\"6c92f3794cb001a7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/ownThreadPicker.js\":\"68ec2cd1a387289e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/placement.js\":\"4f43a340aa2b9332\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/queries.js\":\"9a79f85ef5aef02c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/quotePosition.js\":\"2effea746d840f29\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/quotedIn.js\":\"6d975ec4504c909b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/quotedRange.js\":\"f37a2400c7a872f2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/rangeRefs.js\":\"2661969c6b30ff3b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/readHighlights.js\":\"40a7706aed122d0a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/readSelection.js\":\"19932adf8d90db54\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/readSelectionUi.js\":\"0c18c289d5207dde\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/reanchor.js\":\"132f598281f36f04\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/schema.js\":\"f50aa749b8213446\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/scope.js\":\"406eaf43224fa71d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/scopeThreads.js\":\"77c2624464969a60\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/splitRetarget.js\":\"5084797a2a47a60d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/suggestionCard.js\":\"aa5dc9efeba12d83\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/suggestions.js\":\"91f7b31b47587a07\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/summaries.js\":\"fb48de6ccb3e8768\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/summaryBatch.js\":\"725f15cf8def5efd\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/surface.js\":\"4feaaec98e9585d9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/threadNavigation.js\":\"c3e72b4c95f32bd7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/threads.js\":\"fc7a1ecf6b80bc19\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/ui.js\":\"bec3e19588b1bf79\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/uiStore.js\":\"cae00968d59a1d1e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/app-intents/appIntents.js\":\"45bf5b7868ea3d47\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/app-intents/index.js\":\"84e90125679625f0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/app-update-prompt/index.js\":\"81e47f0a22909b2b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/app-update-prompt/status.js\":\"2c1b6443923aa671\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"bb119544682a4b89\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/MediaBlockRenderer.js\":\"a4720b1e9c7b426b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/MediaDownLaneReplicator.js\":\"67cc1b0909882801\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/MediaUploadReconciler.js\":\"c2f1a5d373962ebe\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/assetDownLane.js\":\"69c890a386c50a0f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/assetResolver.js\":\"38c4f39103ce66f3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/assetUpload.js\":\"2b9b5472d352a343\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/attachmentCleanerIO.js\":\"a2afe3409e839d7e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/audit/supabaseAuditIO.js\":\"c2eba7197152a953\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/blobStore.js\":\"befb4ad087c2e6ba\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/browserMedia.js\":\"c0f0b566b63cdd7c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/byteStore.js\":\"c95387398530cd82\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/cleanerIO.js\":\"25ba36868a6d50ed\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/cleanupAttachments.js\":\"3f4c688471ab986e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/dataExtension.js\":\"48449a98b84bd0ff\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/downLane.js\":\"782e019a2abb7a31\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/index.js\":\"0226c0a744c2613f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/insertImageContribution.js\":\"b5e2b1305efae9bd\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/laneArming.js\":\"243b350de7e2e730\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/laneLock.js\":\"d954b3ed8fbd9624\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/mediaBlock.js\":\"993fd05a875e7a7e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/mediaCapture.js\":\"974290c52aaa5336\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/mediaLanes.js\":\"7c825b19a8af3cbc\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/mediaViewers.js\":\"847a4538656a9b45\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/mediaViewersFacet.js\":\"a82ba9798a1068af\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/pasteCapture.js\":\"b867f103732a875f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/resolver.js\":\"470102a0300aeda0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/retryUploadsAction.js\":\"0789d8c2b67af38f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/storagePaths.js\":\"427ff78282e7ac9c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/uploadDrain.js\":\"604190c89d7dff6a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/uploadLaneStatus.js\":\"62ec2167bc84d5c0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/uploadReconcile.js\":\"961a5c49c4673ffd\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/uploadRecovery.js\":\"8af04c31fc8a0b85\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/uploadStore.js\":\"d2c87afdd4a30a37\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/useAssetObjectUrl.js\":\"ea670e14691fd559\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"4ae71a212e1641b9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks-view/BacklinksViewSection.js\":\"395010052d1b4f5a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks-view/facet.js\":\"f160ef709bf23f7a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks-view/index.js\":\"3d2bea5f9ca9fe5d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks-view/prop.js\":\"31f8dfc1e0c4111e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/BacklinkFilters.js\":\"ffef6a5eb71c0c1d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"8735225225250a2c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/BlockEntry.js\":\"c5ea87ac24b4ad2d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/LinkedReferences.js\":\"05f86c52fcdbabb7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"98b5d9c66e6ed5d7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/dailyNoteDefaults.js\":\"3bb8e5d6c8f5914a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/dataExtension.js\":\"450ff70da6867de7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/edgeExclusions.js\":\"d9d38df31615242f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/filterProperty.js\":\"da3de7a6a857d12c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/index.js\":\"63c12c561f8fd66e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"e46138ded0f0b0f3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/inline-counts/applies.js\":\"6a6b2c8ea2ba246f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/inline-counts/countQuery.js\":\"7b490e7aa9c2c9f0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/inline-counts/expansionStore.js\":\"473a482b55d92b36\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/inline-counts/index.js\":\"513d194b3cf1e2ac\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"437e7e87fd25cf22\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/presentationInvalidation.js\":\"a07a6773f029ee9b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/propertyEditorOverride.js\":\"7b16eccf84b33d11\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/propertyFilter.js\":\"3fce98403e1430d8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/query.js\":\"7376a575d1c04f68\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/resolveFilter.js\":\"a54e17dd41040c64\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/sourceBatch.js\":\"683f49be1f3dc17d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/sources.js\":\"d8c518c8bd850258\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/useBacklinks.js\":\"4fd0f81da57d3da1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"054ebba52d2d1b8a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/birthday/BirthdayCelebration.js\":\"099bfba2b8b43293\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/birthday/BirthdayOverlay.js\":\"b0fc2167662937b8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/birthday/gate.js\":\"4f88dc9b8260587e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/birthday/index.js\":\"1c5feefded8ed9e9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/birthday/wolfTheme.js\":\"f1d05145ae5a238f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-drag/BlockDragLayer.js\":\"8efee7f2494fab9f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-drag/dragController.js\":\"891546255276f188\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-drag/dropTarget.js\":\"aa0fd553b8d9ed79\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-drag/index.js\":\"979c23601de44e6f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-drag/projection.js\":\"16cca71330261f23\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-info/BlockMetaCard.js\":\"14570f0fe53e4df8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-info/index.js\":\"45429353b1a929d8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-tagging/AddTagDialog.js\":\"5427be65db2794c3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"96f343319ec23398\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-tagging/TagNameIssueHint.js\":\"8e7a4b75d19a1633\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-tagging/addTagAction.js\":\"92190809d3958df8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-tagging/appendTag.js\":\"e17212e67b8d0a78\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-tagging/config.js\":\"ab170cf4aea574ba\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-tagging/dataExtension.js\":\"947c883d468e80df\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-tagging/index.js\":\"59b73ad278ab02d0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-tagging/propertyEditorOverride.js\":\"4b472a36963a9f35\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/breadcrumbs/BreadcrumbList.js\":\"6fe5cfaf8e840b5d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"7d0551e66a5a5745\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/breadcrumbs/Breadcrumbs.js\":\"1020f5f6010f0d0e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"f8a70e0fc2754d50\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"49a70d2b8f0a52a0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/breadcrumbs/index.js\":\"62e2ec064f1ba660\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"faf59f5b208ba9e7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/character-counter/CharacterCountItem.js\":\"accb868a681b5e0f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/character-counter/ProfilePropertyEditor.js\":\"5a7b0f00304fa768\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/character-counter/actions.js\":\"3376d0521b5ceb6e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/character-counter/blockType.js\":\"c5a9ad658037198b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/character-counter/charCount.js\":\"215cd571e426a3dc\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/character-counter/dataExtension.js\":\"664089eff6bc481c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/character-counter/index.js\":\"5c365af808b516fa\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/character-counter/profiles.js\":\"b70f2b2ff5196879\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/character-counter/properties.js\":\"a76cc182fde168e9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/character-counter/subtree.js\":\"22637f49df1796d3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/character-counter/textCounts.js\":\"26a67d2dc5e80b67\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/colemak-keybindings/index.js\":\"12699ff4101cb511\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/command-palette/CommandPalette.js\":\"06e8accc59e52180\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/command-palette/HeaderItem.js\":\"eb86cfac157bbf0a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/command-palette/context.js\":\"c5ba765b7e1bc367\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/command-palette/index.js\":\"77a91436eb7c75c4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/command-palette/selection.js\":\"960dd28f7f0da4c7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/command-palette/toggleStore.js\":\"801cd50970c168dc\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/command-palette/useCommandPaletteActions.js\":\"9c62fa0200615d9c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/contributors/ContributorBadges.js\":\"b644809050470b92\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/contributors/ProfilePicture.js\":\"81e55a1bd5010ef8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/contributors/author.js\":\"c602ea0f4565c069\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/contributors/codeMirrorExtensions.js\":\"0481546853d8115e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/contributors/dataExtension.js\":\"8423a2bbc7b059b2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/contributors/index.js\":\"8f74405c0c368703\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/contributors/mentionAutocomplete.js\":\"39e380f0d7c67ff3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/contributors/processor.js\":\"98cf795f1768de6c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/contributors/profiles.js\":\"3dbbd3f1ec27fc6d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/contributors/queries.js\":\"fbbc7c66211b984b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/contributors/schema.js\":\"3504a4dc57935aa1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/contributors/useCommentAuthor.js\":\"d24ffc32c9f03dc7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"616b6703d6a268ab\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/cursor-follows-scroll/followOrigin.js\":\"9583f060e086dff9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/cursor-follows-scroll/index.js\":\"4fc1d657008117ee\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"3258c00ca9c61767\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"06cb81c0bb56a366\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/CalendarGrid.js\":\"4a82ca54c630acf1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/DailyNotePicker.js\":\"6d60f56b72298c2e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"1e9ea193d3ed3a1b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/DateNavDecorator.js\":\"19fee1a528f396f0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/DateScrubOverlay.js\":\"cf75738e9bbb895f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/DayPropertyControl.js\":\"a90b3d0f9d984131\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/DayValueReferenceControl.js\":\"3d765a02bc21dff4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/HeaderItem.js\":\"6ed477a49de8e377\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/ReschedulePicker.js\":\"9cd59e128f8cd455\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/SpreadDatesDialog.js\":\"970630617e1ad213\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/actions.js\":\"dd5e70fc23a3b710\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/blockDateAdapter.js\":\"63c4cd029c83285e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/calendar.js\":\"334541292bc83377\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/dailyNotes.js\":\"62c47c0ec94ccac5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/dataExtension.js\":\"2251149dcaeeab45\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/dateScrubActions.js\":\"54c8f1204488e3f0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/dateScrubGesture.js\":\"99416923a7223ec9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/dateScrubGestureActions.js\":\"505fc34c43ef4bc7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/dateScrubRecognizer.js\":\"25c0e0b382c21c35\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/dayProperty.js\":\"e81a95ddc577a182\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"cae1fb85bd7252f2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/deletionGuard.js\":\"bc0eb3e818d3160b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/dueQuery.js\":\"0158b8e8ff45dd2b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/index.js\":\"25d878dc8a831661\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/landing.js\":\"d2e3823f5965a7a5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/localSchema.js\":\"0df00d736573a038\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/referenceDateAdapter.js\":\"031777861e43c591\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/rescheduleAction.js\":\"c8ac7bd941286531\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/schema.js\":\"39f26951de42696d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/spreadBlockDates.js\":\"665789a19c410d43\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/spreadDatesAction.js\":\"7c4b12353064e966\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/today.js\":\"c174453c0cbb6ac2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"7d5834e2441ff4d4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"e560c394afae56ac\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/data-integrity/audit.js\":\"72c7749aa64475bc\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/data-integrity/auditAction.js\":\"134444f593fa6f4a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/data-integrity/auditRanges.js\":\"fb78b7a7931f1cb0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/data-integrity/diagnosticsSource.js\":\"74aa3b7b65bb77d6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/data-integrity/divergenceScan.js\":\"c40f2beda708a5bc\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/data-integrity/index.js\":\"9c03d36b18c6b260\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/data-integrity/propertyChildrenChecks.js\":\"5f933cc36686a4a3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/data-integrity/referencesMirror.js\":\"d4077384935a3eb6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/data-integrity/rowJson.js\":\"46116b7f9918eb6d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/data-integrity/schedule.js\":\"1ecb9a8670c69737\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/data-integrity/store.js\":\"953203e1792c3a4d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-maintenance/action.js\":\"21bf3e17901e4537\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-maintenance/index.js\":\"45b2e68b9e65d1f4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-maintenance/plugin.js\":\"42f1b1ad8141ea18\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"26e2d15cc978eb43\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-mirror/actions.js\":\"ef3cdcc5e81720a1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-mirror/changeMarker.js\":\"12b3ac812e365019\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-mirror/diagnostics.js\":\"03fa515ec9b8d761\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-mirror/fileSystemAccess.js\":\"6a1bb4a72e32e437\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-mirror/filenames.js\":\"871eb0b470883813\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-mirror/index.js\":\"6ddab1758dbe2bbd\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-mirror/mirror.js\":\"00601bebf964387d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-mirror/runLock.js\":\"a4c0cfac7974dd6b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-mirror/runtimeHealth.js\":\"42557199877af875\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-mirror/schedule.js\":\"250a3eab18129da3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-mirror/store.js\":\"e337a543195c2036\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/default-themes/index.js\":\"2583c23d04b84ae0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/default-themes/themes.js\":\"0e3f19b9765e06a8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/diagnostics/facet.js\":\"4dc4994cae7c049c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/diagnostics/useDiagnostics.js\":\"adb29b2607f9a72b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extension-prompts/dismissals.js\":\"ebe49a00af5d6809\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extension-prompts/index.js\":\"de13885b755cdbea\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extension-prompts/status.js\":\"64d2fdac49c1bb72\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extension-prompts/store.js\":\"5fd66f3555338bfa\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"e49d2bd78c1afde7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extensions-settings/ExtensionsSettings.js\":\"87a9917703a9ae29\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extensions-settings/actions.js\":\"ed5321f6672347b8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extensions-settings/config.js\":\"419e4d72840f41e9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extensions-settings/dataExtension.js\":\"1f37e24ebd7fa3fe\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extensions-settings/effect.js\":\"2118c21e9d6c028f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extensions-settings/index.js\":\"2947e8f360f95899\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extensions-settings/propertyEditorOverride.js\":\"ef084b613699546b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extensions-settings/useToggleTree.js\":\"2585bc7f31a8f9bb\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extract-type/ExtractTypeDialog.js\":\"8dd948f109d728bc\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"a843274cb9af7cb1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extract-type/PropertyShapePicker.js\":\"bb4b732215fb7508\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extract-type/action.js\":\"6980ce062241e358\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extract-type/index.js\":\"ce2e91875564ae58\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/find-replace/FindReplaceDialog.js\":\"dd386bf5011c2412\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/find-replace/HeaderItem.js\":\"315c6c1a820a25e7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/find-replace/dataExtension.js\":\"e63e07de4a91b6ff\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/find-replace/index.js\":\"427bec289a6d7d73\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/find-replace/search.js\":\"cacdf3f31350753a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/find-replace/toggleStore.js\":\"e8b0d076036076df\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/LocationPropertyEditor.js\":\"0f33a92d2f8b5b44\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/MapView.js\":\"1624cd0c32d56f21\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/blockTypes.js\":\"3240959287142bd7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/codeMirrorExtensions.js\":\"22a4f772ad09cd25\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/createOrFindPlace.js\":\"3a5b46d92f30ca21\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/currentLocation.js\":\"cac7dd5481de35a4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/dataExtension.js\":\"db726cd641d080e2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/geoContentDecorator.js\":\"8941c6fdfc71a94f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/googlePlacesClient.js\":\"0804132cd63c0663\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/index.js\":\"9a7742cf489adb62\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/locationsPage.js\":\"98b6c2c5c5e45931\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/mapViewport.js\":\"95f47fed10d788f0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/pickCurrentLocation.js\":\"8378bb905bfa4c22\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/placeAutocomplete.js\":\"79124c388d86b815\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/placeNameCollision.js\":\"22fa6ff629c1bcdc\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/properties.js\":\"72a348e23f0cef41\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/propertyEditorOverrides.js\":\"61a5a8ee89a7b29a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/query.js\":\"3313997652ac3a14\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/usePlaceSearch.js\":\"bf5ad0e691c560ee\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"60bf3fdcbe13233b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"5238cce09d64dcff\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"c84f49c9cd791074\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/config.js\":\"4a927c2fbca09c32\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/dataExtension.js\":\"0739e553bf36e06a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/facet.js\":\"6ad2c0f60e6eecb7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/grouping.js\":\"b6958166619e9bc0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/index.js\":\"fa08ca826d68699b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"d782323ef5d593a9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/query.js\":\"e5c7ca1c7dafb90a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/resolveConfig.js\":\"5c9d1f83759d66d3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"89af4a587d6ac5c1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"07db38f2c1acc79b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/HtmlDocumentContent.js\":\"f4d50dc7050a4580\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/HtmlFrame.js\":\"d2295b04ab4dafb4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/actions.js\":\"a33fb4ae4bd603f5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/blockType.js\":\"d6b9db0c71ce5f56\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/confirmRunScripts.js\":\"6799b10d114e5bf9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/dataExtension.js\":\"49702697e5150087\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/frameAnnotations.js\":\"ae920583ec26472a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/frameDocument.js\":\"7af5051b2900ea0f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/frameTheme.js\":\"70e2ca01d0b2aaf0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/index.js\":\"e3f3db12f3c0167a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/scriptConsent.js\":\"b8ad55526849163f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/sourceMap.js\":\"df3ca78ab50a6634\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/useDocumentScripts.js\":\"b61c8b7b48dc8c68\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/interaction-metrics/index.js\":\"296e951eadb639a2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/interaction-metrics/record.js\":\"36b04ee4f22460bb\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/interaction-metrics/recordStore.js\":\"ff869d1eaf4571d3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/interaction-metrics/responsiveness.js\":\"3caa6a3e98579607\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/interaction-metrics/schedule.js\":\"18d835af6e86c4bd\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/interaction-metrics/sessionContext.js\":\"5b165260a70fd093\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"5750ec73641b5cdf\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"279038aac8b916ee\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/keybindings-settings/actions.js\":\"c2cd1dbad0346ba2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/keybindings-settings/config.js\":\"3c62c52a61053838\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/keybindings-settings/dataExtension.js\":\"071e5d675745e2dd\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/keybindings-settings/effect.js\":\"997c3b7107dce2c8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/keybindings-settings/index.js\":\"1bcd47abb7ed16af\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/keybindings-settings/keyCapture.js\":\"be2c9111e0e55ae3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/keybindings-settings/overrideStore.js\":\"c076c8ef166c912a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"24caa215cf8817da\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/left-sidebar/HeaderItem.js\":\"b7ff492066070b6b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/left-sidebar/LeftSidebar.js\":\"bc93010b72dd9ebd\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/left-sidebar/actions.js\":\"2bd18c625d329fc5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/left-sidebar/facet.js\":\"df41a1a2f4902310\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/left-sidebar/index.js\":\"9a44c04a47c23c5f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/left-sidebar/shortcuts.js\":\"37484bf46046e118\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/left-sidebar/toggleStore.js\":\"647a48fb128e0879\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/merge-blocks/MergePicker.js\":\"e7193570dffbd046\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/merge-blocks/index.js\":\"d0f282773de993ee\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/merge-blocks/mergeAction.js\":\"a908fa1367ea644b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/merge-blocks/strategy.js\":\"e7c81689844a0c3d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/mobile-bottom-nav/Button.js\":\"732c76a79af1bf1c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"20cdc5d8ca740d60\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/mobile-bottom-nav/defaultItems.js\":\"adcdf429114d2fa7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/mobile-bottom-nav/facet.js\":\"30013fac39d0330b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/mobile-bottom-nav/index.js\":\"0004c197a8df900a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"9ed54e835f347cd4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/mobile-keyboard-toolbar/actions.js\":\"792cdfb8543b581f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"f4886af3c87db4b2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/mobile-keyboard-toolbar/facet.js\":\"6666bd7d161262af\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/mobile-keyboard-toolbar/index.js\":\"6b8dc7001c24b8fe\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/move-blocks/MoveDestinationPicker.js\":\"a1d2a20cbb18fbed\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/move-blocks/blockSubtreeMembership.js\":\"f751f7c3f2de9472\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/move-blocks/contextMenuItem.js\":\"05686cfe966b9dd5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/move-blocks/index.js\":\"d6ed9f24d3e3bd76\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/move-blocks/moveAction.js\":\"3d27d5d90d7e9bdf\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/move-blocks/moveBlocks.js\":\"a0ec0b1b427781c5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/move-blocks/selectionAfterMove.js\":\"de8b56636818c81c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/onboarding/TutorialBanner.js\":\"b2eba89d6c61ee08\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/onboarding/action.js\":\"239e2b1cd4def1ed\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/onboarding/bannerDismissal.js\":\"6749c84f65b8f10a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/onboarding/documents/cheatSheet.js\":\"b10c1691b35efee8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/onboarding/index.js\":\"82b93ae68779ef66\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/onboarding/keys.js\":\"d3dd584cc113ca1a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/onboarding/landing.js\":\"6f89c1f5e7247f02\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/onboarding/outline.js\":\"4bbf77e8c594f5d0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/onboarding/seed.js\":\"d7901cf8b079e09e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/perf-monitor/PerfTrendDialog.js\":\"7da20c97e5ce5a59\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/perf-monitor/analyze.js\":\"53f5cd016758ad67\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/perf-monitor/diagnosticsSource.js\":\"430f7bf0f4bf601a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/perf-monitor/index.js\":\"7815c1fd71fb2e46\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/perf-monitor/load.js\":\"d25ad9fe52663905\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/perf-monitor/monitorRun.js\":\"d50e4f9d2275b150\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/perf-monitor/schedule.js\":\"f096846076fcf9de\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/perf-monitor/series.js\":\"93cac2c957b855a2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/perf-monitor/store.js\":\"67a5e1c9e9a6c342\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/perf-monitor/trendAction.js\":\"01519fd92a4af91b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/perf-monitor/verdict.js\":\"25b39e7f5f453a4b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/plain-outliner/clickToEditAction.js\":\"ece07916024599d4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/plain-outliner/index.js\":\"b65d97b3c77060b1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/plain-outliner/interactions.js\":\"dfa3da152a3db05a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"14da49497156e25e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/properties-migration/MigrationGate.js\":\"371737516ae37fe2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/properties-migration/MigrationGateDialog.js\":\"943b6c9653a41a3f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/properties-migration/action.js\":\"c9c4040cb6354770\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/properties-migration/index.js\":\"b92955cc18beffdb\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/properties-migration/localRunMessage.js\":\"7921277006acdd30\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/properties-migration/plugin.js\":\"e5f410b64e9ef14b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/properties-migration/progressReport.js\":\"e34a8c67fa202c88\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/properties-migration/sweepProgress.js\":\"17c8acded7213a0a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/property-rows/FieldRowRenderer.js\":\"f3ef39bdd45888c4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/property-rows/ValueRowRenderer.js\":\"a95ea3d323864448\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/property-rows/actions.js\":\"13b2a5b150d8b2a3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/property-rows/autocomplete.js\":\"b6e0e3d9881f365c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/property-rows/fieldRow.js\":\"ecd7df03ddd70eac\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/property-rows/index.js\":\"f47ac330a76d3819\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/property-rows/referenceWarning.js\":\"70ef16f24f25cec7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/property-rows/valueAutocomplete.js\":\"5246e743343f12a6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/property-rows/valueSchema.js\":\"b89da453673cf54d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/quick-find/HeaderItem.js\":\"7f09e0c55ceb68aa\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/quick-find/QuickFind.js\":\"8b1c079e854faa64\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/quick-find/index.js\":\"7028f5b56971ec9f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/quick-find/recents.js\":\"f9509cbb70e13699\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/quick-find/resultItems.js\":\"2237a13587538414\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/quick-find/selection.js\":\"3c822160358b2163\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/quick-find/toggleStore.js\":\"2fd4a65bc65e8ed1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/recents/HeaderItem.js\":\"2010ee4560faf4dd\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/recents/RecentsPageBlockRenderer.js\":\"797a3d55ea54bf21\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/recents/grouping.js\":\"1571673b4abd8644\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/recents/index.js\":\"928301bec5f0a6d9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/recents/target.js\":\"0c0e3caf7336e719\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/codeMirrorExtensions.js\":\"b99c94098084cb40\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/contentPrefill.js\":\"27d55e7c97360696\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/dataExtension.js\":\"0f5b8b6eae074c0c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/index.js\":\"b7044efc0a379e08\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"2918529d5b2d99b4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/invalidation.js\":\"bd16cc0b720d3faf\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/localSchema.js\":\"82fb7483b7b1db88\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/markdown/blockrefs/index.js\":\"a12d199ab519cc49\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"d3ecf968fb6eda8f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/markdown/index.js\":\"ff7a26478352fed0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/markdown/referenceNode.js\":\"ba94f43b4ba9c46c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/markdown/remark-reference-occurrences.js\":\"bd724b332c6eb916\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"bde6279f043dff7c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/markdown/wikilinks/index.js\":\"190939a99363f4ca\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"072a1e4327ef3254\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"79387df05c35afb6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/mergeRetargetProcessor.js\":\"cd26c532585df9b3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/parseFence.js\":\"dc52921f903ac841\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/referenceParser.js\":\"72143749e3b3f5e8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/referenceProjection.js\":\"043487fec99196e7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/referencesProcessor.js\":\"e7f3ac6bb33e4c24\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/renameProcessor.js\":\"fa7b3b54d56d010c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/spanReplacement.js\":\"b1aa021c2deb7192\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/rich-paste/htmlToOutline.js\":\"d3022fee211213f6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/rich-paste/index.js\":\"59de0cfa0faac0da\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/rich-paste/normalizeClipboardDom.js\":\"33bc7ba12a66c127\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/rich-paste/pasteDecision.js\":\"b08663b7871e6d95\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/action.js\":\"8bb4db7b83c66dff\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/blockIds.js\":\"f443993a5a14c23b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/content.js\":\"a290496a81d87b1a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/effect.js\":\"31cb074d38bb434c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/ids.js\":\"b561ff26042286fb\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/import.js\":\"3f9c2b882380c091\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/index.js\":\"0d41fe4ab4c5bd40\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/plan.js\":\"fc02a51e65f7ae62\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/plugin.js\":\"e84265ed286a210b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/promotion.js\":\"a2f93bc84fa71937\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/properties.js\":\"215bb09133637341\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/references.js\":\"a646bbb15eebd537\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/report.js\":\"3d8f281d87f34201\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/roamMemo.js\":\"d5d6b4694869b5c2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/runtime.js\":\"5d382649f1c363a5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/schemaReconciliation.js\":\"38c568dc4f9eee31\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/srsMarkers.js\":\"b96b6c967973ac8d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/todo.js\":\"a741524727927e6a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/typeCandidates.js\":\"024491554cb4ea7b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/types.js\":\"cae022e73dc099e5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/search-health/index.js\":\"b484f7eee98eef4c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/search-health/store.js\":\"dbe14aacd2dc4f46\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/shortcut-help/HeaderItem.js\":\"72d0a581395d144a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"31ce51e8b2ba9668\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/shortcut-help/index.js\":\"27d7f0712e296c75\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/shortcut-help/model.js\":\"565746dab0a3ca54\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/shortcut-help/toggleStore.js\":\"a1789c52a49fc1af\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/shortcut-help/useKeyInspector.js\":\"1d0f753f30da0c2b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"457b8584ce29a751\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/spatial-navigation/ShellDecorator.js\":\"5e0980b3e2663a6e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/spatial-navigation/actions.js\":\"eba9f1f1289a6f4c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/spatial-navigation/exclusionsFacet.js\":\"3c9873aef990441c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/spatial-navigation/index.js\":\"fc88a81c86898ca2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/spatial-navigation/shell.js\":\"9e74744b529ebaed\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/spatial-navigation/surface.js\":\"3a5cd603724edeb6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/spatial-navigation/walker.js\":\"573d548e2771cb2e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-rescheduling/RescheduleToast.js\":\"c39f82f093190de5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-rescheduling/dataExtension.js\":\"419ad2b4d6eb13bc\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-rescheduling/index.js\":\"80f26d8c33c2df63\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-rescheduling/indicator.js\":\"2f8163f45f69aeb5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-rescheduling/moveSrsState.js\":\"6be4c60cf5cd8c21\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"f3a3899ed7c38a86\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-rescheduling/scheduler.js\":\"fbb593ca17bc4426\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-rescheduling/schema.js\":\"37a5ff432e4a88a5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"4f32b5da36c206ec\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-rescheduling/srsClipboard.js\":\"07ee0555f8f3f15e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"651731d4f51ac284\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/DailyNoteReviewHint.js\":\"0c3f2c77f8abb874\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/DeckPicker.js\":\"f0ccff34326e826b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/ReviewControls.js\":\"6d2946c2e7664c7f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/ReviewDeckRenderer.js\":\"b721720ad513b21d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/ReviewSession.js\":\"06f5979e22ebcdf7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/actions.js\":\"bf142e2a916d8a52\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/archive.js\":\"d40b1df495972cb0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/dataExtension.js\":\"692c4dbcd68c669a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/deck.js\":\"2aa1673d137b4efa\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/dueQuery.js\":\"5f12323310f35933\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/gradeDecision.js\":\"c9eaa5da355d86c4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/index.js\":\"4a464a008d05513f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/keyHints.js\":\"7f0f55163ca24eb6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/reviewCardLayout.js\":\"88ad455c8d346ddc\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/reviewProgress.js\":\"382a62172914e15b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/schema.js\":\"84b003e1335e31ab\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/useDueCards.js\":\"c8768c3160d9bd10\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/startup-metrics/index.js\":\"35acd72a076b0540\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/startup-metrics/record.js\":\"9f47c45235376bba\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/storage-persistence/index.js\":\"6b6b73081c7f4d60\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/storage-persistence/persistenceStatus.js\":\"614f7073e54fccc5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/storage-persistence/requestAction.js\":\"e9ad1b65266a824b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/supertags/TypeChipsDecorator.js\":\"3cc52fb4ab13f029\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/supertags/codeMirrorExtensions.js\":\"e8194c4ab30a1165\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/supertags/index.js\":\"5eff55839314d35d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/supertags/typeAutocomplete.js\":\"ff4014dc53eb7ba2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"f71cfa312c8c7683\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/swipe-quick-actions/actions.js\":\"fa1b766f22b9489b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/swipe-quick-actions/anchor.js\":\"f864c9b02a697444\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/swipe-quick-actions/events.js\":\"ac70a9edd4768a43\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/swipe-quick-actions/gestureActions.js\":\"f16c8a3b8c8d07dc\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/swipe-quick-actions/index.js\":\"dda0547fa6ea2cc1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"59bbe72954245a00\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/sync-metrics/collect.js\":\"217d741f6954fc77\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/sync-metrics/index.js\":\"0069b2df40e3443a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/sync-metrics/record.js\":\"e17efd9fbfe7a0b4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/system-status/RejectionDialog.js\":\"8a7ec2a58f4eff95\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/system-status/SystemStatusHeaderItem.js\":\"0a271a74a4b56283\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/system-status/index.js\":\"f0f6bc7c95ece306\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/system-status/model.js\":\"41c2691289a277d3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/system-status/queueCounts.js\":\"f1bb75d1e75c7d79\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/system-status/rejectedHelpers.js\":\"e1972d24c1b8df51\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/system-status/rematerializeAction.js\":\"a9b3214ddec54342\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/system-status/useHysteresis.js\":\"662218527490e4d3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/ColumnHeaders.js\":\"5586db337ccb58d8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/QueryUi.js\":\"3583d1d5c030eb58\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/TableLayout.js\":\"d86c12f81620862c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/actions.js\":\"c6755f0db1f2e073\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/cellEdits.js\":\"8bf7443c0443226f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/childrenViews.js\":\"e6f6a52daaa699ad\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/columns.js\":\"cf1f47d0987ffa48\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/controller.js\":\"f3529b771c5bbfd1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/convert.js\":\"691370563d3dc862\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/dataExtension.js\":\"1a55124cad7eff21\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/index.js\":\"c4b6c72bfc261c0e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/keys.js\":\"3e6f087d2401a7f7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/model.js\":\"3173568342e609ea\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/query/QueryText.js\":\"75004bb40ef20df7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/query/backfill.js\":\"cd26e4a4c4644207\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/query/completion.js\":\"8d3cdb2b20342b43\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/query/format.js\":\"03d74ae46f8b87c4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/query/parse.js\":\"0a8a8058121681af\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/query/queryValue.js\":\"df2e616cb167501c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/query/registrations.js\":\"07c8761660c77b9e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/query/source.js\":\"4d5c3eba0cb21292\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/registry.js\":\"469f1e0ca247a43c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/rowGutter.js\":\"b3cb487ad5cf3618\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/rowVerbs.js\":\"3030dd5c0b223e01\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/schema.js\":\"dc861ad047eab07b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/sort.js\":\"7e5b4a98ef9b4656\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/theme-toggle/effect.js\":\"8caa521747351798\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/theme-toggle/index.js\":\"9c6091e1aefddb54\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/theme-toggle/theme.js\":\"e40cba978e57c775\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/todo/actions.js\":\"1e2f0311ec3e37bb\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/todo/dataExtension.js\":\"7e1e130200a342f9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/todo/index.js\":\"0c2119973529f563\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/todo/schema.js\":\"61181bcaed9e99c4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/touch-selection/TouchSelectionLayer.js\":\"ec4b4bc29e09045a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/touch-selection/actions.js\":\"24274e846dc6ed7b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/touch-selection/defaultItems.js\":\"b3e1ff69c53baa7f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/touch-selection/facet.js\":\"ce57052a44dc065a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/touch-selection/holdRecognizer.js\":\"25fa2136ae009c8a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/touch-selection/index.js\":\"73059b6a20285a2c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/update-indicator/UpdateIndicator.js\":\"c50569a571364145\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/update-indicator/index.js\":\"6ef1eacdb1093d3c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/update-indicator/loadTimes.js\":\"606e9568990a8b27\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/video-player/VideoNotesRenderer.js\":\"64253511e244bc5a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/video-player/VideoPlayerRenderer.js\":\"4e0b1bb1f2178392\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/video-player/VideoTimeStamp.js\":\"273adbd887eb17ec\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/video-player/actions.js\":\"0386f13b4e67c790\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/video-player/index.js\":\"da100fd12c4acb96\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/video-player/markdown.js\":\"c833ee01fb976f4b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/video-player/notes.js\":\"245b3135ba28ae12\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/video-player/registry.js\":\"d66db2287279b34c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/video-player/remark-timestamps.js\":\"0248b0dfedf0f34f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/video-player/view.js\":\"20c2d75d87232266\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/vim-link-hints/LinkHints.js\":\"6a93ce14fbe61091\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/vim-link-hints/index.js\":\"22bc38422c0b138c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/vim-link-hints/model.js\":\"f7280614bcb624d9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/vim-link-hints/settings.js\":\"d96cb04bb4de4fbc\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/vim-normal-mode/actions.js\":\"ce4db87739275b8b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/vim-normal-mode/index.js\":\"2b54f48e404ab5a1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/vim-normal-mode/interactions.js\":\"f70fe7e4f0e3c9a2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/workspace-header/index.js\":\"c5e39184bf3ad49d\",\"/knowledge-medium/pr-preview/pr-1928/src/registerServiceWorker.js\":\"9e1ec38571e8129a\",\"/knowledge-medium/pr-preview/pr-1928/src/requestPersistentStorage.js\":\"e2f28a42c6d2c916\",\"/knowledge-medium/pr-preview/pr-1928/src/services/authRequestDeadline.js\":\"79a537894dcc4e01\",\"/knowledge-medium/pr-preview/pr-1928/src/services/authStorage.js\":\"c77a2ded73815a0b\",\"/knowledge-medium/pr-preview/pr-1928/src/services/powersync.js\":\"4fcb5b4e4d7d52ae\",\"/knowledge-medium/pr-preview/pr-1928/src/services/supabase.js\":\"591fa9be7ab3c6c5\",\"/knowledge-medium/pr-preview/pr-1928/src/services/uploadErrorClassifier.js\":\"db47e361a7214b38\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/ActiveContexts.js\":\"3bc373a3de213293\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/HotkeyReconciler.js\":\"16c54108f90146ed\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/WipeLocalDataDialog.js\":\"15c2a654ac55cbab\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/actionDispatch.js\":\"3d74762811dfa91f\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/actionKeyHints.js\":\"e1192cd524235356\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/actionRefItems.js\":\"62979bacb63b3d4d\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/applyKeybindingOverrides.js\":\"072ca8f5fe423d5b\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/blockActions.js\":\"0fe485256829376c\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/blockMergeGesture.js\":\"a1fd9f42c2ca7ef6\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/canonicalizeChord.js\":\"06bddb0f1d6b5329\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/defaultContexts.js\":\"571ee90b4695fc9f\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/defaultShortcuts.js\":\"a64c31e8b30d7b06\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/effectiveActions.js\":\"1d1ebee16273845b\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/formatChord.js\":\"929e764df50a9278\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/gestureAction.js\":\"6c70d5c87d7489be\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/gestureBinding.js\":\"ae734b08b247baa8\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/holdRegistry.js\":\"78b23ed24d834fc3\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/keybindingConflicts.js\":\"7b2da1515a3f261a\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/keybindingOverrides.js\":\"e22d6119bb877706\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/pointerAction.js\":\"1f31d8376054fc60\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/resolve.js\":\"c9230513b6b82ee1\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/runAction.js\":\"e7d3f16d6ddc3f43\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/sequenceMatcher.js\":\"fa18bd36d454c1ac\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/types.js\":\"19e85ee3d8b635f2\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/useActionContext.js\":\"b0999f7f825c655f\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/useActionDiscovery.js\":\"d9c43c3aa4b6af28\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/utils.js\":\"7c0199e74785329a\",\"/knowledge-medium/pr-preview/pr-1928/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1928/src/sw/bootStore.js\":\"b95cb7d678b07f35\",\"/knowledge-medium/pr-preview/pr-1928/src/sw/previewDatabases.js\":\"c07007c28727ad89\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/byteTransform.js\":\"a50a607cb5332866\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/attachmentCleaner.js\":\"15ae18d3fa10069c\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/bundle/attachmentParts.js\":\"27b9ea2a519669f1\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/bundle/bundleParts.js\":\"89c53d11f78b69f8\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/bundle/bundleRecord.js\":\"921af89de2c915e8\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/bundle/manifest.js\":\"a311b0cbeacae4e9\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/bundle/takeBundle.js\":\"d1fc6359c1e5dceb\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/bundle/verifyBundle.js\":\"5c2025d5aaed7ff0\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/cleaningStage.js\":\"bab8f63a22917009\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/conversionKey.js\":\"25d4160f2dec336d\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/conversionServer.js\":\"bdf2d41a5a00d1cb\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/flip.js\":\"e1558f209b9e5b98\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/flipAttempts.js\":\"854505e5126a82fc\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/pages.js\":\"56805e77d3c5cefa\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/preflight.js\":\"0a2cf15e8c515c85\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/reseal.js\":\"e7402b5d70c31b4c\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/runConversion.js\":\"ba3928fb7d51b631\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/runLock.js\":\"938cacba392ea6b7\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/sealing.js\":\"6f4fd31578b25b76\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/sealingStage.js\":\"d85015676a79ee44\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/stage.js\":\"fe43f1b5748787b9\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/verifyReseal.js\":\"2f8cf74ff91f0955\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/aad.js\":\"794d59864d73f54f\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/aead.js\":\"af0a1f2b5f828970\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/base32.js\":\"9c740f9b221fa8fd\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/base64url.js\":\"941d01cfc52a88fb\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/binaryEnvelope.js\":\"00cc6e55644c3274\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/byteAead.js\":\"c5788358282dd284\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/canary.js\":\"4b32fa1dfd2f1ead\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/contentHash.js\":\"25dd4ea234ea0197\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/contentKey.js\":\"5ef26179a50a44c6\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/derivedIdNamespace.js\":\"ff6f5cf8c0da5249\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/envelope.js\":\"476f860aa295fa6a\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/hex.js\":\"89003e528d4a6b0a\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/sha256Hex.js\":\"49c1f20dad402779\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/workspaceKey.js\":\"26b2a45f775c494a\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/keys/conversionState.js\":\"eb59c3a5f177bc81\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/keys/flows/createEncryptedWorkspace.js\":\"671c1d8260e61bd2\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/keys/flows/pastedKey.js\":\"83602a19da83822c\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"84a626e74646b365\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/keys/flows/upgradeWorkspacePin.js\":\"980a8bb3674ad50b\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/keys/keyStore.js\":\"0760bc298cdc9160\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/keys/mintWorkspaceKey.js\":\"c5450331105b3d51\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/keys/modePin.js\":\"9e9ecfcbb60e9dde\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/keys/openWorkspaceKeys.js\":\"76ee25778bb7a939\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/keys/resolveWorkspaceEntry.js\":\"bbbf1fee58a45e6a\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/keys/resolver.js\":\"b0929ff6f3de3116\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/keys/workspaceAccess.js\":\"6387f1a5e3d59f75\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/transform.js\":\"a820002d12a5678c\",\"/knowledge-medium/pr-preview/pr-1928/src/themeBootDefaults.js\":\"8cf2e23749a6ae2e\",\"/knowledge-medium/pr-preview/pr-1928/src/types.js\":\"f9e88075dd38bd11\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/ClientLocalSettings.js\":\"e885973b0030cfc3\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/abortableSleep.js\":\"eaae234b148a9810\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/array.js\":\"a5e8710eb8abb393\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/backlinkAutocomplete.js\":\"ff3a988e779c6885\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/blockCrumbs.js\":\"8d005803cde01fbb\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/blockrefAutocomplete.js\":\"e764fd52d03be372\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/cadencedIdleJob.js\":\"8e3130835cd934b7\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/callbackSet.js\":\"7b06023d89586798\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/clientId.js\":\"d2e73ad47ed44092\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/codemirror.js\":\"85373fd40e03097c\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/codemirrorCompletion.js\":\"3f6f1a402f494913\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/copy.js\":\"bb6177fb28bc9210\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/dailyPage.js\":\"a2c5dba102c99a39\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/dbForensics.js\":\"bdebdd008261503f\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/dbForensicsHooks.js\":\"8f9b3e3e4eb1d3bb\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/deleteBlockThroughUi.js\":\"ff4a82b6b1a6376d\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/dialogs.js\":\"7008ec3f577b9640\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/dom.js\":\"57facd1ef7e3e354\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/downloadBlob.js\":\"5660a22660139845\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/drawnWalk.js\":\"865d6743db199156\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/exportSqliteDb.js\":\"56bdf5d8201e9b3e\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/fileSystemAccess.js\":\"f32cd02f397d0081\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/flipSlide.js\":\"e9b427e6680b7e3b\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/fnv1a.js\":\"a0c0848baa564427\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/formatBytes.js\":\"ec60cc450eed8edd\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/fuzzyRank.js\":\"fbfa75d1c96fdaa7\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/idbKeyedStore.js\":\"17ecc663142e872b\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/idleCallbackPolyfill.js\":\"2fa0fa742a9f93ec\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/keyboardAwareScroll.js\":\"2016bc9e6ea979d4\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/keyboardViewport.js\":\"3bf3bba375ee9a25\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/lastWorkspace.js\":\"95e22665978e853f\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/layoutColumns.js\":\"5e0dc24d5b27ab72\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/layoutSessionDom.js\":\"aa16d7924b3d0b1a\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/layoutSessionId.js\":\"d130bfcbe29739ff\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/linkClickGestures.js\":\"2b94e1aa4cfea5c2\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/linkTargetAutocomplete.js\":\"ab3ac8be8ce46a53\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/localDbCorruption.js\":\"d3936109737ae8c4\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/localDbRecovery.js\":\"f51f300e237bebbd\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/markdownParser.js\":\"f793bb9ce22b364d\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/memoize.js\":\"c2f564213fe0ca51\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/nameFieldCommit.js\":\"8359c117323c7d68\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/nameList.js\":\"400715d0d6c28a8e\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/navigation.js\":\"8dc1b73d4b494c7a\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/omnilinerNamespace.js\":\"b08fe7f65d344791\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/opfsPageScan.js\":\"6c835034e8f08c55\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/panelClearance.js\":\"66071320b022a47a\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/panelHistory.js\":\"851911be144d7052\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/panelLanes.js\":\"34b2d7a9d40d037b\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/panelLayoutProjection.js\":\"2671f56f5b931a6b\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/panelScrollAnchor.js\":\"904ca4b627a10329\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/panelUrlFlags.js\":\"ed3d2b344c050167\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/platform.js\":\"a530a27fad5a9847\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/pluralize.js\":\"00fb92886bcffa24\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/propertyCreation.js\":\"89b03f843dee2de8\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/propertyNavigation.js\":\"4c9fcc69dea7558e\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/propertyValueContext.js\":\"22820afd2be49e33\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/react.js\":\"073cdb6186079df4\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/relativeDate.js\":\"127d3bec764a0e07\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/relativeTime.js\":\"88afc721c1282973\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/renderScope.js\":\"54105e7314b5b1a1\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/resolvedThenable.js\":\"c3ba27be06efe343\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/routing.js\":\"3196932b6eebd4ac\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/safeMode.js\":\"e45d34b4128f1127\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/scheduleIdle.js\":\"90de9fd68892d1a0\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/screenWakeLock.js\":\"124eae6a0183fdae\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/selection.js\":\"2ef18f27d30512a5\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/softKeyboardGrab.js\":\"5b02d000bc40c9fc\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/startupTimeline.js\":\"a88b788c4e91b2b8\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/state.js\":\"7161b678269e8ecc\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/string.js\":\"d779bdcfafb3cc13\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/surfaceZoom.js\":\"0dc3d36877e43e76\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/time.js\":\"029844637c2ababa\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/toast.js\":\"c60031c8c24428f7\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/toggleStore.js\":\"14348097ae245761\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/untilStopped.js\":\"f6aecf289c344816\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/userActivity.js\":\"5fbc0e153343cb2b\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/viewTransition.js\":\"4166ca8378e9109c\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/viewport.js\":\"bc8d877cf6b6c018\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/webLock.js\":\"57dfac9144003e3e\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/workspaceRecovery.js\":\"42f0eba8c2a6cc30\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/workspaceSnapshotStore.js\":\"d49c5e8656734507\",\"/knowledge-medium/pr-preview/pr-1928/src/vendor/react-compiler-runtime.js\":\"7a14baab20749af3\",\"/knowledge-medium/pr-preview/pr-1928/src/vendor/react-dom-client.js\":\"d70f62c13cabbeb5\",\"/knowledge-medium/pr-preview/pr-1928/src/vendor/react-dom-server-edge.js\":\"b4286eeca8ba1395\",\"/knowledge-medium/pr-preview/pr-1928/src/vendor/react-dom-server.js\":\"f335a407732f19cb\",\"/knowledge-medium/pr-preview/pr-1928/src/vendor/react-dom-static-edge.js\":\"08f81a786544601a\",\"/knowledge-medium/pr-preview/pr-1928/src/vendor/react-dom-static.js\":\"f9a6231ebdb66b20\",\"/knowledge-medium/pr-preview/pr-1928/src/vendor/react-dom-test-utils.js\":\"8d174c57bf9c7cb6\",\"/knowledge-medium/pr-preview/pr-1928/src/vendor/react-dom.js\":\"c166547dd049814b\",\"/knowledge-medium/pr-preview/pr-1928/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1928/src/vendor/react-jsx-runtime.js\":\"99e4731a3bacd090\",\"/knowledge-medium/pr-preview/pr-1928/src/vendor/react.js\":\"bd9c8141d0435ab9\",\"/knowledge-medium/pr-preview/pr-1928/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1928/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1928/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

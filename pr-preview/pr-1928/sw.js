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
		buildId: "f19c703da295-23cc81d3",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1928/\":\"94203c373aaa9fcf\",\"/knowledge-medium/pr-preview/pr-1928/index.html\":\"94203c373aaa9fcf\",\"/knowledge-medium/pr-preview/pr-1928/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1928/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1928/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1928/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1928/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1928/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1928/app.css\":\"636abd7c6bcf3d23\",\"/knowledge-medium/pr-preview/pr-1928/assets/FacadeVFS-CRZxYFb_.js\":\"880f8f095ae23b25\",\"/knowledge-medium/pr-preview/pr-1928/assets/OPFSCoopSyncVFS-CfAWntqp.js\":\"d1dce119ebc6837c\",\"/knowledge-medium/pr-preview/pr-1928/assets/OPFSWriteAheadVFS-DAxUWEmV.js\":\"fe982d97f1fb5075\",\"/knowledge-medium/pr-preview/pr-1928/assets/wa-sqlite-C1GWxKbM.js\":\"a9919635dd345c7e\",\"/knowledge-medium/pr-preview/pr-1928/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1928/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1928/assets/wa-sqlite-async-Cd5xvQif.js\":\"a3ac5ca4fdb0ade5\",\"/knowledge-medium/pr-preview/pr-1928/assets/worker-Bcd4UEir.js\":\"7ed3adf38aae62f6\",\"/knowledge-medium/pr-preview/pr-1928/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1928/chunks/app-Dlg2BLpL.js\":\"bf68941d8e97243d\",\"/knowledge-medium/pr-preview/pr-1928/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1928/index.js\":\"7ed6aaa85016d415\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1928/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1928/assets/AccessHandlePoolVFS-BNHV6cBt.js\":\"72205b36b284c237\",\"/knowledge-medium/pr-preview/pr-1928/assets/IDBBatchAtomicVFS-CKCbZUhl.js\":\"bba5b1fab0f89d11\",\"/knowledge-medium/pr-preview/pr-1928/assets/MemoryVFS-C3eOMYXB.js\":\"55278a506ebbe8a3\",\"/knowledge-medium/pr-preview/pr-1928/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1928/assets/mc-wa-sqlite-CzIgSSxK.js\":\"fc9e606f96da1c42\",\"/knowledge-medium/pr-preview/pr-1928/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1928/assets/mc-wa-sqlite-async-m4Vc2K06.js\":\"db347b366876f1c6\",\"/knowledge-medium/pr-preview/pr-1928/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1928/chunks/AccessHandlePoolVFS-CQZMZsjU.js\":\"029902f4838e10e7\",\"/knowledge-medium/pr-preview/pr-1928/chunks/FacadeVFS-wbV-qMzn.js\":\"3ee35b8115927b8c\",\"/knowledge-medium/pr-preview/pr-1928/chunks/IDBBatchAtomicVFS-DGKXS9K-.js\":\"f5cb16e3554fd55d\",\"/knowledge-medium/pr-preview/pr-1928/chunks/MemoryVFS-CBg73Cyf.js\":\"319f47eab05a2869\",\"/knowledge-medium/pr-preview/pr-1928/chunks/OPFSCoopSyncVFS-RFlbRWvz.js\":\"9ad73f9d8d0d639a\",\"/knowledge-medium/pr-preview/pr-1928/chunks/OPFSWriteAheadVFS-BlAo2lHu.js\":\"5a0c9f8253a43501\",\"/knowledge-medium/pr-preview/pr-1928/chunks/Preview-BvWUzN1j.js\":\"486ebc4d537b0c3c\",\"/knowledge-medium/pr-preview/pr-1928/chunks/babel-BHJmTJNa.js\":\"e63d95d8ac2f299c\",\"/knowledge-medium/pr-preview/pr-1928/chunks/card-xnI2dXAf.js\":\"f117c34504fe60c7\",\"/knowledge-medium/pr-preview/pr-1928/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1928/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1928/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1928/chunks/dist-C1ybX-xt.js\":\"c93c3f9583c48ac5\",\"/knowledge-medium/pr-preview/pr-1928/chunks/freezeExtensionImports-BqhskSSZ.js\":\"09e963dd3e519528\",\"/knowledge-medium/pr-preview/pr-1928/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1928/chunks/lib-sLsWaEIT.js\":\"54ea87940a765649\",\"/knowledge-medium/pr-preview/pr-1928/chunks/mc-wa-sqlite-E5ChMKJo.js\":\"f2ca067048bfdf61\",\"/knowledge-medium/pr-preview/pr-1928/chunks/mc-wa-sqlite-async-CyVwS-Px.js\":\"f46750e24ab95dc9\",\"/knowledge-medium/pr-preview/pr-1928/chunks/react-BIu00bBa.js\":\"dfab7c3d4ac8654f\",\"/knowledge-medium/pr-preview/pr-1928/chunks/react-BcEmk-Q5.js\":\"5ac1b050825ed398\",\"/knowledge-medium/pr-preview/pr-1928/chunks/react-Bx0NO2xo.js\":\"5afe777d1188e42b\",\"/knowledge-medium/pr-preview/pr-1928/chunks/react-C1XHaopJ.js\":\"0b31ea197d416731\",\"/knowledge-medium/pr-preview/pr-1928/chunks/react-Cpu4gLg2.js\":\"d5f68c425a2e19bb\",\"/knowledge-medium/pr-preview/pr-1928/chunks/react-Crk2P8YD.js\":\"b173972d65be756b\",\"/knowledge-medium/pr-preview/pr-1928/chunks/react-DIt0KH1o.js\":\"31cc370a49460bed\",\"/knowledge-medium/pr-preview/pr-1928/chunks/react-dom-server-legacy.browser.production-DDWevWAC.js\":\"00484970c8718daa\",\"/knowledge-medium/pr-preview/pr-1928/chunks/react-dom-server.browser.production-DJ3d01Tu.js\":\"a0a34a88f14a05cb\",\"/knowledge-medium/pr-preview/pr-1928/chunks/react-dom-server.edge.production-r0mCeeZD.js\":\"7dc4513d170cc0e3\",\"/knowledge-medium/pr-preview/pr-1928/chunks/react-wwxRUKGK.js\":\"83f2f51d1e1be40f\",\"/knowledge-medium/pr-preview/pr-1928/chunks/server.browser-C4jQTy9b.js\":\"031b200988138ee3\",\"/knowledge-medium/pr-preview/pr-1928/chunks/textarea-CqaxKmgK.js\":\"bec00ec87bb7c538\",\"/knowledge-medium/pr-preview/pr-1928/chunks/ui-BUAIjBwp.js\":\"3e05965b22779db6\",\"/knowledge-medium/pr-preview/pr-1928/chunks/wa-sqlite-CBSbcSTT.js\":\"bfdde3903204a5e8\",\"/knowledge-medium/pr-preview/pr-1928/chunks/wa-sqlite-async-CEpt2dAp.js\":\"aaaf960b4e52b332\",\"/knowledge-medium/pr-preview/pr-1928/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1928/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1928/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1928/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1928/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1928/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1928/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1928/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1928/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1928/src/App.js\":\"dde31da0af31c643\",\"/knowledge-medium/pr-preview/pr-1928/src/appUpdate.js\":\"b2c3a1ba2c3ca0ff\",\"/knowledge-medium/pr-preview/pr-1928/src/appVersion.js\":\"957781dc41442ac2\",\"/knowledge-medium/pr-preview/pr-1928/src/bootstrap/initialLayout.js\":\"be815bb5eeb67b6d\",\"/knowledge-medium/pr-preview/pr-1928/src/bootstrap/openWorkspaceData.js\":\"83afc8e1deffc0ac\",\"/knowledge-medium/pr-preview/pr-1928/src/bootstrap/resolveWorkspace.js\":\"9459bc6ea73bc3b9\",\"/knowledge-medium/pr-preview/pr-1928/src/bootstrap/workspaceBootstrap.js\":\"8d8c43ca8f326651\",\"/knowledge-medium/pr-preview/pr-1928/src/components/BlockComponent.js\":\"0905afc1b05a3692\",\"/knowledge-medium/pr-preview/pr-1928/src/components/BlockCrumbs.js\":\"1feb1ac2cdbf40ec\",\"/knowledge-medium/pr-preview/pr-1928/src/components/BlockEditor.js\":\"9ad7bf12b0a2f72e\",\"/knowledge-medium/pr-preview/pr-1928/src/components/BlockLoadingPlaceholder.js\":\"993cf3afd8193d1a\",\"/knowledge-medium/pr-preview/pr-1928/src/components/BlockProperties.js\":\"4c22945ada7da7f3\",\"/knowledge-medium/pr-preview/pr-1928/src/components/BlockSearchPicker.js\":\"c19f5fd45f3a3e7c\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ConfirmBulkDeleteDialog.js\":\"b77893a0aecb087a\",\"/knowledge-medium/pr-preview/pr-1928/src/components/DividerHandle.js\":\"83b68823fb9efb8e\",\"/knowledge-medium/pr-preview/pr-1928/src/components/DraftEditor.js\":\"23ebad01cd5e22e5\",\"/knowledge-medium/pr-preview/pr-1928/src/components/GutterPill.js\":\"4033382271b5c865\",\"/knowledge-medium/pr-preview/pr-1928/src/components/Header.js\":\"e543757e44f7f45a\",\"/knowledge-medium/pr-preview/pr-1928/src/components/LazyBlockComponent.js\":\"2aaf22b3018d8cf9\",\"/knowledge-medium/pr-preview/pr-1928/src/components/Login.js\":\"9db33ffe9229cfd9\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ZoomableSurface.js\":\"173fa12398b3ce71\",\"/knowledge-medium/pr-preview/pr-1928/src/components/editModeKeepalive.js\":\"cc5d7b1f1b290f81\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyDisplay/PropertyDisplayScope.js\":\"069e26e118a09940\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"b5c84f77dbe01e81\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyEditors/RefPropertyEditor.js\":\"30939ae98bd2a9c0\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyEditors/RefTargetTypePicker.js\":\"ae02654770d93e3a\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyEditors/SelectPropertyEditor.js\":\"47aff8fead4b0ba7\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyEditors/TypesPropertyEditor.js\":\"3d5e501b60efd29c\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyEditors/defaults.js\":\"be16d366aa953693\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyEditors/kernelValuePresets.js\":\"bb14f3a67d2b696b\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyEditors/selectablePresets.js\":\"49d023751a0adfaf\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyEditors/typesPropertyUi.js\":\"899c3497e23fcfe3\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanel/AddPropertyForm.js\":\"91b7c7d8fdcd7815\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanel/PropertyPicker.js\":\"a95dccbada457228\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanel/PropertyRow.js\":\"0d6c3920fe90f065\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanel/Rows.js\":\"16048e0cd77cf7f3\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanel/actions.js\":\"56db71234181ea19\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanel/declarationOnly.js\":\"79e0df38ccd36457\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanel/layout.js\":\"c8ed5227540ab01f\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanel/model.js\":\"0b0371154f7c7002\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanel/shapeUi.js\":\"035f502d2ce9ab9b\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanel/shapes.js\":\"82ea6a062a6d2553\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanel/usePropertyEditingActivation.js\":\"916b2695faa0caaf\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanel/visibility.js\":\"07888d630b5970ec\",\"/knowledge-medium/pr-preview/pr-1928/src/components/propertyPanelSections.js\":\"dd617512de70af5f\",\"/knowledge-medium/pr-preview/pr-1928/src/components/references/BlockEmbed.js\":\"e840e9eafc8cd2df\",\"/knowledge-medium/pr-preview/pr-1928/src/components/references/BlockLink.js\":\"f2e40db26d23c3ff\",\"/knowledge-medium/pr-preview/pr-1928/src/components/references/BlockRef.js\":\"44dacefd7446d367\",\"/knowledge-medium/pr-preview/pr-1928/src/components/references/CompactReferenceLink.js\":\"edd3efcd363252d7\",\"/knowledge-medium/pr-preview/pr-1928/src/components/references/ReferenceLink.js\":\"664933f4a0f914df\",\"/knowledge-medium/pr-preview/pr-1928/src/components/references/cycleGuard.js\":\"7541a97ceb4e63a9\",\"/knowledge-medium/pr-preview/pr-1928/src/components/references/cycleGuardContext.js\":\"e887d76c99fc8d9a\",\"/knowledge-medium/pr-preview/pr-1928/src/components/references/linkInteraction.js\":\"94a95b011f7f0c14\",\"/knowledge-medium/pr-preview/pr-1928/src/components/references/referenceLayout.js\":\"95588d9cddf0c510\",\"/knowledge-medium/pr-preview/pr-1928/src/components/references/useBlockRefAncestors.js\":\"12fe81c4ec946390\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/BlockGutter.js\":\"37c4da2699b7cb68\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/BlockInfoDialog.js\":\"79dff3d1898bdddf\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/BlockReadText.js\":\"68e4a91d4c630626\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/BlockTypeBlockRenderer.js\":\"bbfaad1c9b51c68c\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/BulletHoverCard.js\":\"4237065e969448bc\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/CodeMirrorContentRenderer.js\":\"04e1273e97cef1a2\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"d2655123b9d66fa6\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/ColumnResizeHandles.js\":\"e11ec3db84e19fd9\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"a401749b6c1464da\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/DefaultBlockRenderer.js\":\"09393fb15364d871\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/LayoutRenderer.js\":\"02c089bae123c2cd\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/MarkdownContentRenderer.js\":\"643d13d2c12f28bc\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/MissingDataRenderer.js\":\"0a1a93a505bdbd3b\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/PanelRenderer.js\":\"6b166e044bd7c0ac\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/PropertySchemaBlockRenderer.js\":\"7dd4bcf8bbebafea\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/TopLevelRenderer.js\":\"bec485f0e82e6314\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/blockGutterMode.js\":\"8e23b98ad8d30053\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/blockTitleText.js\":\"fb959d77cce12e57\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/fieldCreationKeydown.js\":\"e3e28b3cae2c8c9b\",\"/knowledge-medium/pr-preview/pr-1928/src/components/renderer/layoutRootContext.js\":\"25880544a586a9a9\",\"/knowledge-medium/pr-preview/pr-1928/src/components/typeChip/TypeChip.js\":\"5dc3c1e72f02a30d\",\"/knowledge-medium/pr-preview/pr-1928/src/components/typeChip/chipStyle.js\":\"5c9865cdfc2320da\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/anchored-floating.js\":\"2372022933ff63ac\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/button.js\":\"b9e741ff0ab928ae\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/card.js\":\"47ac8b2ea62780d9\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/checkbox.js\":\"6ffbdfbc0da6a24c\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/collapsible.js\":\"b00fe5e58fa7551c\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/command.js\":\"41e24dbaa95d9610\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/context-menu.js\":\"33758cba167cccf0\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/dialog.js\":\"6919f574b8d371f7\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/dropdown-menu.js\":\"f28b979cc9b4ae2c\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/floating-listbox.js\":\"8d0691e709039ac9\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/index.js\":\"da38ed7e78e3a423\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/input.js\":\"79dade0349d880b4\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/kbd.js\":\"8083cc6dbf3bf442\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/label.js\":\"a3ebaea7f77f21ea\",\"/knowledge-medium/pr-preview/pr-1928/src/components/ui/textarea.js\":\"70ceac44cc8cda86\",\"/knowledge-medium/pr-preview/pr-1928/src/components/useEditModeYieldKeepalive.js\":\"534ea2821cada4cf\",\"/knowledge-medium/pr-preview/pr-1928/src/components/util/BootFallback.js\":\"89a0476f5fc2ad18\",\"/knowledge-medium/pr-preview/pr-1928/src/components/util/FocusedRowLazyMount.js\":\"3c4924156df7c6ec\",\"/knowledge-medium/pr-preview/pr-1928/src/components/util/LazyViewportMount.js\":\"ebdf3dbcd938d658\",\"/knowledge-medium/pr-preview/pr-1928/src/components/util/LocalDbCorruptionFallback.js\":\"d5412883f4f00f83\",\"/knowledge-medium/pr-preview/pr-1928/src/components/util/error.js\":\"49ecf98d3e83028e\",\"/knowledge-medium/pr-preview/pr-1928/src/components/util/lazyMountRegistry.js\":\"10056761771db84a\",\"/knowledge-medium/pr-preview/pr-1928/src/components/util/suspense.js\":\"b2ec3ad34fed7869\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/CreateWorkspaceDialog.js\":\"75863751eb33e43a\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/PendingInvitations.js\":\"9cd79cdba7bb4427\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/SyncProgress.js\":\"dcc8970ca21c5208\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/UnlockProgress.js\":\"32e9d1c7c817d996\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/WorkspaceKeyGate.js\":\"f3005046cf7bff5f\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/WorkspaceSettingsDialog.js\":\"bef2a72b80511a55\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/WorkspaceSwitcher.js\":\"7b754a7a4c0111d5\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/WorkspaceSyncGate.js\":\"f70a59bcde76c623\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/conversion/ConversionFlow.js\":\"5ec4c06d47d2e572\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/conversion/ConversionFlowHost.js\":\"7f79ca009da7609b\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/conversion/EncryptionSection.js\":\"958a77169a725110\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/conversion/attachmentPrompts.js\":\"f461e05610f17468\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/conversion/bundleFolderPrompts.js\":\"44d09466f3383faf\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/conversion/conversionFlowDeps.js\":\"0cfe7fe09e0ec520\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/conversion/conversionFlowStore.js\":\"f3775c610c512fc7\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/conversion/flowUi.js\":\"8861ff6aaaecca33\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/conversion/useConversionRun.js\":\"43d5f1bd4e0a25db\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/keyUi.js\":\"94846018527cf739\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/useCloseOnKeyLoss.js\":\"85ea33c909ddae2f\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/useCloseOnServerE2ee.js\":\"033a0b8222638ee2\",\"/knowledge-medium/pr-preview/pr-1928/src/components/workspace/workspaceUnlocked.js\":\"1c244652a33f7e86\",\"/knowledge-medium/pr-preview/pr-1928/src/context/backgroundSubtree.js\":\"cc375b9a703c45aa\",\"/knowledge-medium/pr-preview/pr-1928/src/context/block.js\":\"5beaeac3bb696002\",\"/knowledge-medium/pr-preview/pr-1928/src/context/layoutWsContext.js\":\"035d9f0c62895c43\",\"/knowledge-medium/pr-preview/pr-1928/src/context/propertyDisplay.js\":\"174bf34122cf5ce5\",\"/knowledge-medium/pr-preview/pr-1928/src/context/repo.js\":\"0c663d6e6aabc80d\",\"/knowledge-medium/pr-preview/pr-1928/src/data/aliasClaim.js\":\"081edf12041748be\",\"/knowledge-medium/pr-preview/pr-1928/src/data/aliasSeatNamespace.js\":\"740246e3d402ca10\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/blockData.js\":\"2a6acb1886f079bb\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/blockType.js\":\"e59c01814150d933\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/changeScope.js\":\"a91975110499e395\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/codecs.js\":\"0046d6a0c348c3da\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/derivedData.js\":\"d36af9a449f3870a\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/errors.js\":\"91d52d425f7e7f6b\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/events.js\":\"954962adea560f73\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/handle.js\":\"0777bd177327f8bc\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/index.js\":\"5ec0c3982b7dc4f5\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/mutator.js\":\"6999f310e7195aa3\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/processor.js\":\"ea8d97fb4e5ead21\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/propertySchema.js\":\"1dae0f96c1acfe18\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/query.js\":\"cb20e97921836de0\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/sameTxProcessor.js\":\"3466502e3fc9a4f5\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/schema.js\":\"0777bd177327f8bc\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/tx.js\":\"0777bd177327f8bc\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/typedBlockQuery.js\":\"532da406d81eebc9\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/user.js\":\"d5a332ad0c2a9b14\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/valuePresetCore.js\":\"b060e30e14157dfe\",\"/knowledge-medium/pr-preview/pr-1928/src/data/api/valuePresets.js\":\"d72443ea0709c080\",\"/knowledge-medium/pr-preview/pr-1928/src/data/attachmentCleanerIOVerb.js\":\"0a83db87bc6d6e28\",\"/knowledge-medium/pr-preview/pr-1928/src/data/block.js\":\"be069eebf6904267\",\"/knowledge-medium/pr-preview/pr-1928/src/data/blockCache.js\":\"c2aa4ae85ac67d49\",\"/knowledge-medium/pr-preview/pr-1928/src/data/blockId.js\":\"0187317dc9267707\",\"/knowledge-medium/pr-preview/pr-1928/src/data/blockLiveness.js\":\"546d0095c7efc957\",\"/knowledge-medium/pr-preview/pr-1928/src/data/blockMerge.js\":\"7358bcc1352dd87b\",\"/knowledge-medium/pr-preview/pr-1928/src/data/blockSchema.js\":\"e0d9c19abf111442\",\"/knowledge-medium/pr-preview/pr-1928/src/data/blockTypeLookup.js\":\"54d4e6064d016fd9\",\"/knowledge-medium/pr-preview/pr-1928/src/data/blockTypes.js\":\"7082d3544580cbb2\",\"/knowledge-medium/pr-preview/pr-1928/src/data/childrenView.js\":\"80c308dd30e6f81a\",\"/knowledge-medium/pr-preview/pr-1928/src/data/clientContext.js\":\"665575862993f28b\",\"/knowledge-medium/pr-preview/pr-1928/src/data/dbFileSiblings.js\":\"a7322f3af0e85250\",\"/knowledge-medium/pr-preview/pr-1928/src/data/definitionSeeds.js\":\"2bdbe79ae5fb3a6b\",\"/knowledge-medium/pr-preview/pr-1928/src/data/derivedIds.js\":\"20237b177d7c06bd\",\"/knowledge-medium/pr-preview/pr-1928/src/data/drawnSubtree.js\":\"9d6e41b892431cbf\",\"/knowledge-medium/pr-preview/pr-1928/src/data/facetBridge.js\":\"de0c351e6560f98f\",\"/knowledge-medium/pr-preview/pr-1928/src/data/facets.js\":\"ad1de2c8f7f39fd7\",\"/knowledge-medium/pr-preview/pr-1928/src/data/globalState.js\":\"aa5e63b41fa89e08\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/aliasClaimRederiveProcessor.js\":\"f747a10b6db08a2d\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/ancestorBatch.js\":\"e83bbb7f2fed1ad5\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/blockTypeTypeifyProcessor.js\":\"8e4cb61b1fc2469f\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/clientSchema.js\":\"4e360a4932d01489\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/commitPipeline.js\":\"bb46c40660359bc7\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/devAssertions.js\":\"7e2d0e43d2f620f9\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/firstSync.js\":\"5fe6edcdbcd96c84\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/freshInitialLoad.js\":\"379e946b15900159\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/graphBackfillClaim.js\":\"9d0870f70171fb45\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/handleStore.js\":\"0706a8277ef7df96\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/idleMarkerJobs.js\":\"f8d906faad8bcbd8\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/initialDownload.js\":\"3da969d4698025d0\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/initializeClientDatabase.js\":\"367d9f8f7658fe89\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/jsonCanonical.js\":\"b2460faaed7e7891\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/kernelInvalidation.js\":\"13559ea9b301ff1b\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/kernelProcessors.js\":\"097988fcdf14cdf1\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/kernelQueries.js\":\"e60b442dc6c1ccf8\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/mergeTypeMembershipProcessor.js\":\"b1b84da3e9ddfe80\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/normalizeReferencesProcessor.js\":\"8e36e1e62a8c3222\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/poolInstrumentation.js\":\"ada7f1e1217ece3c\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/processorRunner.js\":\"0d915db410c38f8c\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/propertyCellBackfill.js\":\"97acde2b89bf2e92\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/propertyChildMint.js\":\"e26b6ac60c9f49f6\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/propertyChildrenProcessor.js\":\"9a0a1056335c0ed3\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/propertyDefinitionChangeProcessor.js\":\"f155a2e0f296c034\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/propertyDefinitionSynthesis.js\":\"26d77e961245a8b2\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/propertyKeyScan.js\":\"b621eac3a239fe0d\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/propertySchemaResolution.js\":\"da0ae7fb99975eac\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/propertyValueEdits.js\":\"1008676b44cfe438\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/raiseProtocol.js\":\"58bda0045e7d5f01\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/readBatch.js\":\"578c4859e7260095\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/refProjection.js\":\"e20ee71f3a3ced11\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/referenceTargetLookups.js\":\"59bbda9d715e643f\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/referenceTargetProcessor.js\":\"ec2b9a226bb8907a\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/replayMerge.js\":\"4b6c0a7487fe16d6\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/sqlBinds.js\":\"394db6a7302f5192\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"f6d5903780a0ad55\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/syncObserver/arrivalProcessors.js\":\"aaf43bdbc7591f50\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/syncObserver/invalidate.js\":\"40968fa71202b705\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/syncObserver/materialize.js\":\"fdc4096b61aaef40\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/syncObserver/observer.js\":\"d69da57ab33366fb\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/syncObserver/reconcile.js\":\"7feb336fb615c04f\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/timingMetrics.js\":\"056ce46b2cb33a85\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/treeQueries.js\":\"e82eb37301927c81\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/txEngine.js\":\"68d7d3a3c20fc90c\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/txSnapshots.js\":\"ca611be11541f5bf\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/typedBlockQuery.js\":\"cde27b6076ee1765\",\"/knowledge-medium/pr-preview/pr-1928/src/data/internals/undoManager.js\":\"578962b84d18826a\",\"/knowledge-medium/pr-preview/pr-1928/src/data/invalidation.js\":\"ffa59fd80cb16c5f\",\"/knowledge-medium/pr-preview/pr-1928/src/data/kernelDataExtension.js\":\"dccca14779f164b0\",\"/knowledge-medium/pr-preview/pr-1928/src/data/kernelPage.js\":\"234f2b7f8e6407ac\",\"/knowledge-medium/pr-preview/pr-1928/src/data/kernelValuePresetCores.js\":\"148cb9366ef7900a\",\"/knowledge-medium/pr-preview/pr-1928/src/data/localDbCorruptionSignal.js\":\"a34947227cf6aa55\",\"/knowledge-medium/pr-preview/pr-1928/src/data/localDbStorage.js\":\"7bb7b1ee3a5f4e46\",\"/knowledge-medium/pr-preview/pr-1928/src/data/localDbVfs.js\":\"778795fd60fa00fa\",\"/knowledge-medium/pr-preview/pr-1928/src/data/localSchema.js\":\"549ca8ef403411fc\",\"/knowledge-medium/pr-preview/pr-1928/src/data/maintenance.js\":\"611711d3973babb7\",\"/knowledge-medium/pr-preview/pr-1928/src/data/mergeProperties.js\":\"a5e40b3313fa4e18\",\"/knowledge-medium/pr-preview/pr-1928/src/data/metricsConsoleHook.js\":\"187fd7555942b797\",\"/knowledge-medium/pr-preview/pr-1928/src/data/migrationsPage.js\":\"5623f18872d0e591\",\"/knowledge-medium/pr-preview/pr-1928/src/data/mutators.js\":\"1c757ce65e1dbe40\",\"/knowledge-medium/pr-preview/pr-1928/src/data/orderKey.js\":\"46aedf31fa9f3f0e\",\"/knowledge-medium/pr-preview/pr-1928/src/data/orderKeyPlacement.js\":\"41942e3c318ea458\",\"/knowledge-medium/pr-preview/pr-1928/src/data/outlineSurface.js\":\"3509657583c18bed\",\"/knowledge-medium/pr-preview/pr-1928/src/data/pendingEditorContent.js\":\"7234a3300bbfd87f\",\"/knowledge-medium/pr-preview/pr-1928/src/data/pendingUploadsSql.js\":\"1ce2ff1dce873cf0\",\"/knowledge-medium/pr-preview/pr-1928/src/data/pluginStateExtensions.js\":\"4fffaae9f00af114\",\"/knowledge-medium/pr-preview/pr-1928/src/data/powerSyncLogger.js\":\"582ca485b1c18566\",\"/knowledge-medium/pr-preview/pr-1928/src/data/projectorRuntime.js\":\"2b7253cf708cee3a\",\"/knowledge-medium/pr-preview/pr-1928/src/data/properties.js\":\"7d5122f7052016c9\",\"/knowledge-medium/pr-preview/pr-1928/src/data/propertiesPage.js\":\"04464dae7b23a197\",\"/knowledge-medium/pr-preview/pr-1928/src/data/propertyChildren.js\":\"67be85b0eba0ceac\",\"/knowledge-medium/pr-preview/pr-1928/src/data/propertyDefinitionFanout.js\":\"5e133df30590db61\",\"/knowledge-medium/pr-preview/pr-1928/src/data/propertyDefinitionMetadata.js\":\"d8ac4a6f46feec08\",\"/knowledge-medium/pr-preview/pr-1928/src/data/propertyDefinitionRegistry.js\":\"47da82a6d8034762\",\"/knowledge-medium/pr-preview/pr-1928/src/data/propertyDisplayMode.js\":\"220621a0116b82ef\",\"/knowledge-medium/pr-preview/pr-1928/src/data/propertyRowCreation.js\":\"216194a32d3100e2\",\"/knowledge-medium/pr-preview/pr-1928/src/data/propertySchemaCreation.js\":\"db40aeb9ddcafaff\",\"/knowledge-medium/pr-preview/pr-1928/src/data/propertySeeds.js\":\"445fb3c14261d576\",\"/knowledge-medium/pr-preview/pr-1928/src/data/recentsPage.js\":\"d2d70faa7be6f0fe\",\"/knowledge-medium/pr-preview/pr-1928/src/data/refTargetComparableProperty.js\":\"975d52d2bfd7a81e\",\"/knowledge-medium/pr-preview/pr-1928/src/data/referenceBlock.js\":\"099878bfc91bdc33\",\"/knowledge-medium/pr-preview/pr-1928/src/data/rejectedUploads.js\":\"a0698e5c2dbebf45\",\"/knowledge-medium/pr-preview/pr-1928/src/data/releasePowerSyncConnection.js\":\"5180ca58b39562a4\",\"/knowledge-medium/pr-preview/pr-1928/src/data/repo.js\":\"547717a0be223c8e\",\"/knowledge-medium/pr-preview/pr-1928/src/data/repoProvider.js\":\"4ae2fd72cb2080f5\",\"/knowledge-medium/pr-preview/pr-1928/src/data/rowProperty.js\":\"0d12f470da6c630e\",\"/knowledge-medium/pr-preview/pr-1928/src/data/searchFilter.js\":\"5b8f7ed125db7f5e\",\"/knowledge-medium/pr-preview/pr-1928/src/data/seedIdentityLedger.js\":\"58a7968b9ca47846\",\"/knowledge-medium/pr-preview/pr-1928/src/data/stateBlocks.js\":\"55f8d22bc1572ee7\",\"/knowledge-medium/pr-preview/pr-1928/src/data/structuralEditPolicy.js\":\"d4b052f5347352c2\",\"/knowledge-medium/pr-preview/pr-1928/src/data/structuralInsert.js\":\"6028f9760e209d32\",\"/knowledge-medium/pr-preview/pr-1928/src/data/subtreeDelete.js\":\"354a7ec34848a5ef\",\"/knowledge-medium/pr-preview/pr-1928/src/data/syncStreamLock.js\":\"d20d5225d52c2e55\",\"/knowledge-medium/pr-preview/pr-1928/src/data/syncedTableSqlRecognizer.js\":\"1b289b896aed3cd8\",\"/knowledge-medium/pr-preview/pr-1928/src/data/syncedTableWriteGuard.js\":\"3b8fc218acdc19b9\",\"/knowledge-medium/pr-preview/pr-1928/src/data/targets.js\":\"b4cc392150411cd9\",\"/knowledge-medium/pr-preview/pr-1928/src/data/typeColors.js\":\"6c1aa942b5fd8351\",\"/knowledge-medium/pr-preview/pr-1928/src/data/typeDefinitionMetadata.js\":\"0c5514b3573fc1ab\",\"/knowledge-medium/pr-preview/pr-1928/src/data/typeDefinitionRegistry.js\":\"9e4561b43e8b9b6e\",\"/knowledge-medium/pr-preview/pr-1928/src/data/typeExtraction.js\":\"13a8b2862a543e49\",\"/knowledge-medium/pr-preview/pr-1928/src/data/typeInitialValues.js\":\"5f426a6ecd7f42b0\",\"/knowledge-medium/pr-preview/pr-1928/src/data/typePropertyGroups.js\":\"9bf2528b99c1c2ed\",\"/knowledge-medium/pr-preview/pr-1928/src/data/typeSeeds.js\":\"bf46d4cdb6826d27\",\"/knowledge-medium/pr-preview/pr-1928/src/data/typeTagger.js\":\"eb4a22b5b1c45664\",\"/knowledge-medium/pr-preview/pr-1928/src/data/typedRecords.js\":\"6e2bd6123ff2941c\",\"/knowledge-medium/pr-preview/pr-1928/src/data/typesPage.js\":\"2e597d0b2a12b4f5\",\"/knowledge-medium/pr-preview/pr-1928/src/data/userPrefs.js\":\"b20b912d3e238046\",\"/knowledge-medium/pr-preview/pr-1928/src/data/userSchemasService.js\":\"1bd35d5630b9c1ed\",\"/knowledge-medium/pr-preview/pr-1928/src/data/userTypesService.js\":\"0f0c74c459351a7f\",\"/knowledge-medium/pr-preview/pr-1928/src/data/valuePresetRegistry.js\":\"7fdc3cd63127ef61\",\"/knowledge-medium/pr-preview/pr-1928/src/data/visibleChildren.js\":\"aa26c3af6c6acce1\",\"/knowledge-medium/pr-preview/pr-1928/src/data/workspaceConversion.js\":\"508e4031265af48d\",\"/knowledge-medium/pr-preview/pr-1928/src/data/workspaceFirstSync.js\":\"1c3e775b1203405f\",\"/knowledge-medium/pr-preview/pr-1928/src/data/workspaceIdNamespace.js\":\"3334a8b36f6b4743\",\"/knowledge-medium/pr-preview/pr-1928/src/data/workspaceSchema.js\":\"67659e7e2d099795\",\"/knowledge-medium/pr-preview/pr-1928/src/data/workspaces.js\":\"f8340f86b3667a49\",\"/knowledge-medium/pr-preview/pr-1928/src/data/writeAheadLog.js\":\"9d5289f9d4edd59f\",\"/knowledge-medium/pr-preview/pr-1928/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1928/src/editor/BlockPasteShellDecorator.js\":\"19c95039ea4022ae\",\"/knowledge-medium/pr-preview/pr-1928/src/editor/atTrigger.js\":\"6cccb30ff21ba156\",\"/knowledge-medium/pr-preview/pr-1928/src/editor/autocomplete.js\":\"45331e9273a4c7db\",\"/knowledge-medium/pr-preview/pr-1928/src/editor/codeMirrorExtensions.js\":\"5e168bb7198a2010\",\"/knowledge-medium/pr-preview/pr-1928/src/editor/contentFlush.js\":\"bca7e2559543e78a\",\"/knowledge-medium/pr-preview/pr-1928/src/editor/defaultInteractions.js\":\"a52cbb5ff4606be2\",\"/knowledge-medium/pr-preview/pr-1928/src/editor/editSettleSignal.js\":\"6765d1da5da1fc4f\",\"/knowledge-medium/pr-preview/pr-1928/src/editor/insertImage.js\":\"ee6e37b4454f889f\",\"/knowledge-medium/pr-preview/pr-1928/src/editor/referenceCompletionRange.js\":\"c4ec92af30bd43b1\",\"/knowledge-medium/pr-preview/pr-1928/src/editor/referenceTargetTypes.js\":\"0aa73ed7498abb40\",\"/knowledge-medium/pr-preview/pr-1928/src/editor/syntaxContext.js\":\"283afb7bd3ec13a0\",\"/knowledge-medium/pr-preview/pr-1928/src/editor/triggerMatch.js\":\"20dcac31e093cca0\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/AppRuntimeProvider.js\":\"4b5a1e05eea65924\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/BlockFocusShellDecorator.js\":\"95e0c4fc815e541d\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/ExtensionRenderBoundary.js\":\"bf6509c3b78a3f48\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/PanelContentRecovery.js\":\"6a73321f74fdc8e6\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/apiCatalog.js\":\"7151ef364157cf16\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/appRuntimeController.js\":\"80b59cb1dbc8e8b8\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/approveExtensionHere.js\":\"3b790641242f9e45\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/armedCutAppMount.js\":\"e4e98fa8d2653c18\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/batchableKeyedStore.js\":\"07759bcb8a0af732\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/blockInteraction.js\":\"b6e00fc00826edb4\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/blockSelectionAction.js\":\"ec34336bebd62510\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/buildApprovalRecord.js\":\"4fc3f0269181755c\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/compileExtensionModule.js\":\"5cad0f3f9add6a7c\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/compiledModuleCache.js\":\"77153d6a5cc35122\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/continuousGestures.js\":\"ea2cd6eb72b91beb\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/core.js\":\"f32de167f8349f71\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/defaultRenderers.js\":\"d5ffb4a7d2d0b9a8\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/definitionFanoutAppMount.js\":\"39a97f60b24ec070\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/dialogAppMount.js\":\"45237a756bd4f24d\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/dynamicExtensionSeeds.js\":\"30d633bd23db479d\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/dynamicExtensions.js\":\"580e2cc8fb38a87a\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/exampleExtensions.js\":\"8309c448372d0758\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/extensionApprovalStatus.js\":\"08ba6991b435bc93\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/extensionImportPolicy.js\":\"7cf3e635fd94a576\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/extensionLoadErrorToast.js\":\"4680e899b60f7ab1\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/extensionLoadErrors.js\":\"937c09020e8c1c88\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/extensionLookup.js\":\"74eb7c4f31a3001d\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/extensionToggles.js\":\"47b7ff0b3238d406\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/extensionUtilitiesCss.js\":\"2d95b0e2e8097e1a\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/kernelPageDeletionGuard.js\":\"4fa00b9fbe6d7fbf\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/liveRuntime.js\":\"89f8885970775e6a\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/normalizeExtensionSource.js\":\"085d0189c264bee5\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/openExtensionsSettings.js\":\"14dab4720c54ce19\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/overridesCache.js\":\"82d47477c74b1c14\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/pluginIds.js\":\"355ff2b3677717ce\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/processorRejectionToast.js\":\"449eba95aa0fdba6\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/runtimeActions.js\":\"47142bd68fbd4d93\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/runtimeContext.js\":\"3625af59b3ad622d\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/staticAppExtensions.js\":\"cf285ad69ad75893\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/staticDataExtensions.js\":\"b19057fce26187ef\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/toastAppMount.js\":\"50ac9b8f5bb56204\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/transpileExtension.js\":\"6bad3571aa7d01c7\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/useOverrides.js\":\"1a928c99b6c2f311\",\"/knowledge-medium/pr-preview/pr-1928/src/extensions/useShortcutSurfaceActivations.js\":\"2da4fc53939d130c\",\"/knowledge-medium/pr-preview/pr-1928/src/facets/discoverToggleTree.js\":\"015a084419612331\",\"/knowledge-medium/pr-preview/pr-1928/src/facets/facet.js\":\"263fe9b4fd4a35e1\",\"/knowledge-medium/pr-preview/pr-1928/src/facets/resolveAppRuntime.js\":\"319cf6ac23de403d\",\"/knowledge-medium/pr-preview/pr-1928/src/facets/runtimeEvents.js\":\"0dc196ffc87ebc03\",\"/knowledge-medium/pr-preview/pr-1928/src/facets/togglable.js\":\"6f321707405c9d1a\",\"/knowledge-medium/pr-preview/pr-1928/src/facets/variantFacet.js\":\"2fdf7ce9818e1fc2\",\"/knowledge-medium/pr-preview/pr-1928/src/facets/verbFacet.js\":\"959f81e1ad9460c0\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/block.js\":\"255bd54b22fce464\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/focusedChild.js\":\"6f76ff69c45ed76d\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/propertySchemas.js\":\"29c4f92921096279\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/typeRegistry.js\":\"f70efa426c7f9151\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/useAncestorCrumbs.js\":\"b11b68a63785495c\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/useAutocompleteListbox.js\":\"6f9f80decd0a0a49\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/useDebouncedSearch.js\":\"e19af28d5b9cb8d2\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/useDebouncedValue.js\":\"b8370ac2c521ce26\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/useFacetValue.js\":\"983e7a8bc3c4daec\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/useIsFocalRender.js\":\"6a43cdafaa2d6e95\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/useIsReadOnly.js\":\"446fc1d1c2b9246a\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/useMaterializeBacklog.js\":\"23108e7272d8647c\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/useMinuteClock.js\":\"2d91ade0f4c593d8\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/usePanelLayoutProjection.js\":\"8c435aacc3f7df2c\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/usePendingInvitations.js\":\"fd6122dc0b4c30d8\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/useRendererRegistry.js\":\"79a4233016c81ea2\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/useRetainedFieldRows.js\":\"9bdd10964527d201\",\"/knowledge-medium/pr-preview/pr-1928/src/hooks/useWorkspaces.js\":\"7f716eab48f54c81\",\"/knowledge-medium/pr-preview/pr-1928/src/lib/utils.js\":\"f30a8b16f795795a\",\"/knowledge-medium/pr-preview/pr-1928/src/main.js\":\"0b2bdb1b85b6c4fa\",\"/knowledge-medium/pr-preview/pr-1928/src/markdown/MarkdownImage.js\":\"fa7d1745fce37ad9\",\"/knowledge-medium/pr-preview/pr-1928/src/markdown/blockSeparators.js\":\"88fd49cad3faabab\",\"/knowledge-medium/pr-preview/pr-1928/src/markdown/context.js\":\"e517139cbb52e2ca\",\"/knowledge-medium/pr-preview/pr-1928/src/markdown/defaultMarkdownExtension.js\":\"4296d79c07789b65\",\"/knowledge-medium/pr-preview/pr-1928/src/markdown/extensions.js\":\"a4a3e7264178c494\",\"/knowledge-medium/pr-preview/pr-1928/src/markdown/renderMarkdownHtml.js\":\"0c5a94a839c05c69\",\"/knowledge-medium/pr-preview/pr-1928/src/minimal-editor.js\":\"153ac2df2e87f7a7\",\"/knowledge-medium/pr-preview/pr-1928/src/paste/armedCut.js\":\"f4a339094d93e206\",\"/knowledge-medium/pr-preview/pr-1928/src/paste/captureMediaVerb.js\":\"dc2b45510abf5c22\",\"/knowledge-medium/pr-preview/pr-1928/src/paste/clipboard.js\":\"13aa6fd2324198ad\",\"/knowledge-medium/pr-preview/pr-1928/src/paste/decision.js\":\"ed82d76fb0d95747\",\"/knowledge-medium/pr-preview/pr-1928/src/paste/operations.js\":\"c9f4a0788ce95239\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/account-header/AccountHeaderItem.js\":\"bc3a862c016f3d80\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/account-header/index.js\":\"6d4d834bf0b46638\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"ff82fe8f25de59d2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-dispatch-companion/askAgent.js\":\"852d99e69ce881dd\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-dispatch-companion/askedStore.js\":\"a0eecc4af20590bd\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"a8cf6f6d494d7f69\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-dispatch-companion/chipState.js\":\"921640edb43079f4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-dispatch-companion/dataExtension.js\":\"dac0821027358bf3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-dispatch-companion/index.js\":\"14bd5fd8220c6973\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"988d01363177a228\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-dispatch-companion/retryAgent.js\":\"daa872acffa65113\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-dispatch-companion/schema.js\":\"22f2126e3fd587eb\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/AgentTokensDialog.js\":\"7284091a6f2cb791\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/BridgePairingDialog.js\":\"0f2d4e860037cf0e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/addMedia.js\":\"7360c01dbf24e521\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/backlinks.js\":\"df1b4d5344d194c3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/block.js\":\"017b434caa480a7e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/context.js\":\"bd6139a1ee656189\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/displayIds.js\":\"2057b37653770733\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/index.js\":\"28c6cc426aad2b8f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/outline.js\":\"f0814aa4b69c3ae3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/properties.js\":\"1dbcdd175a3da689\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/refs.js\":\"1d47ce145cc1b9e1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"4313164039ba5f4b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/search.js\":\"12e228aac347bfc0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/shared.js\":\"1356e096c3f6af8a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"8935e69102caaf12\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentViews/text.js\":\"093c9eb9ce223c62\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/agentWrites.js\":\"1eadf241b6052b10\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/authoringCatalog.js\":\"8f7b387a0fa885be\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/blockRefTargets.js\":\"ead2f52f6b40ced2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/bridge.js\":\"c72537c1e8bdd526\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/bridgeLoop.js\":\"b08688960cf2f3e3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/changeHistory.js\":\"fc47000624c2df16\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/commands.js\":\"7e9db335feb3e9d9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/commentsCommands.js\":\"89e4acff6d5fd364\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/dataExtension.js\":\"b60b5e9b367064b2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/dataModelGuide.js\":\"ad0434f588024bcb\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/dayPropertyInputs.js\":\"bd4c115cef6f50d7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/describeRuntime.js\":\"ee615352460ab7ca\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/extensionLint.js\":\"84c677de63c408ef\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/grainAudit.js\":\"0e872e586a6f877e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/healthCommand.js\":\"0f6b4e46d36677b2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/index.js\":\"f4145eb2b535c548\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/presetIdentity.js\":\"570e25fdd343815f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"904b9bf1f63ce389\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/readMedia.js\":\"92f41123fb90d288\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/schema.js\":\"07a050a8f6d669bf\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/serialization.js\":\"8e5fa98012d8e731\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/targets.js\":\"cd7030cea4b183f8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/tokens.js\":\"42907123d8b71b69\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/watchEvents.js\":\"8f264388e961f734\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/workspaceGuard.js\":\"faacab4791e5ff23\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/agent-runtime/writeCommands.js\":\"d095782f80a17fd2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/alias/AliasCollisionToast.js\":\"3cdffdeea8393ab7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/alias/DuplicateNameBanner.js\":\"0a85c7c4917f3292\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/alias/collisionMerge.js\":\"f4eda7048c146389\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/alias/dataExtension.js\":\"a27744bb635cc589\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/alias/index.js\":\"7aaf1236f0daee04\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/alias/mergeCollisionAction.js\":\"fa05d2468bf4f8b6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/alias/pageStyling.js\":\"a48cec73be8a6be8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/alias/rejectionToast.js\":\"399e83114753eb68\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/alias/syncProcessor.js\":\"c5a23bcf6a7a22ff\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/actions.js\":\"f7eaab33056d2335\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/addComment.js\":\"5d94578dc0697b4f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/anchor.js\":\"4c7e4a9065405ac3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/anchorState.js\":\"c2cf4a744ec9db0c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/commentLinks.js\":\"5b33339483eec591\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/confirmThreadDeletion.js\":\"f5ac4156b28fc0f0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/container.js\":\"819c9ffb7148179e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/dataExtension.js\":\"28a9478cf105891a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/deleteComment.js\":\"c112207a96a8c24e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/highlights.js\":\"07e80cd7c42678b9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/index.js\":\"a017cb14abfcbef2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/linkedCommentsPill.js\":\"c9f39b83671d2e4d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/margin.js\":\"be6ce710e9c40e4c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/marginAnchorLinks.js\":\"c682a7d26357e6b2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/marginSchema.js\":\"46ada839043136e1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/newComment.js\":\"0462c5dbab69ff67\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/ownThreadPicker.js\":\"2a9075ed38cf5d8e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/placement.js\":\"93cb75f2e9d09683\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/queries.js\":\"2b05533a29e205c1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/quotePosition.js\":\"8fadae2c8adf1152\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/quotedIn.js\":\"91afd9b0cb7eec36\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/quotedRange.js\":\"fdc26bc31d866d6d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/rangeRefs.js\":\"421ec2b9755a0a38\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/readHighlights.js\":\"c204c1cbe9acabdb\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/readSelection.js\":\"aa040dbc136f99b9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/readSelectionUi.js\":\"d25941d31a7f3458\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/reanchor.js\":\"7155a0ba8fbae2e4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/schema.js\":\"e92c56d81d77f80b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/scope.js\":\"16d0802a90278642\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/scopeThreads.js\":\"2131aef1694879cb\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/splitRetarget.js\":\"9067cd4797d449d8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/suggestionCard.js\":\"f2b7f92d63a4ed2d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/suggestions.js\":\"2c121dab08efe8a8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/summaries.js\":\"bab5d3284238b9f4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/summaryBatch.js\":\"0cfb8e4ccc536592\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/surface.js\":\"84aef068a80c21a8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/threadNavigation.js\":\"4735df6bfbb72f19\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/threads.js\":\"858503ffe004ccfa\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/ui.js\":\"5a9a785e4abe896d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/annotations/uiStore.js\":\"96a711edfec07b5a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/app-intents/appIntents.js\":\"0629daca7ddd4572\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/app-intents/index.js\":\"264a91a0ba5bff88\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/app-update-prompt/index.js\":\"15c7cc7033ace7f7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/app-update-prompt/status.js\":\"3e50307c65639b0a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"2c3291ca2047d841\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/MediaBlockRenderer.js\":\"613e48ade66f6e9e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/MediaDownLaneReplicator.js\":\"983127e764ae8fa5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/MediaUploadReconciler.js\":\"3fe9857f4a44224c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/assetDownLane.js\":\"4ba41e85257bbd2a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/assetResolver.js\":\"7965cd24ca106664\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/assetUpload.js\":\"cf188ae901c0d5a0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/attachmentCleanerIO.js\":\"400e396d4b46dec9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/audit/supabaseAuditIO.js\":\"1c2901bc12aae753\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/blobStore.js\":\"87c280d2aaace527\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/browserMedia.js\":\"8b5284c0f9b5d71b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/byteStore.js\":\"d48d6ceeaa9f7dfe\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/cleanerIO.js\":\"56255a0e15b905fe\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/cleanupAttachments.js\":\"a6cb0280b17b03a8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/dataExtension.js\":\"5e92f37d06be1e11\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/downLane.js\":\"efb2064ea823653e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/index.js\":\"dedb2dc474f0ff16\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/insertImageContribution.js\":\"af8536456f785f77\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/laneArming.js\":\"896908bb313fb913\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/laneLock.js\":\"1b707d93ee56207d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/mediaBlock.js\":\"61475a4a6db30a79\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/mediaCapture.js\":\"233387d48c8d5981\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/mediaLanes.js\":\"539d3f07f21517fa\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/mediaViewers.js\":\"90c1e216e30f74d7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/mediaViewersFacet.js\":\"d9ae2ad71908a547\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/pasteCapture.js\":\"4b1773e8a988fc47\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/resolver.js\":\"9bbd489d76777d95\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/retryUploadsAction.js\":\"b470be0ceab1b9a4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/storagePaths.js\":\"96cc8771266b775e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/uploadDrain.js\":\"d1d93d3ec82f0c6f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/uploadLaneStatus.js\":\"c184f170d8b34424\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/uploadReconcile.js\":\"8bbe3725065dd01e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/uploadRecovery.js\":\"836fbbe5bc2b37ae\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/uploadStore.js\":\"89bb5afdcfa625b8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/attachments/useAssetObjectUrl.js\":\"fec27a2082c8c5b2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"eddab8cee239037b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks-view/BacklinksViewSection.js\":\"397f24d88d0d1abd\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks-view/facet.js\":\"a7f5eab341b69b21\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks-view/index.js\":\"e3851cf2e0011077\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks-view/prop.js\":\"147e7e1c882dcc1a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/BacklinkFilters.js\":\"481a825c21e4a7f3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"5760f2070689b746\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/BlockEntry.js\":\"02dec1542c9ff771\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/LinkedReferences.js\":\"20ce1c47ced65e1e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"bd6cee0201d20d3a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/dailyNoteDefaults.js\":\"7f932753e6c7c25b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/dataExtension.js\":\"13533b7f0965b977\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/edgeExclusions.js\":\"1bcc955703709a4d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/filterProperty.js\":\"c7f3f8ca9d000f1b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/index.js\":\"53026b0b52d89a14\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"857d10bb8acaeb5f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/inline-counts/applies.js\":\"b54c6190e65998f3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/inline-counts/countQuery.js\":\"933033f3c5b3ac03\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/inline-counts/expansionStore.js\":\"03110ba956b880bd\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/inline-counts/index.js\":\"2bbdfcdb8654c037\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"8395b3a5b5d17771\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/presentationInvalidation.js\":\"3e77aa9e07c120b3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/propertyEditorOverride.js\":\"563303a1f101e522\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/propertyFilter.js\":\"726814abd3ea8184\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/query.js\":\"f3715bffbc393cb8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/resolveFilter.js\":\"6c9c27f0c025982b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/sourceBatch.js\":\"87595c10e49cae08\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/sources.js\":\"28714fbf2d3a7c3c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/useBacklinks.js\":\"90799b0861137015\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"d2d07245e92d03ec\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/birthday/BirthdayCelebration.js\":\"bb0107f3d9ab6e2b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/birthday/BirthdayOverlay.js\":\"f418e660fbe9d6b3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/birthday/gate.js\":\"7b79964abac1f5b2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/birthday/index.js\":\"82ed935839802e21\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/birthday/wolfTheme.js\":\"1d26afae718d2a90\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-drag/BlockDragLayer.js\":\"be6347c2c9525eee\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-drag/dragController.js\":\"4243e68e2d184e67\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-drag/dropTarget.js\":\"c7bbde4f153ab906\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-drag/index.js\":\"1dabef19bfdc51fd\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-drag/projection.js\":\"82840790c0307035\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-info/BlockMetaCard.js\":\"2c767afd1089eb52\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-info/index.js\":\"8eff09ac431917cb\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-tagging/AddTagDialog.js\":\"ca91859174636bd7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"690e02b3d3f3ebce\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-tagging/TagNameIssueHint.js\":\"b29280d2b69e5362\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-tagging/addTagAction.js\":\"28c0a3e57f450de8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-tagging/appendTag.js\":\"75062df5ecf02592\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-tagging/config.js\":\"5c0def027df3dad9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-tagging/dataExtension.js\":\"f93747b54f14febd\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-tagging/index.js\":\"1df2259dec010d7e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/block-tagging/propertyEditorOverride.js\":\"f29bee5aae96a10f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/breadcrumbs/BreadcrumbList.js\":\"e960ba1afa1d7e1d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"3f9e25013111a7d5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/breadcrumbs/Breadcrumbs.js\":\"736be94ecd19e915\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"afdfd524894a7736\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"ba162dbc0f16cbd0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/breadcrumbs/index.js\":\"647d23fce3e25335\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"5f044d3a8b104964\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/character-counter/CharacterCountItem.js\":\"ad90aa18f33db983\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/character-counter/ProfilePropertyEditor.js\":\"f21d9ca0b9d81a1d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/character-counter/actions.js\":\"9c5178acdf410888\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/character-counter/blockType.js\":\"99f44434cd63bd92\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/character-counter/charCount.js\":\"700a95b053936526\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/character-counter/dataExtension.js\":\"ff4bd2807ec3975e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/character-counter/index.js\":\"a72499847fc6e3b8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/character-counter/profiles.js\":\"8f876f17359e03c4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/character-counter/properties.js\":\"3071d7f2d67d7a29\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/character-counter/subtree.js\":\"40c1e41d935d4bd3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/character-counter/textCounts.js\":\"20695c952fb2ae93\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/colemak-keybindings/index.js\":\"316a15eb3ab012c6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/command-palette/CommandPalette.js\":\"8a2318be8ff09b53\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/command-palette/HeaderItem.js\":\"5820c39cbeb5e061\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/command-palette/context.js\":\"9ba1455da4a3fd03\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/command-palette/index.js\":\"2e1e68e2e1f9426d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/command-palette/selection.js\":\"0fbb8d1a115714ef\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/command-palette/toggleStore.js\":\"670c766bab12f8e1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/command-palette/useCommandPaletteActions.js\":\"ca495e884039b806\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/contributors/ContributorBadges.js\":\"ce16ce252144e8cb\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/contributors/ProfilePicture.js\":\"27b40dac827864d4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/contributors/author.js\":\"9afcc1fe59aa0687\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/contributors/codeMirrorExtensions.js\":\"0346854008016fdf\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/contributors/dataExtension.js\":\"4fb7c595aa8e083e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/contributors/index.js\":\"2e825dfa50a84257\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/contributors/mentionAutocomplete.js\":\"a6c97888d387a438\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/contributors/processor.js\":\"3400bc11655fd482\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/contributors/profiles.js\":\"93bf31a78bdffc3a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/contributors/queries.js\":\"60e50ab744194211\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/contributors/schema.js\":\"54467b592105c457\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/contributors/useCommentAuthor.js\":\"e218036342c97ba7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"49f50146e7da0369\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/cursor-follows-scroll/followOrigin.js\":\"76d8c4b913d87182\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/cursor-follows-scroll/index.js\":\"3349050d2ce4e075\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"c4a5bd8c919dd450\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"a4559d7a05209ced\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/CalendarGrid.js\":\"975524615f688b7b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/DailyNotePicker.js\":\"b43876cd30aa460a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"da4d9495f84c45a2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/DateNavDecorator.js\":\"5e947cbb9fc3ded3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/DateScrubOverlay.js\":\"a59dc6b09f3e4154\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/DayPropertyControl.js\":\"51963527d40f194b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/DayValueReferenceControl.js\":\"db6838ad32ca72b6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/HeaderItem.js\":\"245853830e939eb4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/ReschedulePicker.js\":\"e5d2fff0f7b34879\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/SpreadDatesDialog.js\":\"e7dace18d2e16b0d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/actions.js\":\"ce15b8cca9224e7e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/blockDateAdapter.js\":\"dd29c4f97495ffd6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/calendar.js\":\"5415f7e057bdd879\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/dailyNotes.js\":\"eff17f8a0bf09e9b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/dataExtension.js\":\"0d40995589547b5d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/dateScrubActions.js\":\"30c0744fab80fe87\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/dateScrubGesture.js\":\"03f7cfd434703693\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/dateScrubGestureActions.js\":\"4f26732915ea2b52\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/dateScrubRecognizer.js\":\"dc62d02f52c00988\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/dayProperty.js\":\"a4c9a9a1e06b9891\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"d4abeb5b94a68ed1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/deletionGuard.js\":\"c19dcadab3a2adf5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/dueQuery.js\":\"9994904a1b699014\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/index.js\":\"6fa880c8d553835a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/landing.js\":\"67d5873ebe62ddfc\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/localSchema.js\":\"4fe945f9e2fcb444\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/referenceDateAdapter.js\":\"a742d510a8332ad1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/rescheduleAction.js\":\"3ee5a99005865734\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/schema.js\":\"8f6c16ad4fb8c9ce\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/spreadBlockDates.js\":\"d2f7dc69ed0039cc\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/spreadDatesAction.js\":\"bf69282b705aba53\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/today.js\":\"037894297a30f3cf\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"f8c13d9dea370733\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"751c3315023ddc52\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/data-integrity/audit.js\":\"edd6f332198ac2dd\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/data-integrity/auditAction.js\":\"8bd0a5a2fcbd6218\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/data-integrity/auditRanges.js\":\"eb739364eac4b669\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/data-integrity/diagnosticsSource.js\":\"8b6a54e6d423147f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/data-integrity/divergenceScan.js\":\"86058db2db69696f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/data-integrity/index.js\":\"55006c34a01424b3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/data-integrity/propertyChildrenChecks.js\":\"a8d02e30450622b1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/data-integrity/referencesMirror.js\":\"b962fa412965e074\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/data-integrity/rowJson.js\":\"c93e2133b57ba28e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/data-integrity/schedule.js\":\"4e9d3e46500a46df\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/data-integrity/store.js\":\"7b0791e487d1223a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-maintenance/action.js\":\"4aaeea64db1cb5ff\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-maintenance/index.js\":\"b1d030b2b3cc2341\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-maintenance/plugin.js\":\"72dcb27231b7339f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"fb213624dd5b68cc\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-mirror/actions.js\":\"442ed71a4ac2d933\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-mirror/changeMarker.js\":\"40d9997422d74f7d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-mirror/diagnostics.js\":\"47e0129a77063f4f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-mirror/fileSystemAccess.js\":\"4de6b85f296f34c4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-mirror/filenames.js\":\"7accfb7f769ce790\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-mirror/index.js\":\"7bd1de2be9c0ed97\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-mirror/mirror.js\":\"30f787f774e9a60b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-mirror/runLock.js\":\"5f2127d10075c8f7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-mirror/runtimeHealth.js\":\"c90ae02495c6d72c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-mirror/schedule.js\":\"3f9e1c2d8e993fcc\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/db-mirror/store.js\":\"fac750bea81c7065\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/default-themes/index.js\":\"0772636f04aacdb0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/default-themes/themes.js\":\"128352d3bf116789\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/diagnostics/facet.js\":\"462df5c54aa39fb5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/diagnostics/useDiagnostics.js\":\"f6ab696bc51ef97c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extension-prompts/dismissals.js\":\"ee2b927ff19876e2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extension-prompts/index.js\":\"ed0596ec68f26a86\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extension-prompts/status.js\":\"2b4e6b85e1c0938b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extension-prompts/store.js\":\"adb83015ea35c411\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"c8cacc0eb579340d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extensions-settings/ExtensionsSettings.js\":\"d20367d78b4984fb\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extensions-settings/actions.js\":\"36e439859f77095c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extensions-settings/config.js\":\"641b360fcf0f644c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extensions-settings/dataExtension.js\":\"a76ce46c6b3b44b0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extensions-settings/effect.js\":\"766500fb8b834d0f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extensions-settings/index.js\":\"c06a873d4d135c8c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extensions-settings/propertyEditorOverride.js\":\"9aaffdff3b4bcf1e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extensions-settings/useToggleTree.js\":\"511ec75478a63432\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extract-type/ExtractTypeDialog.js\":\"6547835109afe0d8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"1b9cd260b81118a9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extract-type/PropertyShapePicker.js\":\"8575969db38078bb\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extract-type/action.js\":\"4ce754ae0ca47f66\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/extract-type/index.js\":\"3910353a57b7ec5b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/find-replace/FindReplaceDialog.js\":\"4acd98938faca7db\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/find-replace/HeaderItem.js\":\"905c1479a8a613a2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/find-replace/dataExtension.js\":\"10285d687cc0400a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/find-replace/index.js\":\"19e0011be07cd93b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/find-replace/search.js\":\"b5c6e148463315c7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/find-replace/toggleStore.js\":\"eeea9b3e53ff5658\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/LocationPropertyEditor.js\":\"7ac632edabe9defd\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/MapView.js\":\"a1806a09cfeaa624\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/blockTypes.js\":\"a504bfbaaaa2608d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/codeMirrorExtensions.js\":\"799f478f00e334b5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/createOrFindPlace.js\":\"98aa0e5d0b2bb5e8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/currentLocation.js\":\"116933850e5e76ba\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/dataExtension.js\":\"33f08a833068dde1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/geoContentDecorator.js\":\"89b3c3f9a9ecd041\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/googlePlacesClient.js\":\"d3f5d4ec5d3fcdb7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/index.js\":\"937a487b9dea10fc\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/locationsPage.js\":\"ef05c51aa85e57b2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/mapViewport.js\":\"e816af2541dbb1e8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/pickCurrentLocation.js\":\"641bbfdc0d1008fe\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/placeAutocomplete.js\":\"12b387efa0950fd6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/placeNameCollision.js\":\"f4ad9a4ebfa57c5c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/properties.js\":\"4a2c7c2501d1e0cb\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/propertyEditorOverrides.js\":\"ddeb62d8e9b25794\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/query.js\":\"59be4dbbec10810c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/geo/usePlaceSearch.js\":\"57363d40956a310c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"914ffb6a04565fb2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"9327627af3a410e3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"7c3f067be5eb5c20\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/config.js\":\"6a4cd7f55afb8f64\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/dataExtension.js\":\"836ef4a677b44f32\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/facet.js\":\"6a4f3bbb6a87e50c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/grouping.js\":\"fda4a7648e5f5a5c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/index.js\":\"603925cae9e42fc1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"0c4d63cfcae4f953\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/query.js\":\"244303373ad65283\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/resolveConfig.js\":\"4a41b1fab71dd700\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"054f4084bcd9d018\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"dadec999d95e2590\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/HtmlDocumentContent.js\":\"2e9af9314206a4c2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/HtmlFrame.js\":\"02224bbedcd623e1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/actions.js\":\"f0638a5b0a650da3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/blockType.js\":\"ff2055a2dd45b49b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/confirmRunScripts.js\":\"b70dda707b03c011\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/dataExtension.js\":\"e25e965e818adb65\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/frameAnnotations.js\":\"c850d952c5286797\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/frameDocument.js\":\"1b48649e7090abf5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/frameTheme.js\":\"329fa7b6066c0383\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/index.js\":\"d6ba34e673278171\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/scriptConsent.js\":\"587d0d70fcd625f1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/sourceMap.js\":\"d6d965f537a0f56e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/html-document/useDocumentScripts.js\":\"68f33d323ae19c53\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/interaction-metrics/index.js\":\"fa71d95a0cd43e38\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/interaction-metrics/record.js\":\"551924928216ddb8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/interaction-metrics/recordStore.js\":\"25e1913356385db7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/interaction-metrics/responsiveness.js\":\"097078592bf926f7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/interaction-metrics/schedule.js\":\"a09091028b304f46\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/interaction-metrics/sessionContext.js\":\"eee8759b6febed3b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"932df550887d68bd\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"96eda5348387e49d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/keybindings-settings/actions.js\":\"cd2ec1fee8a14bc8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/keybindings-settings/config.js\":\"39dd247e4f4d3cee\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/keybindings-settings/dataExtension.js\":\"8bb22a260fb951ff\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/keybindings-settings/effect.js\":\"1c4e5796d06505a2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/keybindings-settings/index.js\":\"8b66c78e04ba547f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/keybindings-settings/keyCapture.js\":\"0c2295cec1ad7ce3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/keybindings-settings/overrideStore.js\":\"dd132f79d95d9454\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"efc377182cc70b73\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/left-sidebar/HeaderItem.js\":\"f26a37b958803622\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/left-sidebar/LeftSidebar.js\":\"1ddda2584b106f5a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/left-sidebar/actions.js\":\"5f6591b1fbe54c76\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/left-sidebar/facet.js\":\"c62f9a998c269468\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/left-sidebar/index.js\":\"61edfdfd1b070ff8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/left-sidebar/shortcuts.js\":\"2fabce66432b9103\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/left-sidebar/toggleStore.js\":\"2d301d44641b692e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/merge-blocks/MergePicker.js\":\"3b4102650b133f8d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/merge-blocks/index.js\":\"89428545df74c07d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/merge-blocks/mergeAction.js\":\"eca4ea01d96273bb\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/merge-blocks/strategy.js\":\"b99789f350f16333\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/mobile-bottom-nav/Button.js\":\"227702f12d2899d5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"9807a21effb9af9b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/mobile-bottom-nav/defaultItems.js\":\"d2dac3a92bb5ba33\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/mobile-bottom-nav/facet.js\":\"2c7c1f9375e3516b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/mobile-bottom-nav/index.js\":\"5ab5a03ed0558d4b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"b793b9639b73bf77\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/mobile-keyboard-toolbar/actions.js\":\"fe3d0fce51edd068\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"7a005a7d3f830b6a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/mobile-keyboard-toolbar/facet.js\":\"db58cdee6aed5944\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/mobile-keyboard-toolbar/index.js\":\"e837d1ea91331f90\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/move-blocks/MoveDestinationPicker.js\":\"913d915e2efd19a8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/move-blocks/blockSubtreeMembership.js\":\"503f01a486ecbf7a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/move-blocks/contextMenuItem.js\":\"9efffbbbcd049bec\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/move-blocks/index.js\":\"12f5975ef1dc443f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/move-blocks/moveAction.js\":\"73f4807aff1af4c8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/move-blocks/moveBlocks.js\":\"ba213de1a67ad130\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/move-blocks/selectionAfterMove.js\":\"5e12e53de8a9c311\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/onboarding/TutorialBanner.js\":\"84068be8bdab053c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/onboarding/action.js\":\"17f8dd844251c49c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/onboarding/bannerDismissal.js\":\"3adde26b8a628269\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/onboarding/documents/cheatSheet.js\":\"ce1b28ad5afc030b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/onboarding/index.js\":\"475c0551831f6a2a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/onboarding/keys.js\":\"65a933396b6c4057\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/onboarding/landing.js\":\"569694f14ae841fb\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/onboarding/outline.js\":\"2cc4ad982e7066d8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/onboarding/seed.js\":\"c82c89d58a381269\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/perf-monitor/PerfTrendDialog.js\":\"50e2e20ff07810a8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/perf-monitor/analyze.js\":\"bfcadc1413aeae30\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/perf-monitor/diagnosticsSource.js\":\"ae0fd0739477a9bc\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/perf-monitor/index.js\":\"ce051c1023df054a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/perf-monitor/load.js\":\"00dfcd68d25e43c3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/perf-monitor/monitorRun.js\":\"00d442a5158375a3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/perf-monitor/schedule.js\":\"c2fb066a27fb4ae7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/perf-monitor/series.js\":\"d00f3f278a698839\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/perf-monitor/store.js\":\"38e30f4268e1814f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/perf-monitor/trendAction.js\":\"b53bfd09a6542be4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/perf-monitor/verdict.js\":\"71dadd319d61ee36\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/plain-outliner/clickToEditAction.js\":\"b81c0913cb9b102b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/plain-outliner/index.js\":\"355ee2d64fb051e9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/plain-outliner/interactions.js\":\"6036c038998e7a56\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"bda7d8866aee47ef\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/properties-migration/MigrationGate.js\":\"bc18a0ed2bab515b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/properties-migration/MigrationGateDialog.js\":\"199a2da048215e19\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/properties-migration/action.js\":\"4fa58642e8921208\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/properties-migration/index.js\":\"30d7846b60cd768d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/properties-migration/localRunMessage.js\":\"83704a60dc65df73\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/properties-migration/plugin.js\":\"e82e9a477d9a33ed\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/properties-migration/progressReport.js\":\"a8e1f8fa83fb2e86\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/properties-migration/sweepProgress.js\":\"909108f7952455ba\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/property-rows/FieldRowRenderer.js\":\"df366514d67b9334\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/property-rows/ValueRowRenderer.js\":\"a567f59a774a1de3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/property-rows/actions.js\":\"755d745f7b2f1564\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/property-rows/autocomplete.js\":\"8def99d5bbfb8a12\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/property-rows/fieldRow.js\":\"ca1f4dc9d77b02dd\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/property-rows/index.js\":\"1104e2dbe382750d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/property-rows/referenceWarning.js\":\"a63f21e2d435675d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/property-rows/valueAutocomplete.js\":\"00699515d1193139\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/property-rows/valueSchema.js\":\"92666891fca464bd\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/quick-find/HeaderItem.js\":\"1d781cac9a801ff5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/quick-find/QuickFind.js\":\"f03f1432f77a575c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/quick-find/index.js\":\"3d1597bf58b0a4ff\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/quick-find/recents.js\":\"5e116efd1e1c3b63\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/quick-find/resultItems.js\":\"20cc0e66ec729b06\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/quick-find/selection.js\":\"e579dd30df12ce6f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/quick-find/toggleStore.js\":\"1b6386417ae28222\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/recents/HeaderItem.js\":\"f027b7a47db11409\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/recents/RecentsPageBlockRenderer.js\":\"93007ea825dbd3bc\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/recents/grouping.js\":\"9acc1ed687feb7df\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/recents/index.js\":\"d9cb88334c97769d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/recents/target.js\":\"e57c4b1e909774a4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/codeMirrorExtensions.js\":\"5ea0848d616ec40a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/contentPrefill.js\":\"e6bb7ebbd5e7e557\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/dataExtension.js\":\"ebf6b141f9d1a593\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/index.js\":\"4ce6bb51ffad6369\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"5cf09e393ec69b1c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/invalidation.js\":\"6c118717fdbdcee8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/localSchema.js\":\"0030a039dbd712d9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/markdown/blockrefs/index.js\":\"7c2481b7d253fdab\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"5954623e9945f9c9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/markdown/index.js\":\"6197b95f824cfb5b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/markdown/referenceNode.js\":\"0543ebd213220643\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/markdown/remark-reference-occurrences.js\":\"056ad6e77cb6de13\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"b13b54b9b5fa41a7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/markdown/wikilinks/index.js\":\"60ac33a4b53c3600\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"bc8931b373f7f1db\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"2880db69b4fae695\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/mergeRetargetProcessor.js\":\"dc9abf61b8336ba9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/parseFence.js\":\"cfea6820ff22ad7f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/referenceParser.js\":\"ef77b55b8e75f325\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/referenceProjection.js\":\"c7c456f2a9b786db\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/referencesProcessor.js\":\"a9585c3df0a53393\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/renameProcessor.js\":\"181883791c501f2f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/references/spanReplacement.js\":\"62f2a6f4b82ddb49\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/rich-paste/htmlToOutline.js\":\"522a62e65c8bfe7e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/rich-paste/index.js\":\"8a400710feda8a03\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/rich-paste/normalizeClipboardDom.js\":\"0c076d0e1f65e587\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/rich-paste/pasteDecision.js\":\"c70fa6e8c3018b2e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/action.js\":\"dafc0d1f225e4ae8\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/blockIds.js\":\"824f199f84b7b590\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/content.js\":\"53215bb06e56c56e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/effect.js\":\"b8a7f00fb97b9dea\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/ids.js\":\"eb2eec2798129d8f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/import.js\":\"867dd71cf7e38baa\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/index.js\":\"22599ed483ead895\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/plan.js\":\"5bfd34eb86d65c76\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/plugin.js\":\"db531a69c83be350\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/promotion.js\":\"884e62d119094691\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/properties.js\":\"e982b903e135be8e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/references.js\":\"030e247c2c9d21b6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/report.js\":\"d21965f5cedce93c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/roamMemo.js\":\"4729c276b2273e7b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/runtime.js\":\"f5073b5171497016\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/schemaReconciliation.js\":\"3c3c9e0324f51e19\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/srsMarkers.js\":\"bc058fb52fa01fda\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/todo.js\":\"3ff4e463bbc319f5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/typeCandidates.js\":\"60a13df49bd5c39b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/roam-import/types.js\":\"ee349712e2d976d5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/search-health/index.js\":\"b963f7734a13c314\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/search-health/store.js\":\"91f6f37d11d8fe87\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/shortcut-help/HeaderItem.js\":\"358c85cb496b338d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"423243e76e9ea675\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/shortcut-help/index.js\":\"41082dfcf6d5a02a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/shortcut-help/model.js\":\"afe2d77dc918da81\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/shortcut-help/toggleStore.js\":\"d274faf15cf79db0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/shortcut-help/useKeyInspector.js\":\"40a232382bcd8c50\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"75f448e88b4809f4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/spatial-navigation/ShellDecorator.js\":\"62fce398ce347ba1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/spatial-navigation/actions.js\":\"fc140e19142bcd20\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/spatial-navigation/exclusionsFacet.js\":\"f9fa4c94451df9c0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/spatial-navigation/index.js\":\"d73f3518f0a0e80d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/spatial-navigation/shell.js\":\"579d21941d3a730f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/spatial-navigation/surface.js\":\"67316ff40feaf8a2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/spatial-navigation/walker.js\":\"c9fb68d4b4a8ce8b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-rescheduling/RescheduleToast.js\":\"73ae3e63eafd02c3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-rescheduling/dataExtension.js\":\"42a98d98c2d6b9f6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-rescheduling/index.js\":\"d785eabab8bce5a5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-rescheduling/indicator.js\":\"a736d61144d765ef\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-rescheduling/moveSrsState.js\":\"e08988b16a073ae3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"fdc29f1514f6ecfe\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-rescheduling/scheduler.js\":\"78dd8895570319cd\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-rescheduling/schema.js\":\"199282d160eb2b53\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"94d1af844a29acf9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-rescheduling/srsClipboard.js\":\"360f602118558ad7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"e1e0154e55eec837\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/DailyNoteReviewHint.js\":\"d5c84c591c199209\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/DeckPicker.js\":\"5e0eeb6e927ac23b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/ReviewControls.js\":\"af35964c089ec67a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/ReviewDeckRenderer.js\":\"42d195f7bd55004e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/ReviewSession.js\":\"bce8b3cc8cf60d27\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/actions.js\":\"95bbd6a8bbdd2c6c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/archive.js\":\"28a1a9b59e0cc498\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/dataExtension.js\":\"4c9123ad33e0b198\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/deck.js\":\"d83782765fb4648f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/dueQuery.js\":\"9d0065cadbd74a7c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/gradeDecision.js\":\"42e295086e65f906\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/index.js\":\"3a1ec038cb3eb717\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/keyHints.js\":\"ad87187737bdfea7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/reviewCardLayout.js\":\"d80bc0d25f653470\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/reviewProgress.js\":\"095559460193ef09\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/schema.js\":\"00faaf39ee00b542\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/srs-review/useDueCards.js\":\"8b94d917e43bf237\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/startup-metrics/index.js\":\"78e81f5150effb8a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/startup-metrics/record.js\":\"18a9fe7a1b0b3318\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/storage-persistence/index.js\":\"bcd24b80f7a2abaf\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/storage-persistence/persistenceStatus.js\":\"91cb632992a0edad\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/storage-persistence/requestAction.js\":\"2f70f973d3658b27\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/supertags/TypeChipsDecorator.js\":\"1bfcbd4d1f950d9a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/supertags/codeMirrorExtensions.js\":\"d9e3a209ee24d8d9\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/supertags/index.js\":\"acffefef85b2feda\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/supertags/typeAutocomplete.js\":\"4ed10aaf1e7adf93\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"82d45de336f4a591\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/swipe-quick-actions/actions.js\":\"1a4a0c90ef5c5d9f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/swipe-quick-actions/anchor.js\":\"e2eaf1f138769e58\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/swipe-quick-actions/events.js\":\"8952617bbd1d2bfa\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/swipe-quick-actions/gestureActions.js\":\"12ab09324aaa69b1\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/swipe-quick-actions/index.js\":\"2c765e73910eaa43\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"37ddf7fc17703cf7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/sync-metrics/collect.js\":\"30beaebf432e226d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/sync-metrics/index.js\":\"53101585df70583b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/sync-metrics/record.js\":\"e5b0049b811e2b07\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/system-status/RejectionDialog.js\":\"43841bdbd921ca99\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/system-status/SystemStatusHeaderItem.js\":\"8928aa2d8543303c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/system-status/index.js\":\"634ed35aa7c3ac43\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/system-status/model.js\":\"e07d920240b0d466\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/system-status/queueCounts.js\":\"b5949ad0f3815eec\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/system-status/rejectedHelpers.js\":\"2730e1bcdc3f5c16\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/system-status/rematerializeAction.js\":\"c4713802dda0dbab\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/system-status/useHysteresis.js\":\"edc604d7764e1235\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/ColumnHeaders.js\":\"657b0fa98540cc9b\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/QueryUi.js\":\"6c394c6508eea698\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/TableLayout.js\":\"457948f144791656\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/actions.js\":\"aa679f2b862120e2\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/cellEdits.js\":\"ce31569c47d2d24e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/childrenViews.js\":\"aa538ee6fb68ce7d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/columns.js\":\"0d9c09a63cb93a17\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/controller.js\":\"401316c04fd86469\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/convert.js\":\"def106ec9ea8c827\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/dataExtension.js\":\"1507652852962ed6\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/index.js\":\"d9b12a01841d2948\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/keys.js\":\"f5790934f4a6759d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/model.js\":\"352c4c422339c53f\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/query/QueryText.js\":\"7ca965189d4a2ced\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/query/backfill.js\":\"955cd23ec0ff75b4\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/query/completion.js\":\"5b7c51e8904d7956\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/query/format.js\":\"59fc2728c0ae4b3c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/query/parse.js\":\"8b9a85add1baf508\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/query/queryValue.js\":\"94be428e357835d5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/query/registrations.js\":\"588e03f46c5d0bbe\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/query/source.js\":\"eb4883b08b90eed7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/registry.js\":\"96454a4452a45c53\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/rowGutter.js\":\"7c71d46a59e732ad\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/rowVerbs.js\":\"b464bcc70bc3d95d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/schema.js\":\"4fa7b64c66295a86\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/tables/sort.js\":\"d7b3fb8bc19495e3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/theme-toggle/effect.js\":\"7c32631de7c2f4f3\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/theme-toggle/index.js\":\"b2933a83dce619d5\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/theme-toggle/theme.js\":\"39dcc68dba4171cc\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/todo/actions.js\":\"9db2bf8a66b688ca\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/todo/dataExtension.js\":\"87d0f8bf56c4e8ad\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/todo/index.js\":\"df48d83552bcc2ca\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/todo/schema.js\":\"f4d97c3021bd4a7c\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/touch-selection/TouchSelectionLayer.js\":\"1e09a380ce5d0025\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/touch-selection/actions.js\":\"21f0d314c66b5f67\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/touch-selection/defaultItems.js\":\"59d4e9ea1f677d48\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/touch-selection/facet.js\":\"006b5317760b583e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/touch-selection/holdRecognizer.js\":\"6b8f90fe110e9c50\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/touch-selection/index.js\":\"ec049caf069c8231\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/update-indicator/UpdateIndicator.js\":\"988138b502c31fdb\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/update-indicator/index.js\":\"d6484ece28a02e90\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/update-indicator/loadTimes.js\":\"a3194bff8a810217\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/video-player/VideoNotesRenderer.js\":\"fcb8b73f54766039\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/video-player/VideoPlayerRenderer.js\":\"0684d9a1597e9a89\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/video-player/VideoTimeStamp.js\":\"ba18c551693443f7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/video-player/actions.js\":\"7fdccc89040ff3d7\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/video-player/index.js\":\"5d3c9215e36f8b65\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/video-player/markdown.js\":\"c406cdfa274d145a\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/video-player/notes.js\":\"153318fefcdf9c6e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/video-player/registry.js\":\"746f2d55933a4004\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/video-player/remark-timestamps.js\":\"feb11a4320e2f418\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/video-player/view.js\":\"8eab710de9fd3837\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/vim-link-hints/LinkHints.js\":\"d326af42adf03a4d\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/vim-link-hints/index.js\":\"f371ccdc0876b2f0\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/vim-link-hints/model.js\":\"39c88e6fbeaa4421\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/vim-link-hints/settings.js\":\"0951fbf0649f3435\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/vim-normal-mode/actions.js\":\"681cd21f5f69683e\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/vim-normal-mode/index.js\":\"d072cb98dc1b8517\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/vim-normal-mode/interactions.js\":\"0b4901db6cbfdd85\",\"/knowledge-medium/pr-preview/pr-1928/src/plugins/workspace-header/index.js\":\"062caa45492fb41e\",\"/knowledge-medium/pr-preview/pr-1928/src/registerServiceWorker.js\":\"dc69291943626001\",\"/knowledge-medium/pr-preview/pr-1928/src/requestPersistentStorage.js\":\"a147ea3fb2751d7d\",\"/knowledge-medium/pr-preview/pr-1928/src/services/authRequestDeadline.js\":\"cbe4f5a2ec2989fb\",\"/knowledge-medium/pr-preview/pr-1928/src/services/authStorage.js\":\"f5f9bf5607da7584\",\"/knowledge-medium/pr-preview/pr-1928/src/services/powersync.js\":\"2af745d521e96588\",\"/knowledge-medium/pr-preview/pr-1928/src/services/supabase.js\":\"6769e19a4e73237a\",\"/knowledge-medium/pr-preview/pr-1928/src/services/uploadErrorClassifier.js\":\"2118057f72f9c9b4\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/ActiveContexts.js\":\"d1f99c17befc9694\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/HotkeyReconciler.js\":\"915f2194ec11f01d\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/WipeLocalDataDialog.js\":\"14b9b2927df72c7e\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/actionDispatch.js\":\"ff209fe3116551a6\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/actionKeyHints.js\":\"9b782312b1cf2ba4\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/actionRefItems.js\":\"15ced168b3a90b60\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/applyKeybindingOverrides.js\":\"2ed4e4b02746b053\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/blockActions.js\":\"1ad173de77703546\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/blockMergeGesture.js\":\"ff89c81208c518df\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/canonicalizeChord.js\":\"0635310ce8a4bee2\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/defaultContexts.js\":\"502d29049cd61dea\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/defaultShortcuts.js\":\"e74a688e7cdef638\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/effectiveActions.js\":\"20bf63f7bdef253b\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/formatChord.js\":\"7ac799bef4837209\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/gestureAction.js\":\"93aa7e9e33c3a802\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/gestureBinding.js\":\"8f647470aa7ee6d8\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/holdRegistry.js\":\"71816d431625a409\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/keybindingConflicts.js\":\"387ea71f78e87061\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/keybindingOverrides.js\":\"c668bd3662a47a10\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/pointerAction.js\":\"d98fe360decc04f3\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/resolve.js\":\"2183761b8fc69d42\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/runAction.js\":\"ac864539e953f652\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/sequenceMatcher.js\":\"0db46b87b3273260\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/types.js\":\"30effdcee6146145\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/useActionContext.js\":\"b4646e7e515fd3f4\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/useActionDiscovery.js\":\"fbae2c0d6dcaaefb\",\"/knowledge-medium/pr-preview/pr-1928/src/shortcuts/utils.js\":\"e8be925a8a4f1b50\",\"/knowledge-medium/pr-preview/pr-1928/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1928/src/sw/bootStore.js\":\"067038d04a469cf7\",\"/knowledge-medium/pr-preview/pr-1928/src/sw/previewDatabases.js\":\"0835b01a7749fd37\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/byteTransform.js\":\"20b060381c3b9015\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/attachmentCleaner.js\":\"c714a0fc24c98608\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/bundle/attachmentParts.js\":\"517baa2499e40c86\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/bundle/bundleParts.js\":\"f4c4d5452292dfa0\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/bundle/bundleRecord.js\":\"d3beaae4ad777814\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/bundle/manifest.js\":\"64cb3a6196a3fbb9\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/bundle/takeBundle.js\":\"2641057fda8d0f8e\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/bundle/verifyBundle.js\":\"62c6eb0d99062669\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/cleaningStage.js\":\"dea25f482d4fde22\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/conversionKey.js\":\"87eb616e6675311e\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/conversionServer.js\":\"49b0cfc6d89a1527\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/flip.js\":\"101bbc608d38f1f4\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/flipAttempts.js\":\"2909eb01ac2a43e5\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/pages.js\":\"2fe8adc0b33ea34f\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/preflight.js\":\"91c7202fa0c59feb\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/reseal.js\":\"f29e5cd1c37da1a1\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/runConversion.js\":\"7b7eff82d94902d8\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/runLock.js\":\"39ccf8239e4f9f64\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/sealing.js\":\"b1dc831efd4cc727\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/sealingStage.js\":\"c6e084d26d0f941b\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/stage.js\":\"f26124769c8a149e\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/conversion/verifyReseal.js\":\"383d7bf70adb238d\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/aad.js\":\"38f359bf0ada2cbf\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/aead.js\":\"c679d4fcb9e26e06\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/base32.js\":\"42306e91dd5f9236\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/base64url.js\":\"9584c4c97ccaa7fa\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/binaryEnvelope.js\":\"4aa8089311a439f4\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/byteAead.js\":\"c82890eb98ee63c2\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/canary.js\":\"5a65c363ee7d6d61\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/contentHash.js\":\"dfe27692f5989f39\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/contentKey.js\":\"8cf0ae4c6c9a2193\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/derivedIdNamespace.js\":\"800529a8733e2e37\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/envelope.js\":\"cc8c3644cb6b15d7\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/hex.js\":\"428720c23a5df4f0\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/sha256Hex.js\":\"8c612446ba27f764\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/crypto/workspaceKey.js\":\"ed18515483bca893\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/keys/conversionState.js\":\"ede67cdb866c82a6\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/keys/flows/createEncryptedWorkspace.js\":\"f79ece4d3d49a07e\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/keys/flows/pastedKey.js\":\"85291df0e92eae7a\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"c145666dcea27d74\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/keys/flows/upgradeWorkspacePin.js\":\"a141a891fa07bab7\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/keys/keyStore.js\":\"478b04990381e371\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/keys/mintWorkspaceKey.js\":\"b382559c07ff29f6\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/keys/modePin.js\":\"8e00df0b55ee25d5\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/keys/openWorkspaceKeys.js\":\"149c7eb68cf7aca5\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/keys/resolveWorkspaceEntry.js\":\"e7718f0ec01e3662\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/keys/resolver.js\":\"7ecd086cb1de1bc0\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/keys/workspaceAccess.js\":\"84a4bb711ba5bd0a\",\"/knowledge-medium/pr-preview/pr-1928/src/sync/transform.js\":\"7f0721a803869c57\",\"/knowledge-medium/pr-preview/pr-1928/src/themeBootDefaults.js\":\"0121be047e7e4583\",\"/knowledge-medium/pr-preview/pr-1928/src/types.js\":\"1e559a75974d0896\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/ClientLocalSettings.js\":\"98003635beac4ba2\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/abortableSleep.js\":\"92258b0be44fcf50\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/array.js\":\"df1a91a237d95226\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/backlinkAutocomplete.js\":\"76b6f2c0aa3d97dd\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/blockCrumbs.js\":\"8b5853695007c72e\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/blockrefAutocomplete.js\":\"68f08b200ce9cceb\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/cadencedIdleJob.js\":\"3ab69041ab51410f\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/callbackSet.js\":\"7623b215c87da088\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/clientId.js\":\"45e4bafa0195dbc9\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/codemirror.js\":\"5a7ea55a7d3448fb\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/codemirrorCompletion.js\":\"0f4fd0a36d7b0d95\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/copy.js\":\"fcdd343770ec8350\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/dailyPage.js\":\"38d4022ce03b49ef\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/dbForensics.js\":\"2229c94ab252a7db\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/dbForensicsHooks.js\":\"569cabd320883eaa\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/deleteBlockThroughUi.js\":\"829b631e60a0131b\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/dialogs.js\":\"8df4bf5018e6b3d5\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/dom.js\":\"3c7815d7e1ddc469\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/downloadBlob.js\":\"358af61608c26a56\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/drawnWalk.js\":\"f1f101d6826b097d\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/exportSqliteDb.js\":\"def40fa948c5f73f\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/fileSystemAccess.js\":\"089b5d38dde84db0\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/flipSlide.js\":\"49b3793421bfe657\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/fnv1a.js\":\"1a945512b7afe676\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/formatBytes.js\":\"a047080ac2916a29\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/fuzzyRank.js\":\"97171418317d60c0\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/idbKeyedStore.js\":\"9463f3e5ce39f941\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/idleCallbackPolyfill.js\":\"df07af00af715e89\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/keyboardAwareScroll.js\":\"3380deb9222c358e\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/keyboardViewport.js\":\"43ecea0abad6884f\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/lastWorkspace.js\":\"4262e0bf04d08931\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/layoutColumns.js\":\"a72ea53c30fc2703\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/layoutSessionDom.js\":\"10a10d4964cee0cf\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/layoutSessionId.js\":\"e9e17ccc33d480df\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/linkClickGestures.js\":\"8e087d559890c5bd\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/linkTargetAutocomplete.js\":\"19f6c66d26161270\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/localDbCorruption.js\":\"8b48766dbb73af13\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/localDbRecovery.js\":\"edcd12ec517b9561\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/markdownParser.js\":\"3b4121bd9a108a97\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/memoize.js\":\"d5f5598db343a255\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/nameFieldCommit.js\":\"724c455022a6fd19\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/nameList.js\":\"0bf4fc42518eb0e3\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/navigation.js\":\"61b26ec0db1daa42\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/omnilinerNamespace.js\":\"b7e755f17ec5269a\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/opfsPageScan.js\":\"0b34333817b9d3b4\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/panelClearance.js\":\"5c9b8c12a2e14534\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/panelHistory.js\":\"7d52103d59a3c4c4\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/panelLanes.js\":\"87cf5c51564a6235\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/panelLayoutProjection.js\":\"5035eb1a3e3d8019\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/panelScrollAnchor.js\":\"32cda08b179dcfa8\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/panelUrlFlags.js\":\"4ea350f14e9ae2cb\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/platform.js\":\"faff60f13be9d8b8\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/pluralize.js\":\"4916af0e4b9a2383\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/propertyCreation.js\":\"f97435c58d985211\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/propertyNavigation.js\":\"56da9ba295d1fbdd\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/propertyValueContext.js\":\"aabceb738df97a08\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/react.js\":\"29011148ec91b0d3\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/relativeDate.js\":\"51b2663a6791c724\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/relativeTime.js\":\"6f36c2e82d324f02\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/renderScope.js\":\"758f0eb49a4daaa8\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/resolvedThenable.js\":\"26e767fd196d3b52\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/routing.js\":\"5b3e11c698f4760f\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/safeMode.js\":\"005f31b3c907b1e9\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/scheduleIdle.js\":\"cc4f5d9c6e56b5d2\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/screenWakeLock.js\":\"3b9b65fc849aa42d\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/selection.js\":\"44990a1a2fccc39f\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/softKeyboardGrab.js\":\"27df9a0f42d5f614\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/startupTimeline.js\":\"6c4039c3443311ac\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/state.js\":\"9e6eefbf50158f18\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/string.js\":\"c699b31c42c9578d\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/surfaceZoom.js\":\"01eeb1bfb5cb6e14\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/time.js\":\"0cefeb18e9b2abed\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/toast.js\":\"e96459b93a02a6f9\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/toggleStore.js\":\"2673150ace1c9609\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/untilStopped.js\":\"af55653ed3924ed2\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/userActivity.js\":\"0eeb74d8d1e0af53\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/viewTransition.js\":\"afd94d8830177dd6\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/viewport.js\":\"604803e624d9b44b\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/webLock.js\":\"02a2be20b5d03bdd\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/workspaceRecovery.js\":\"1133e33c6f55d58b\",\"/knowledge-medium/pr-preview/pr-1928/src/utils/workspaceSnapshotStore.js\":\"021afd6e71c6aa24\",\"/knowledge-medium/pr-preview/pr-1928/src/vendor/react-compiler-runtime.js\":\"765389eaeadb4e97\",\"/knowledge-medium/pr-preview/pr-1928/src/vendor/react-dom-client.js\":\"70d4eb341e57a5e7\",\"/knowledge-medium/pr-preview/pr-1928/src/vendor/react-dom-server-edge.js\":\"59cdc6181401960e\",\"/knowledge-medium/pr-preview/pr-1928/src/vendor/react-dom-server.js\":\"3c9fda5b3f750a48\",\"/knowledge-medium/pr-preview/pr-1928/src/vendor/react-dom-static-edge.js\":\"58e64e06a35916e6\",\"/knowledge-medium/pr-preview/pr-1928/src/vendor/react-dom-static.js\":\"76e1d76f718e8ea3\",\"/knowledge-medium/pr-preview/pr-1928/src/vendor/react-dom-test-utils.js\":\"1a5af6667c358735\",\"/knowledge-medium/pr-preview/pr-1928/src/vendor/react-dom.js\":\"9a0ebfc3f4e5ea0f\",\"/knowledge-medium/pr-preview/pr-1928/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1928/src/vendor/react-jsx-runtime.js\":\"ec030d2b048ec020\",\"/knowledge-medium/pr-preview/pr-1928/src/vendor/react.js\":\"49f8a1d9fb17805a\",\"/knowledge-medium/pr-preview/pr-1928/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1928/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1928/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

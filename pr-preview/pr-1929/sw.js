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
		buildId: "2b2fbdf09b7d-13c2937a",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1929/\":\"b1f6baeae7c91803\",\"/knowledge-medium/pr-preview/pr-1929/index.html\":\"b1f6baeae7c91803\",\"/knowledge-medium/pr-preview/pr-1929/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1929/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1929/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1929/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1929/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1929/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1929/app.css\":\"636abd7c6bcf3d23\",\"/knowledge-medium/pr-preview/pr-1929/assets/FacadeVFS-Db1WZEgs.js\":\"0d7bd8d4345ece74\",\"/knowledge-medium/pr-preview/pr-1929/assets/OPFSCoopSyncVFS-BxCzJimp.js\":\"b1ae54ca44e0e5dc\",\"/knowledge-medium/pr-preview/pr-1929/assets/OPFSWriteAheadVFS-DkcxUVn6.js\":\"0b1cf22d088c3734\",\"/knowledge-medium/pr-preview/pr-1929/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1929/assets/wa-sqlite-DMHKmrPm.js\":\"06ea0b5f3472a504\",\"/knowledge-medium/pr-preview/pr-1929/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1929/assets/wa-sqlite-async-B4JGmpSJ.js\":\"7422ed47c894862d\",\"/knowledge-medium/pr-preview/pr-1929/assets/worker-riD79VEZ.js\":\"f0ae0f0a0108970d\",\"/knowledge-medium/pr-preview/pr-1929/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1929/chunks/app-qNe0FKFo.js\":\"c9671b3ad7a5af7a\",\"/knowledge-medium/pr-preview/pr-1929/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1929/index.js\":\"25f89bc4674b2144\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1929/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1929/assets/AccessHandlePoolVFS-nrmbWcZD.js\":\"003e21bd7b8fca62\",\"/knowledge-medium/pr-preview/pr-1929/assets/IDBBatchAtomicVFS-CfXa-Ir3.js\":\"673197fc59fd0e32\",\"/knowledge-medium/pr-preview/pr-1929/assets/MemoryVFS-CqDp052L.js\":\"5470f3a611256254\",\"/knowledge-medium/pr-preview/pr-1929/assets/mc-wa-sqlite-Bu0xqty4.js\":\"1475ad67bbad25aa\",\"/knowledge-medium/pr-preview/pr-1929/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1929/assets/mc-wa-sqlite-async-FzngEPPQ.js\":\"172a730cb261e1f3\",\"/knowledge-medium/pr-preview/pr-1929/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1929/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1929/chunks/AccessHandlePoolVFS-QplZIBV9.js\":\"7ddc5183f28e6db0\",\"/knowledge-medium/pr-preview/pr-1929/chunks/FacadeVFS-DXN90njS.js\":\"47cdaed39278439c\",\"/knowledge-medium/pr-preview/pr-1929/chunks/IDBBatchAtomicVFS-DYHg1z4q.js\":\"466cc4a86e489333\",\"/knowledge-medium/pr-preview/pr-1929/chunks/MemoryVFS-BEqgUg9g.js\":\"66341eaab7defc8f\",\"/knowledge-medium/pr-preview/pr-1929/chunks/OPFSCoopSyncVFS-ucPqcEME.js\":\"c106940be81acb54\",\"/knowledge-medium/pr-preview/pr-1929/chunks/OPFSWriteAheadVFS-CeWByW2g.js\":\"ed97459b58411d42\",\"/knowledge-medium/pr-preview/pr-1929/chunks/Preview-CBo_rROz.js\":\"5f6b173f0c07a161\",\"/knowledge-medium/pr-preview/pr-1929/chunks/babel-BHJmTJNa.js\":\"e63d95d8ac2f299c\",\"/knowledge-medium/pr-preview/pr-1929/chunks/card-Dxdy3kmf.js\":\"79d372c63e153921\",\"/knowledge-medium/pr-preview/pr-1929/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1929/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1929/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1929/chunks/dist-DWuxHcOq.js\":\"5498f72c0f7115e2\",\"/knowledge-medium/pr-preview/pr-1929/chunks/freezeExtensionImports-r8_dQx-O.js\":\"d0c90f3f80d380a3\",\"/knowledge-medium/pr-preview/pr-1929/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1929/chunks/lib-sLsWaEIT.js\":\"54ea87940a765649\",\"/knowledge-medium/pr-preview/pr-1929/chunks/mc-wa-sqlite-CKaTnKHJ.js\":\"a62f1343c217514d\",\"/knowledge-medium/pr-preview/pr-1929/chunks/mc-wa-sqlite-async-C5cFP896.js\":\"f1ff2cef46a47ea4\",\"/knowledge-medium/pr-preview/pr-1929/chunks/react-B6Z7avog.js\":\"0f7c384365cbadf9\",\"/knowledge-medium/pr-preview/pr-1929/chunks/react-BHLxjHiB.js\":\"04a9724203cf7fae\",\"/knowledge-medium/pr-preview/pr-1929/chunks/react-C7nPFvVF.js\":\"14507d56048f8399\",\"/knowledge-medium/pr-preview/pr-1929/chunks/react-CJQXGBL4.js\":\"e2b0b44b5e02cc4d\",\"/knowledge-medium/pr-preview/pr-1929/chunks/react-D3wu-65U.js\":\"788a73aaabd56cde\",\"/knowledge-medium/pr-preview/pr-1929/chunks/react-DISiCblt.js\":\"034a0ef708ef94cc\",\"/knowledge-medium/pr-preview/pr-1929/chunks/react-DY84O2sy.js\":\"5fac03a17df1d563\",\"/knowledge-medium/pr-preview/pr-1929/chunks/react-DthSY0wE.js\":\"f4aaced0ed643033\",\"/knowledge-medium/pr-preview/pr-1929/chunks/react-dom-server-legacy.browser.production-CBKs9OjB.js\":\"f4fddc3cbfdb385c\",\"/knowledge-medium/pr-preview/pr-1929/chunks/react-dom-server.browser.production-B_zg8b8d.js\":\"79141a0329d01a8a\",\"/knowledge-medium/pr-preview/pr-1929/chunks/react-dom-server.edge.production-CahEOTjN.js\":\"61ae15e64c0a2501\",\"/knowledge-medium/pr-preview/pr-1929/chunks/server.browser-Zykh3Ne6.js\":\"e83ddf8bc416de8a\",\"/knowledge-medium/pr-preview/pr-1929/chunks/textarea-DyCnFWPp.js\":\"06f48771547873d9\",\"/knowledge-medium/pr-preview/pr-1929/chunks/ui-Dg5FQdpE.js\":\"5e26b03358900ef7\",\"/knowledge-medium/pr-preview/pr-1929/chunks/wa-sqlite-D6EDyWBY.js\":\"0137b13e8c66c89a\",\"/knowledge-medium/pr-preview/pr-1929/chunks/wa-sqlite-async-Dybhn9Zf.js\":\"6f9cf69672e04674\",\"/knowledge-medium/pr-preview/pr-1929/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1929/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1929/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1929/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1929/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1929/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1929/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1929/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1929/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1929/src/App.js\":\"db2c2ac81b2a4d52\",\"/knowledge-medium/pr-preview/pr-1929/src/appUpdate.js\":\"7b928a8eb38ea1b9\",\"/knowledge-medium/pr-preview/pr-1929/src/appVersion.js\":\"397f24b21ca61502\",\"/knowledge-medium/pr-preview/pr-1929/src/bootstrap/initialLayout.js\":\"026ae5bec1377969\",\"/knowledge-medium/pr-preview/pr-1929/src/bootstrap/openWorkspaceData.js\":\"7c949d47af412d6b\",\"/knowledge-medium/pr-preview/pr-1929/src/bootstrap/resolveWorkspace.js\":\"d1b076cc6c0e4bf4\",\"/knowledge-medium/pr-preview/pr-1929/src/bootstrap/workspaceBootstrap.js\":\"f5abdb0ef4cc607b\",\"/knowledge-medium/pr-preview/pr-1929/src/components/BlockComponent.js\":\"ce07a0e5a598be36\",\"/knowledge-medium/pr-preview/pr-1929/src/components/BlockCrumbs.js\":\"2605b9eae6dec7cf\",\"/knowledge-medium/pr-preview/pr-1929/src/components/BlockEditor.js\":\"72be71b1eff376f3\",\"/knowledge-medium/pr-preview/pr-1929/src/components/BlockLoadingPlaceholder.js\":\"e322e97b7d1feb3b\",\"/knowledge-medium/pr-preview/pr-1929/src/components/BlockProperties.js\":\"ee72f1058fc653cb\",\"/knowledge-medium/pr-preview/pr-1929/src/components/BlockSearchPicker.js\":\"24a4d0f301e49667\",\"/knowledge-medium/pr-preview/pr-1929/src/components/ConfirmBulkDeleteDialog.js\":\"4e387e19e7703c77\",\"/knowledge-medium/pr-preview/pr-1929/src/components/DividerHandle.js\":\"97fec6777074ff01\",\"/knowledge-medium/pr-preview/pr-1929/src/components/DraftEditor.js\":\"84f6a9b49582f221\",\"/knowledge-medium/pr-preview/pr-1929/src/components/GutterPill.js\":\"b22fa72d12a0b1a5\",\"/knowledge-medium/pr-preview/pr-1929/src/components/Header.js\":\"157147ddcecb137e\",\"/knowledge-medium/pr-preview/pr-1929/src/components/LazyBlockComponent.js\":\"d2f21549ab98ba56\",\"/knowledge-medium/pr-preview/pr-1929/src/components/Login.js\":\"594ed1f4b3592908\",\"/knowledge-medium/pr-preview/pr-1929/src/components/ZoomableSurface.js\":\"40dfb0cae498b9e1\",\"/knowledge-medium/pr-preview/pr-1929/src/components/editModeKeepalive.js\":\"9206132a1daf1627\",\"/knowledge-medium/pr-preview/pr-1929/src/components/propertyDisplay/PropertyDisplayScope.js\":\"e5f0a4af42f99b33\",\"/knowledge-medium/pr-preview/pr-1929/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"4c8fe89d20b2b3d6\",\"/knowledge-medium/pr-preview/pr-1929/src/components/propertyEditors/RefPropertyEditor.js\":\"5223a9aee9f5f81b\",\"/knowledge-medium/pr-preview/pr-1929/src/components/propertyEditors/RefTargetTypePicker.js\":\"0b46c637526fa2a6\",\"/knowledge-medium/pr-preview/pr-1929/src/components/propertyEditors/SelectPropertyEditor.js\":\"52990e9857102b30\",\"/knowledge-medium/pr-preview/pr-1929/src/components/propertyEditors/TypesPropertyEditor.js\":\"abce27df79f1e043\",\"/knowledge-medium/pr-preview/pr-1929/src/components/propertyEditors/defaults.js\":\"8abe8bcc49f980e3\",\"/knowledge-medium/pr-preview/pr-1929/src/components/propertyEditors/kernelValuePresets.js\":\"47ba69d6b412a626\",\"/knowledge-medium/pr-preview/pr-1929/src/components/propertyEditors/selectablePresets.js\":\"dd61b09ea6303db5\",\"/knowledge-medium/pr-preview/pr-1929/src/components/propertyEditors/typesPropertyUi.js\":\"17064b8f7b24d26f\",\"/knowledge-medium/pr-preview/pr-1929/src/components/propertyPanel/AddPropertyForm.js\":\"646e2c44b292db0d\",\"/knowledge-medium/pr-preview/pr-1929/src/components/propertyPanel/PropertyPicker.js\":\"7f03c6770fd3dc86\",\"/knowledge-medium/pr-preview/pr-1929/src/components/propertyPanel/PropertyRow.js\":\"7aedcc8fc831b98f\",\"/knowledge-medium/pr-preview/pr-1929/src/components/propertyPanel/Rows.js\":\"42b6cef2e32d9024\",\"/knowledge-medium/pr-preview/pr-1929/src/components/propertyPanel/actions.js\":\"a30dff6363f6c1cd\",\"/knowledge-medium/pr-preview/pr-1929/src/components/propertyPanel/declarationOnly.js\":\"bbc77f59e21ccfaa\",\"/knowledge-medium/pr-preview/pr-1929/src/components/propertyPanel/layout.js\":\"0f14d481b2a1eccc\",\"/knowledge-medium/pr-preview/pr-1929/src/components/propertyPanel/model.js\":\"36ba613f1f9bd431\",\"/knowledge-medium/pr-preview/pr-1929/src/components/propertyPanel/shapeUi.js\":\"3ab3e167c5acb23b\",\"/knowledge-medium/pr-preview/pr-1929/src/components/propertyPanel/shapes.js\":\"fd6e0941c9aa823a\",\"/knowledge-medium/pr-preview/pr-1929/src/components/propertyPanel/usePropertyEditingActivation.js\":\"b323697b59021a92\",\"/knowledge-medium/pr-preview/pr-1929/src/components/propertyPanel/visibility.js\":\"9e97af60dbe215b2\",\"/knowledge-medium/pr-preview/pr-1929/src/components/propertyPanelSections.js\":\"c02285ecd640a451\",\"/knowledge-medium/pr-preview/pr-1929/src/components/references/BlockEmbed.js\":\"a26ca29da8f4e1c5\",\"/knowledge-medium/pr-preview/pr-1929/src/components/references/BlockLink.js\":\"7271a3ef7e715b2f\",\"/knowledge-medium/pr-preview/pr-1929/src/components/references/BlockRef.js\":\"081673e9052c980a\",\"/knowledge-medium/pr-preview/pr-1929/src/components/references/CompactReferenceLink.js\":\"b2879856b55be927\",\"/knowledge-medium/pr-preview/pr-1929/src/components/references/ReferenceLink.js\":\"b218fb18c75f5de8\",\"/knowledge-medium/pr-preview/pr-1929/src/components/references/cycleGuard.js\":\"84da731fd572e7a6\",\"/knowledge-medium/pr-preview/pr-1929/src/components/references/cycleGuardContext.js\":\"0c8531b633ab4ef0\",\"/knowledge-medium/pr-preview/pr-1929/src/components/references/linkInteraction.js\":\"c458478e67ae8469\",\"/knowledge-medium/pr-preview/pr-1929/src/components/references/referenceLayout.js\":\"57bbff4f2aa9135c\",\"/knowledge-medium/pr-preview/pr-1929/src/components/references/useBlockRefAncestors.js\":\"094892e2c3f90774\",\"/knowledge-medium/pr-preview/pr-1929/src/components/renderer/BlockGutter.js\":\"d6c0049f51c68ab9\",\"/knowledge-medium/pr-preview/pr-1929/src/components/renderer/BlockInfoDialog.js\":\"13cf4d543658bf2a\",\"/knowledge-medium/pr-preview/pr-1929/src/components/renderer/BlockReadText.js\":\"c976398b3bf6f36f\",\"/knowledge-medium/pr-preview/pr-1929/src/components/renderer/BlockTypeBlockRenderer.js\":\"4becff8ed86616ba\",\"/knowledge-medium/pr-preview/pr-1929/src/components/renderer/BulletHoverCard.js\":\"7970437f7042b23b\",\"/knowledge-medium/pr-preview/pr-1929/src/components/renderer/CodeMirrorContentRenderer.js\":\"59acbc82587c952c\",\"/knowledge-medium/pr-preview/pr-1929/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"f4f21510a15da1b6\",\"/knowledge-medium/pr-preview/pr-1929/src/components/renderer/ColumnResizeHandles.js\":\"1d72c4d83e744994\",\"/knowledge-medium/pr-preview/pr-1929/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"0d0be9fd97d3420c\",\"/knowledge-medium/pr-preview/pr-1929/src/components/renderer/DefaultBlockRenderer.js\":\"c9670404ddb4a21f\",\"/knowledge-medium/pr-preview/pr-1929/src/components/renderer/LayoutRenderer.js\":\"8b3fea07007cb372\",\"/knowledge-medium/pr-preview/pr-1929/src/components/renderer/MarkdownContentRenderer.js\":\"6fac30f788696a34\",\"/knowledge-medium/pr-preview/pr-1929/src/components/renderer/MissingDataRenderer.js\":\"f3688818cb62b3cd\",\"/knowledge-medium/pr-preview/pr-1929/src/components/renderer/PanelRenderer.js\":\"528e6f82912c2b4c\",\"/knowledge-medium/pr-preview/pr-1929/src/components/renderer/PropertySchemaBlockRenderer.js\":\"610b001db069d5cc\",\"/knowledge-medium/pr-preview/pr-1929/src/components/renderer/TopLevelRenderer.js\":\"2b337a39fddf4bb0\",\"/knowledge-medium/pr-preview/pr-1929/src/components/renderer/blockGutterMode.js\":\"e857f20e8da0f17c\",\"/knowledge-medium/pr-preview/pr-1929/src/components/renderer/blockTitleText.js\":\"cce196b12ea17460\",\"/knowledge-medium/pr-preview/pr-1929/src/components/renderer/fieldCreationKeydown.js\":\"2f221afddae72add\",\"/knowledge-medium/pr-preview/pr-1929/src/components/renderer/layoutRootContext.js\":\"0047d52a705374d0\",\"/knowledge-medium/pr-preview/pr-1929/src/components/typeChip/TypeChip.js\":\"aa969cc1e5bdc44a\",\"/knowledge-medium/pr-preview/pr-1929/src/components/typeChip/chipStyle.js\":\"0204b08156e631af\",\"/knowledge-medium/pr-preview/pr-1929/src/components/ui/anchored-floating.js\":\"10fcecbbddab5af8\",\"/knowledge-medium/pr-preview/pr-1929/src/components/ui/button.js\":\"6decf2530bd7ba43\",\"/knowledge-medium/pr-preview/pr-1929/src/components/ui/card.js\":\"2e882ff1142cafa4\",\"/knowledge-medium/pr-preview/pr-1929/src/components/ui/checkbox.js\":\"0560e802f1677928\",\"/knowledge-medium/pr-preview/pr-1929/src/components/ui/collapsible.js\":\"bcec7c85cf5612ac\",\"/knowledge-medium/pr-preview/pr-1929/src/components/ui/command.js\":\"e38828e77604d63a\",\"/knowledge-medium/pr-preview/pr-1929/src/components/ui/context-menu.js\":\"b5bbb42e63cd95da\",\"/knowledge-medium/pr-preview/pr-1929/src/components/ui/dialog.js\":\"209dfb3c83958a73\",\"/knowledge-medium/pr-preview/pr-1929/src/components/ui/dropdown-menu.js\":\"85a737a24e09aa0a\",\"/knowledge-medium/pr-preview/pr-1929/src/components/ui/floating-listbox.js\":\"b55cb3e29983ac04\",\"/knowledge-medium/pr-preview/pr-1929/src/components/ui/index.js\":\"f6d5e487dea08254\",\"/knowledge-medium/pr-preview/pr-1929/src/components/ui/input.js\":\"ca099097a7de4971\",\"/knowledge-medium/pr-preview/pr-1929/src/components/ui/kbd.js\":\"e8617904a32b9533\",\"/knowledge-medium/pr-preview/pr-1929/src/components/ui/label.js\":\"4b0364e90f9d76d2\",\"/knowledge-medium/pr-preview/pr-1929/src/components/ui/textarea.js\":\"2043a2f44df88282\",\"/knowledge-medium/pr-preview/pr-1929/src/components/useEditModeYieldKeepalive.js\":\"55d8c7ff8f721551\",\"/knowledge-medium/pr-preview/pr-1929/src/components/util/BootFallback.js\":\"6bf958ee9cb03686\",\"/knowledge-medium/pr-preview/pr-1929/src/components/util/FocusedRowLazyMount.js\":\"1c33bb4cdb738ce2\",\"/knowledge-medium/pr-preview/pr-1929/src/components/util/LazyViewportMount.js\":\"6f1d703efbb9830f\",\"/knowledge-medium/pr-preview/pr-1929/src/components/util/LocalDbCorruptionFallback.js\":\"718a609223304ef9\",\"/knowledge-medium/pr-preview/pr-1929/src/components/util/error.js\":\"c83916c127322956\",\"/knowledge-medium/pr-preview/pr-1929/src/components/util/lazyMountRegistry.js\":\"48a78414a1cdefac\",\"/knowledge-medium/pr-preview/pr-1929/src/components/util/suspense.js\":\"1fa035ae62273bf9\",\"/knowledge-medium/pr-preview/pr-1929/src/components/workspace/CreateWorkspaceDialog.js\":\"49ce46729dcfd681\",\"/knowledge-medium/pr-preview/pr-1929/src/components/workspace/PendingInvitations.js\":\"55e56e4c6848017b\",\"/knowledge-medium/pr-preview/pr-1929/src/components/workspace/SyncProgress.js\":\"f703cdd9d2089dfd\",\"/knowledge-medium/pr-preview/pr-1929/src/components/workspace/UnlockProgress.js\":\"157d511ecf1a0c99\",\"/knowledge-medium/pr-preview/pr-1929/src/components/workspace/WorkspaceKeyGate.js\":\"6a586e642930b358\",\"/knowledge-medium/pr-preview/pr-1929/src/components/workspace/WorkspaceSettingsDialog.js\":\"f76b1d972cc74be8\",\"/knowledge-medium/pr-preview/pr-1929/src/components/workspace/WorkspaceSwitcher.js\":\"240eb4d3e6353b0d\",\"/knowledge-medium/pr-preview/pr-1929/src/components/workspace/WorkspaceSyncGate.js\":\"79dbc78f70de7206\",\"/knowledge-medium/pr-preview/pr-1929/src/components/workspace/conversion/ConversionFlow.js\":\"4b74b362a5863d6d\",\"/knowledge-medium/pr-preview/pr-1929/src/components/workspace/conversion/ConversionFlowHost.js\":\"bcc3083d95242364\",\"/knowledge-medium/pr-preview/pr-1929/src/components/workspace/conversion/EncryptionSection.js\":\"ca49acd4fd930b24\",\"/knowledge-medium/pr-preview/pr-1929/src/components/workspace/conversion/attachmentPrompts.js\":\"d05b39ef222f10e0\",\"/knowledge-medium/pr-preview/pr-1929/src/components/workspace/conversion/bundleFolderPrompts.js\":\"9e6d1158ba14e7c5\",\"/knowledge-medium/pr-preview/pr-1929/src/components/workspace/conversion/conversionFlowDeps.js\":\"774f27da0ad2073b\",\"/knowledge-medium/pr-preview/pr-1929/src/components/workspace/conversion/conversionFlowStore.js\":\"d8bb4f5e622db08e\",\"/knowledge-medium/pr-preview/pr-1929/src/components/workspace/conversion/flowUi.js\":\"f39080e5e3878e46\",\"/knowledge-medium/pr-preview/pr-1929/src/components/workspace/conversion/useConversionRun.js\":\"7a858bbb9c69bc29\",\"/knowledge-medium/pr-preview/pr-1929/src/components/workspace/keyUi.js\":\"3a77eb6c6090eba9\",\"/knowledge-medium/pr-preview/pr-1929/src/components/workspace/useCloseOnKeyLoss.js\":\"0c1424f2b22d7d04\",\"/knowledge-medium/pr-preview/pr-1929/src/components/workspace/useCloseOnServerE2ee.js\":\"d932d7427d74161b\",\"/knowledge-medium/pr-preview/pr-1929/src/components/workspace/workspaceUnlocked.js\":\"df8e51ef02897a9e\",\"/knowledge-medium/pr-preview/pr-1929/src/context/backgroundSubtree.js\":\"0744f812a2f6e364\",\"/knowledge-medium/pr-preview/pr-1929/src/context/block.js\":\"5271186803a72106\",\"/knowledge-medium/pr-preview/pr-1929/src/context/layoutWsContext.js\":\"b2f6ae0e93dae539\",\"/knowledge-medium/pr-preview/pr-1929/src/context/propertyDisplay.js\":\"bc53e0a59f45a7f1\",\"/knowledge-medium/pr-preview/pr-1929/src/context/repo.js\":\"565670ff8f29f1e5\",\"/knowledge-medium/pr-preview/pr-1929/src/data/aliasClaim.js\":\"f7ff5a48e7a1c9ff\",\"/knowledge-medium/pr-preview/pr-1929/src/data/aliasSeatNamespace.js\":\"c39bc9f83abb1bb8\",\"/knowledge-medium/pr-preview/pr-1929/src/data/api/blockData.js\":\"f589a14409b9469d\",\"/knowledge-medium/pr-preview/pr-1929/src/data/api/blockType.js\":\"05338e7e1f24d275\",\"/knowledge-medium/pr-preview/pr-1929/src/data/api/changeScope.js\":\"276c0c03ff9ce528\",\"/knowledge-medium/pr-preview/pr-1929/src/data/api/codecs.js\":\"69e2146ebd581431\",\"/knowledge-medium/pr-preview/pr-1929/src/data/api/derivedData.js\":\"e8bf74935a9951b9\",\"/knowledge-medium/pr-preview/pr-1929/src/data/api/errors.js\":\"4c6e5491c992790c\",\"/knowledge-medium/pr-preview/pr-1929/src/data/api/events.js\":\"a8b403f7ab53b21a\",\"/knowledge-medium/pr-preview/pr-1929/src/data/api/handle.js\":\"3c6c7c1d842ff184\",\"/knowledge-medium/pr-preview/pr-1929/src/data/api/index.js\":\"c1215a3a67d1f09e\",\"/knowledge-medium/pr-preview/pr-1929/src/data/api/mutator.js\":\"a8f603d6d2b879cc\",\"/knowledge-medium/pr-preview/pr-1929/src/data/api/processor.js\":\"18bb2a8d74053edd\",\"/knowledge-medium/pr-preview/pr-1929/src/data/api/propertySchema.js\":\"e47c54066d5e3b12\",\"/knowledge-medium/pr-preview/pr-1929/src/data/api/query.js\":\"eedf1740e9041879\",\"/knowledge-medium/pr-preview/pr-1929/src/data/api/sameTxProcessor.js\":\"a5de5273a9d235a8\",\"/knowledge-medium/pr-preview/pr-1929/src/data/api/schema.js\":\"3c6c7c1d842ff184\",\"/knowledge-medium/pr-preview/pr-1929/src/data/api/tx.js\":\"3c6c7c1d842ff184\",\"/knowledge-medium/pr-preview/pr-1929/src/data/api/typedBlockQuery.js\":\"89687afb4ea5455b\",\"/knowledge-medium/pr-preview/pr-1929/src/data/api/user.js\":\"85a497b2e2b76f10\",\"/knowledge-medium/pr-preview/pr-1929/src/data/api/valuePresetCore.js\":\"40efc1902ddfe558\",\"/knowledge-medium/pr-preview/pr-1929/src/data/api/valuePresets.js\":\"7245e054eb963901\",\"/knowledge-medium/pr-preview/pr-1929/src/data/attachmentCleanerIOVerb.js\":\"99fce498ff7d141a\",\"/knowledge-medium/pr-preview/pr-1929/src/data/block.js\":\"9182f2ee2071c881\",\"/knowledge-medium/pr-preview/pr-1929/src/data/blockCache.js\":\"6cd73b341d39c0b3\",\"/knowledge-medium/pr-preview/pr-1929/src/data/blockId.js\":\"633ab1fbd9cad8d2\",\"/knowledge-medium/pr-preview/pr-1929/src/data/blockLiveness.js\":\"4f97812e5d6f91e4\",\"/knowledge-medium/pr-preview/pr-1929/src/data/blockMerge.js\":\"d765aea7447e9569\",\"/knowledge-medium/pr-preview/pr-1929/src/data/blockSchema.js\":\"d999c7001b4090ea\",\"/knowledge-medium/pr-preview/pr-1929/src/data/blockTypeLookup.js\":\"bda042fd6d143228\",\"/knowledge-medium/pr-preview/pr-1929/src/data/blockTypes.js\":\"dc87b923df43b88b\",\"/knowledge-medium/pr-preview/pr-1929/src/data/childrenView.js\":\"558a2995f0e512c8\",\"/knowledge-medium/pr-preview/pr-1929/src/data/clientContext.js\":\"0b4c2ee122512b48\",\"/knowledge-medium/pr-preview/pr-1929/src/data/dbFileSiblings.js\":\"0968cd118688d217\",\"/knowledge-medium/pr-preview/pr-1929/src/data/definitionSeeds.js\":\"03576028d1a01f55\",\"/knowledge-medium/pr-preview/pr-1929/src/data/derivedIds.js\":\"40845e23b1974820\",\"/knowledge-medium/pr-preview/pr-1929/src/data/drawnSubtree.js\":\"5a12653d24208ddf\",\"/knowledge-medium/pr-preview/pr-1929/src/data/facetBridge.js\":\"ca30160670c3045c\",\"/knowledge-medium/pr-preview/pr-1929/src/data/facets.js\":\"f7cdcaf61d80c062\",\"/knowledge-medium/pr-preview/pr-1929/src/data/globalState.js\":\"5da3ce95078cb8ef\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/aliasClaimRederiveProcessor.js\":\"d13a59960051df61\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/ancestorBatch.js\":\"261d1a270b18ec60\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/blockTypeTypeifyProcessor.js\":\"166bf676cda9e8bb\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/clientSchema.js\":\"0c4a7c0995946771\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/commitPipeline.js\":\"3e4f724752383130\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/devAssertions.js\":\"6fb2ebd9a8ea3817\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/firstSync.js\":\"27163ff87e04158f\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/freshInitialLoad.js\":\"87f85f27a1e0d1c6\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/graphBackfillClaim.js\":\"34e1feb001225671\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/handleStore.js\":\"71d64b595d99b7be\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/idleMarkerJobs.js\":\"4513c8d6aeaa7bdb\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/initialDownload.js\":\"30d6b95b2040faeb\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/initializeClientDatabase.js\":\"c24af9c7c5bd49b7\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/jsonCanonical.js\":\"372fbbfea2fca9ae\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/kernelInvalidation.js\":\"06d69c05d664c22e\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/kernelProcessors.js\":\"dd8d483724fc17a2\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/kernelQueries.js\":\"4f0025c164d5a908\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/mergeTypeMembershipProcessor.js\":\"1b1f3354c16dc15a\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/normalizeReferencesProcessor.js\":\"06507516688cf411\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/poolInstrumentation.js\":\"02ed6652f91df1e2\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/processorRunner.js\":\"c1052085ff931b4f\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/propertyCellBackfill.js\":\"24412e60c5e1e043\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/propertyChildMint.js\":\"ecff7fc7bb53344f\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/propertyChildrenProcessor.js\":\"f1afe601c8b36f88\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/propertyDefinitionChangeProcessor.js\":\"380d9edf0f2a97dd\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/propertyDefinitionSynthesis.js\":\"c2a7e0bf48bf6485\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/propertyKeyScan.js\":\"49607e0f8eada90b\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/propertySchemaResolution.js\":\"bacc8c92e9255a1d\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/propertyValueEdits.js\":\"f7330a775c7ef971\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/raiseProtocol.js\":\"5f61d3e49ec836e9\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/readBatch.js\":\"b935797d887b49b2\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/refProjection.js\":\"95a26ee36869f8da\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/referenceTargetLookups.js\":\"119408115ef37cdc\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/referenceTargetProcessor.js\":\"e4c26679f9cc9761\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/replayMerge.js\":\"1b74d568c2a0d36e\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/sqlBinds.js\":\"0cb93a88255f5f75\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"e00b496627968030\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/syncObserver/arrivalProcessors.js\":\"93ee18b7dcb1aa6e\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/syncObserver/invalidate.js\":\"4adba21d92d5a4ef\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/syncObserver/materialize.js\":\"815d708e1ef98815\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/syncObserver/observer.js\":\"f8f5cb8bd3767c29\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/syncObserver/reconcile.js\":\"4a69de0ccb5b83b9\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/timingMetrics.js\":\"3de411ce296dcae5\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/treeQueries.js\":\"5541f02493078bb6\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/txEngine.js\":\"067eb35de00049a2\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/txSnapshots.js\":\"438c60ac34bf13c7\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/typedBlockQuery.js\":\"fca42cdac6925230\",\"/knowledge-medium/pr-preview/pr-1929/src/data/internals/undoManager.js\":\"a3463144dea2029b\",\"/knowledge-medium/pr-preview/pr-1929/src/data/invalidation.js\":\"80c1eb45169d9992\",\"/knowledge-medium/pr-preview/pr-1929/src/data/kernelDataExtension.js\":\"cc56ce97896b1c2d\",\"/knowledge-medium/pr-preview/pr-1929/src/data/kernelPage.js\":\"a054651f1e41c517\",\"/knowledge-medium/pr-preview/pr-1929/src/data/kernelValuePresetCores.js\":\"1eb33d22dc16a647\",\"/knowledge-medium/pr-preview/pr-1929/src/data/localDbCorruptionSignal.js\":\"016677bf4c61a1cc\",\"/knowledge-medium/pr-preview/pr-1929/src/data/localDbStorage.js\":\"aa35503b7e6164ef\",\"/knowledge-medium/pr-preview/pr-1929/src/data/localDbVfs.js\":\"a6b132fec6a750f3\",\"/knowledge-medium/pr-preview/pr-1929/src/data/localSchema.js\":\"209d23cb9b2c54af\",\"/knowledge-medium/pr-preview/pr-1929/src/data/maintenance.js\":\"5c6fe318bcbd5939\",\"/knowledge-medium/pr-preview/pr-1929/src/data/mergeProperties.js\":\"e91037702a2cdb56\",\"/knowledge-medium/pr-preview/pr-1929/src/data/metricsConsoleHook.js\":\"8be009b3b9e272af\",\"/knowledge-medium/pr-preview/pr-1929/src/data/migrationsPage.js\":\"b8453299af0b0c90\",\"/knowledge-medium/pr-preview/pr-1929/src/data/mutators.js\":\"94a75f32ab02a14c\",\"/knowledge-medium/pr-preview/pr-1929/src/data/orderKey.js\":\"b5dec61bc4935d24\",\"/knowledge-medium/pr-preview/pr-1929/src/data/orderKeyPlacement.js\":\"f9209eec2a68c085\",\"/knowledge-medium/pr-preview/pr-1929/src/data/outlineSurface.js\":\"faa63029cf69abe0\",\"/knowledge-medium/pr-preview/pr-1929/src/data/pendingEditorContent.js\":\"53c8d8c7d90be077\",\"/knowledge-medium/pr-preview/pr-1929/src/data/pendingUploadsSql.js\":\"e811ed3ed4791b08\",\"/knowledge-medium/pr-preview/pr-1929/src/data/pluginStateExtensions.js\":\"fb6a36f5f982a2b2\",\"/knowledge-medium/pr-preview/pr-1929/src/data/powerSyncLogger.js\":\"7316ef1cf795091b\",\"/knowledge-medium/pr-preview/pr-1929/src/data/projectorRuntime.js\":\"cee21c7b66b07d63\",\"/knowledge-medium/pr-preview/pr-1929/src/data/properties.js\":\"9faca488aa537b77\",\"/knowledge-medium/pr-preview/pr-1929/src/data/propertiesPage.js\":\"9aad79612524f2b3\",\"/knowledge-medium/pr-preview/pr-1929/src/data/propertyChildren.js\":\"aeb91dea5b8fa8d5\",\"/knowledge-medium/pr-preview/pr-1929/src/data/propertyDefinitionFanout.js\":\"ad93f1653efc57e2\",\"/knowledge-medium/pr-preview/pr-1929/src/data/propertyDefinitionMetadata.js\":\"aa0d174fd3313a2f\",\"/knowledge-medium/pr-preview/pr-1929/src/data/propertyDefinitionRegistry.js\":\"1bd3439554fc832f\",\"/knowledge-medium/pr-preview/pr-1929/src/data/propertyDisplayMode.js\":\"0c8c7a07bd8bace7\",\"/knowledge-medium/pr-preview/pr-1929/src/data/propertyRowCreation.js\":\"2fe9b4dd23881088\",\"/knowledge-medium/pr-preview/pr-1929/src/data/propertySchemaCreation.js\":\"8c8a6bf5fc7d86e3\",\"/knowledge-medium/pr-preview/pr-1929/src/data/propertySeeds.js\":\"adaa27763575888b\",\"/knowledge-medium/pr-preview/pr-1929/src/data/recentsPage.js\":\"7fca6349a8356023\",\"/knowledge-medium/pr-preview/pr-1929/src/data/refTargetComparableProperty.js\":\"5171931501017662\",\"/knowledge-medium/pr-preview/pr-1929/src/data/referenceBlock.js\":\"e3f3b893b2b845c5\",\"/knowledge-medium/pr-preview/pr-1929/src/data/rejectedUploads.js\":\"9820c5fc4f0f830b\",\"/knowledge-medium/pr-preview/pr-1929/src/data/releasePowerSyncConnection.js\":\"488e653edc62e0b4\",\"/knowledge-medium/pr-preview/pr-1929/src/data/repo.js\":\"ea4849865f0108c0\",\"/knowledge-medium/pr-preview/pr-1929/src/data/repoProvider.js\":\"421534f6a8515c6d\",\"/knowledge-medium/pr-preview/pr-1929/src/data/rowProperty.js\":\"280f593bc025aa6b\",\"/knowledge-medium/pr-preview/pr-1929/src/data/searchFilter.js\":\"508c2565e01f2301\",\"/knowledge-medium/pr-preview/pr-1929/src/data/seedIdentityLedger.js\":\"f08c7c5d71fdd028\",\"/knowledge-medium/pr-preview/pr-1929/src/data/stateBlocks.js\":\"c703e6aa02f663c4\",\"/knowledge-medium/pr-preview/pr-1929/src/data/structuralEditPolicy.js\":\"333ce6a6cdb841bd\",\"/knowledge-medium/pr-preview/pr-1929/src/data/structuralInsert.js\":\"96f40eaf7c591a3c\",\"/knowledge-medium/pr-preview/pr-1929/src/data/subtreeDelete.js\":\"4c60d1eaa663d241\",\"/knowledge-medium/pr-preview/pr-1929/src/data/syncStreamLock.js\":\"3a2d93a6ba1f6f82\",\"/knowledge-medium/pr-preview/pr-1929/src/data/syncedTableSqlRecognizer.js\":\"b6de3e57098c9255\",\"/knowledge-medium/pr-preview/pr-1929/src/data/syncedTableWriteGuard.js\":\"8df0e806041ff9de\",\"/knowledge-medium/pr-preview/pr-1929/src/data/targets.js\":\"5f4e5da2c94a7830\",\"/knowledge-medium/pr-preview/pr-1929/src/data/typeColors.js\":\"15c674cd87eee3bf\",\"/knowledge-medium/pr-preview/pr-1929/src/data/typeDefinitionMetadata.js\":\"44f27721b51b6765\",\"/knowledge-medium/pr-preview/pr-1929/src/data/typeDefinitionRegistry.js\":\"953105a44d13bdb4\",\"/knowledge-medium/pr-preview/pr-1929/src/data/typeExtraction.js\":\"616ccce5f9d88a7d\",\"/knowledge-medium/pr-preview/pr-1929/src/data/typeInitialValues.js\":\"7ecc81cf2c4fb06b\",\"/knowledge-medium/pr-preview/pr-1929/src/data/typePropertyGroups.js\":\"af91975564c2c718\",\"/knowledge-medium/pr-preview/pr-1929/src/data/typeSeeds.js\":\"5ca2e827317dc9ab\",\"/knowledge-medium/pr-preview/pr-1929/src/data/typeTagger.js\":\"b9313061ff61765b\",\"/knowledge-medium/pr-preview/pr-1929/src/data/typedRecords.js\":\"396a232f5fb2464c\",\"/knowledge-medium/pr-preview/pr-1929/src/data/typesPage.js\":\"c83ddd1855b2de23\",\"/knowledge-medium/pr-preview/pr-1929/src/data/userPrefs.js\":\"bf31c5a649e02598\",\"/knowledge-medium/pr-preview/pr-1929/src/data/userSchemasService.js\":\"a62352073ae6986a\",\"/knowledge-medium/pr-preview/pr-1929/src/data/userTypesService.js\":\"7b6be78531011c77\",\"/knowledge-medium/pr-preview/pr-1929/src/data/valuePresetRegistry.js\":\"2390430c04496660\",\"/knowledge-medium/pr-preview/pr-1929/src/data/visibleChildren.js\":\"659497ec13259041\",\"/knowledge-medium/pr-preview/pr-1929/src/data/workspaceConversion.js\":\"a6672b1bb591a972\",\"/knowledge-medium/pr-preview/pr-1929/src/data/workspaceFirstSync.js\":\"422a0a41cfa679f0\",\"/knowledge-medium/pr-preview/pr-1929/src/data/workspaceIdNamespace.js\":\"240865dd7ccb1664\",\"/knowledge-medium/pr-preview/pr-1929/src/data/workspaceSchema.js\":\"9c44de9b73b8577d\",\"/knowledge-medium/pr-preview/pr-1929/src/data/workspaces.js\":\"43e59331659da33e\",\"/knowledge-medium/pr-preview/pr-1929/src/data/writeAheadLog.js\":\"4da8b73543e754b0\",\"/knowledge-medium/pr-preview/pr-1929/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1929/src/editor/BlockPasteShellDecorator.js\":\"c6ca31ccd688560e\",\"/knowledge-medium/pr-preview/pr-1929/src/editor/atTrigger.js\":\"9b9da89f9e78dbac\",\"/knowledge-medium/pr-preview/pr-1929/src/editor/autocomplete.js\":\"8f419921aa6d7eae\",\"/knowledge-medium/pr-preview/pr-1929/src/editor/codeMirrorExtensions.js\":\"199c7328f33746ce\",\"/knowledge-medium/pr-preview/pr-1929/src/editor/contentFlush.js\":\"95252a470455fe83\",\"/knowledge-medium/pr-preview/pr-1929/src/editor/defaultInteractions.js\":\"70001794bb78c803\",\"/knowledge-medium/pr-preview/pr-1929/src/editor/editSettleSignal.js\":\"9f6cea9e98bd1a13\",\"/knowledge-medium/pr-preview/pr-1929/src/editor/insertImage.js\":\"49e101dc4f77e64b\",\"/knowledge-medium/pr-preview/pr-1929/src/editor/referenceCompletionRange.js\":\"116d7a68443c7e12\",\"/knowledge-medium/pr-preview/pr-1929/src/editor/referenceTargetTypes.js\":\"8f372a47a46ddd9c\",\"/knowledge-medium/pr-preview/pr-1929/src/editor/syntaxContext.js\":\"d87c20c9e9616d80\",\"/knowledge-medium/pr-preview/pr-1929/src/editor/triggerMatch.js\":\"afca0976e9d41529\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/AppRuntimeProvider.js\":\"a0ac41b6141b1015\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/BlockFocusShellDecorator.js\":\"1c19abf01ae458d5\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/ExtensionRenderBoundary.js\":\"09a528f7b85950cf\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/PanelContentRecovery.js\":\"4c701e0bbd4706c3\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/apiCatalog.js\":\"185692fc0137e471\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/appRuntimeController.js\":\"f1fbd8663f1427e1\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/approveExtensionHere.js\":\"fd169097de5c1c33\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/armedCutAppMount.js\":\"3f89a8817b771a59\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/batchableKeyedStore.js\":\"d1eae7cc80ca2912\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/blockInteraction.js\":\"2227254a1c954f77\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/blockSelectionAction.js\":\"9b5c504134421618\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/buildApprovalRecord.js\":\"aece38f73f093e4b\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/compileExtensionModule.js\":\"c7d4b5f3b6c886ce\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/compiledModuleCache.js\":\"361c5d5940fdd294\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/continuousGestures.js\":\"add1bfae34a3a00a\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/core.js\":\"7792b428bdcb12c9\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/defaultRenderers.js\":\"b2e2c16c92412e06\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/definitionFanoutAppMount.js\":\"8a5fc7fd4aaaf26c\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/dialogAppMount.js\":\"efb4e04f8584e923\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/dynamicExtensionSeeds.js\":\"3a0f3fbb439835fd\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/dynamicExtensions.js\":\"9240eef47efe2c6b\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/exampleExtensions.js\":\"c119173e0e486b34\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/extensionApprovalStatus.js\":\"c15f505c9dd585a8\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/extensionImportPolicy.js\":\"ac0b85524f0a1b8b\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/extensionLoadErrorToast.js\":\"322f3ae5d12a046b\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/extensionLoadErrors.js\":\"2455492f04d19d70\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/extensionLookup.js\":\"0487c184729bac20\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/extensionToggles.js\":\"2f1bde3799313a98\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/extensionUtilitiesCss.js\":\"4381896034f76f0f\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/kernelPageDeletionGuard.js\":\"39cd100f7d2c5e18\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/liveRuntime.js\":\"81a46f4e1f0f78b7\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/normalizeExtensionSource.js\":\"eed535c729baa094\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/openExtensionsSettings.js\":\"034127e529b8935c\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/overridesCache.js\":\"0d473ec7b8e56f82\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/pluginIds.js\":\"cbf9131814804071\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/processorRejectionToast.js\":\"2bcd5d78b49b4495\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/runtimeActions.js\":\"588847c035b931fb\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/runtimeContext.js\":\"595ac9a53732e766\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/staticAppExtensions.js\":\"72df673c68869003\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/staticDataExtensions.js\":\"e4d26c0f0ec34944\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/toastAppMount.js\":\"55aacfdd60fd696d\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/transpileExtension.js\":\"e31ac9c1d7f96b8f\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/useOverrides.js\":\"74b06c3e9c499da9\",\"/knowledge-medium/pr-preview/pr-1929/src/extensions/useShortcutSurfaceActivations.js\":\"ef03f1bee54f8a7a\",\"/knowledge-medium/pr-preview/pr-1929/src/facets/discoverToggleTree.js\":\"b1d49fd50296006f\",\"/knowledge-medium/pr-preview/pr-1929/src/facets/facet.js\":\"8b5cb0d722a07e4d\",\"/knowledge-medium/pr-preview/pr-1929/src/facets/resolveAppRuntime.js\":\"a4b4ca72516967ad\",\"/knowledge-medium/pr-preview/pr-1929/src/facets/runtimeEvents.js\":\"b7c92bbe2e3cbfa3\",\"/knowledge-medium/pr-preview/pr-1929/src/facets/togglable.js\":\"ce4f8a98cd10edfb\",\"/knowledge-medium/pr-preview/pr-1929/src/facets/variantFacet.js\":\"b119e6fa2005ec59\",\"/knowledge-medium/pr-preview/pr-1929/src/facets/verbFacet.js\":\"0abc2af4eb3411c7\",\"/knowledge-medium/pr-preview/pr-1929/src/hooks/block.js\":\"a10be6c94eb12808\",\"/knowledge-medium/pr-preview/pr-1929/src/hooks/focusedChild.js\":\"42ab537a2c680e82\",\"/knowledge-medium/pr-preview/pr-1929/src/hooks/propertySchemas.js\":\"b34aa2b6bcda35ee\",\"/knowledge-medium/pr-preview/pr-1929/src/hooks/typeRegistry.js\":\"6341864009e4168c\",\"/knowledge-medium/pr-preview/pr-1929/src/hooks/useAncestorCrumbs.js\":\"e4c8e4553e523899\",\"/knowledge-medium/pr-preview/pr-1929/src/hooks/useAutocompleteListbox.js\":\"b91e615c91126d78\",\"/knowledge-medium/pr-preview/pr-1929/src/hooks/useDebouncedSearch.js\":\"7a670c775895a7b9\",\"/knowledge-medium/pr-preview/pr-1929/src/hooks/useDebouncedValue.js\":\"564b894e9b56c83e\",\"/knowledge-medium/pr-preview/pr-1929/src/hooks/useFacetValue.js\":\"8aa9bc56c44d334c\",\"/knowledge-medium/pr-preview/pr-1929/src/hooks/useIsFocalRender.js\":\"b092184ef9a923b3\",\"/knowledge-medium/pr-preview/pr-1929/src/hooks/useIsReadOnly.js\":\"8dc4fc687029fa1c\",\"/knowledge-medium/pr-preview/pr-1929/src/hooks/useMaterializeBacklog.js\":\"25366a22cc577636\",\"/knowledge-medium/pr-preview/pr-1929/src/hooks/useMinuteClock.js\":\"d4e784775725e10d\",\"/knowledge-medium/pr-preview/pr-1929/src/hooks/usePanelLayoutProjection.js\":\"b11de7cb09daaa60\",\"/knowledge-medium/pr-preview/pr-1929/src/hooks/usePendingInvitations.js\":\"8b73c6fc485bbec6\",\"/knowledge-medium/pr-preview/pr-1929/src/hooks/useRendererRegistry.js\":\"4b0b27ba45beeb77\",\"/knowledge-medium/pr-preview/pr-1929/src/hooks/useRetainedFieldRows.js\":\"06616d67a7bb8393\",\"/knowledge-medium/pr-preview/pr-1929/src/hooks/useWorkspaces.js\":\"429e88cd4e2326fa\",\"/knowledge-medium/pr-preview/pr-1929/src/lib/utils.js\":\"0e37ddd910966f67\",\"/knowledge-medium/pr-preview/pr-1929/src/main.js\":\"494164384755b3df\",\"/knowledge-medium/pr-preview/pr-1929/src/markdown/MarkdownImage.js\":\"5952abfa31fa2d9f\",\"/knowledge-medium/pr-preview/pr-1929/src/markdown/blockSeparators.js\":\"83a6649a42a91bc3\",\"/knowledge-medium/pr-preview/pr-1929/src/markdown/context.js\":\"ea4516f0bec35f39\",\"/knowledge-medium/pr-preview/pr-1929/src/markdown/defaultMarkdownExtension.js\":\"37f7d21ed5afe851\",\"/knowledge-medium/pr-preview/pr-1929/src/markdown/extensions.js\":\"9af7bace211a83cc\",\"/knowledge-medium/pr-preview/pr-1929/src/markdown/renderMarkdownHtml.js\":\"23922f1c451580b9\",\"/knowledge-medium/pr-preview/pr-1929/src/minimal-editor.js\":\"d877bbaad2670dfc\",\"/knowledge-medium/pr-preview/pr-1929/src/paste/armedCut.js\":\"0aa55c953aaba470\",\"/knowledge-medium/pr-preview/pr-1929/src/paste/captureMediaVerb.js\":\"ad4d3c27b38039cd\",\"/knowledge-medium/pr-preview/pr-1929/src/paste/clipboard.js\":\"de77f3fe7bc2fa84\",\"/knowledge-medium/pr-preview/pr-1929/src/paste/decision.js\":\"9559fb38bcd7b988\",\"/knowledge-medium/pr-preview/pr-1929/src/paste/operations.js\":\"945790c17e4583cb\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/account-header/AccountHeaderItem.js\":\"71d5942e07a1c3a0\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/account-header/index.js\":\"a5c391f09a14dbeb\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"89ee5b89299a18c5\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-dispatch-companion/askAgent.js\":\"6fd29846374538bf\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-dispatch-companion/askedStore.js\":\"26bfd74a28937649\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"a153f8a3ca8d30ed\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-dispatch-companion/chipState.js\":\"fe3aa9403bbccb9a\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-dispatch-companion/dataExtension.js\":\"2d67648e48d4553c\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-dispatch-companion/index.js\":\"7fcb52987f979ffe\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"4ea8d30c6aaf24b2\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-dispatch-companion/retryAgent.js\":\"2883d6e71e8f5ac5\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-dispatch-companion/schema.js\":\"8c560fd67dfed422\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/AgentTokensDialog.js\":\"210d4f737d061780\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/BridgePairingDialog.js\":\"9ee16bc1b0158331\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/addMedia.js\":\"c338d63c0b8e6e09\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/agentViews/backlinks.js\":\"8dc37ac85201d48d\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/agentViews/block.js\":\"a8e9b6eb17b994d9\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/agentViews/context.js\":\"2c5702547f7d5994\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/agentViews/displayIds.js\":\"255048846d2eacee\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/agentViews/index.js\":\"4884d654801eec03\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/agentViews/outline.js\":\"bde8650956111cbf\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/agentViews/properties.js\":\"434fa9753acf4b67\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/agentViews/refs.js\":\"91275eafc20f777b\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"19ebfca38636905c\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/agentViews/search.js\":\"74878dbe69fbcc6e\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/agentViews/shared.js\":\"19d6f057b5249dc5\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"f277cd3ee24007c1\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/agentViews/text.js\":\"63a70a0dd24abda9\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/agentWrites.js\":\"5fd1be8d48e9e69d\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/authoringCatalog.js\":\"4ecb03ec05760704\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/blockRefTargets.js\":\"287e0cb851880ea8\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/bridge.js\":\"089b34c6e0b26a7d\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/bridgeLoop.js\":\"f046278c762cc88b\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/changeHistory.js\":\"7b1525f619305f73\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/commands.js\":\"de13e41c90014404\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/commentsCommands.js\":\"e22d85cc7c68e2d4\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/dataExtension.js\":\"e31cb633e85649c9\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/dataModelGuide.js\":\"1e8382aacdc33d40\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/dayPropertyInputs.js\":\"46c58a10c8c54712\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/describeRuntime.js\":\"306d9559fb1a2166\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/extensionLint.js\":\"ccce1c26932f9011\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/grainAudit.js\":\"1236ec03bddf451c\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/healthCommand.js\":\"f4a2a2cf14953011\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/index.js\":\"f1153baee6d27f32\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/presetIdentity.js\":\"8df456883b8e7ce8\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"a2e049d34d1eff06\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/readMedia.js\":\"190082e7e864d36b\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/schema.js\":\"33429c77eeae701a\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/serialization.js\":\"56c74f370c90b667\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/targets.js\":\"ddcb4273835c8d63\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/tokens.js\":\"f0b33bbb1e5221df\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/watchEvents.js\":\"95aa0c73cde9e99d\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/workspaceGuard.js\":\"c6f50ea9a58a2b16\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/agent-runtime/writeCommands.js\":\"11fdb851e2a80d01\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/alias/AliasCollisionToast.js\":\"48c442af89ad85a2\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/alias/DuplicateNameBanner.js\":\"1c7cf7c87dd0c042\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/alias/collisionMerge.js\":\"3b7d37c10cc620ab\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/alias/dataExtension.js\":\"a2c8416b04d90645\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/alias/index.js\":\"099f270e1870d4bc\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/alias/mergeCollisionAction.js\":\"643c6bb48563a959\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/alias/pageStyling.js\":\"20e9ff9e8d73fbea\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/alias/rejectionToast.js\":\"9d5ddc201105c688\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/alias/syncProcessor.js\":\"531cf7fa1c91455d\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/actions.js\":\"ea1d53af0ef38e3c\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/addComment.js\":\"6d97cf9a93091680\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/anchor.js\":\"e1f9aefddf340129\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/anchorState.js\":\"346dc88a5efa5f80\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/commentLinks.js\":\"cd0f1dbf1153b487\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/confirmThreadDeletion.js\":\"55d0bbdff4512ff9\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/container.js\":\"900d28b6e1085eb2\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/dataExtension.js\":\"161a39057b178c5a\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/deleteComment.js\":\"6178595b513ee449\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/highlights.js\":\"9e0b7205e5fad2e3\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/index.js\":\"8d00faef12cd2afb\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/linkedCommentsPill.js\":\"7c516c8345c4fc2b\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/margin.js\":\"18de2b6e08308f12\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/marginAnchorLinks.js\":\"43eb721f26ae3e3a\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/marginSchema.js\":\"5768a86a2979f781\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/newComment.js\":\"884eeda3232d4182\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/ownThreadPicker.js\":\"e426f12f6fbf1c7c\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/placement.js\":\"01e5a995355081f1\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/queries.js\":\"95b4ff89aa0378e0\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/quotePosition.js\":\"c29510964d35d633\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/quotedIn.js\":\"b8d871106c211483\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/quotedRange.js\":\"16b16d5aece9cf43\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/rangeRefs.js\":\"ddf5740829dc3291\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/readHighlights.js\":\"961cfcfe97300986\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/readSelection.js\":\"e23c41cc50b8bb53\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/readSelectionUi.js\":\"e70d5590681696d1\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/reanchor.js\":\"ed3a7dd7b9b5111b\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/schema.js\":\"a100c4d6b2018806\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/scope.js\":\"a484ea840e08200b\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/scopeThreads.js\":\"0e170365c3764b2e\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/splitRetarget.js\":\"1589c4d8be3271ab\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/suggestionCard.js\":\"03c0bfd0996c0b1e\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/suggestions.js\":\"247d078998a72410\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/summaries.js\":\"52b87c39129790f9\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/summaryBatch.js\":\"c4608f00f22136cf\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/surface.js\":\"4425c48005a43a63\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/threadNavigation.js\":\"ed7c42c707baeaec\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/threads.js\":\"aab771e56d65298b\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/ui.js\":\"df358c4748cbaa07\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/annotations/uiStore.js\":\"c217b457762dac65\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/app-intents/appIntents.js\":\"65a58f84eb8b5c5d\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/app-intents/index.js\":\"42e20661d8b45092\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/app-update-prompt/index.js\":\"9c6c0dc4575a43d0\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/app-update-prompt/status.js\":\"34b3ff083a7d47bf\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"cad1bcd37cbf5c22\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/MediaBlockRenderer.js\":\"662c8f1a345a1900\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/MediaDownLaneReplicator.js\":\"94180ab31e43be0c\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/MediaUploadReconciler.js\":\"7b08f71ea9283bb2\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/assetDownLane.js\":\"1817c9dfa9d80bbf\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/assetResolver.js\":\"94fdf44971eabb19\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/assetUpload.js\":\"59d135e5100dc601\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/attachmentCleanerIO.js\":\"0eab5cca29f22cc4\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/audit/supabaseAuditIO.js\":\"8dfab5e9b2c0a647\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/blobStore.js\":\"56615cfda0bb4068\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/browserMedia.js\":\"1094826e0a13b2e8\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/byteStore.js\":\"02bc1591fae67f49\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/cleanerIO.js\":\"df98f88ffe602588\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/cleanupAttachments.js\":\"76036ae50a74b338\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/dataExtension.js\":\"9360c0caa01d1041\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/downLane.js\":\"ab2c5960110b05ae\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/index.js\":\"c0286e7fd562abe8\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/insertImageContribution.js\":\"fdaaf2cdb043b0d2\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/laneArming.js\":\"aea2d97c620f287d\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/laneLock.js\":\"150c8ef1ed317d74\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/mediaBlock.js\":\"18f1d5f312c3c03e\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/mediaCapture.js\":\"bbcb1e1ad0615a74\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/mediaLanes.js\":\"1cf0fed0f140565b\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/mediaViewers.js\":\"062a1627dae3edf2\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/mediaViewersFacet.js\":\"d256c8048f0d71b8\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/pasteCapture.js\":\"eece5ad153b9338e\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/resolver.js\":\"1acc42713d203918\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/retryUploadsAction.js\":\"0d5b866b73709802\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/storagePaths.js\":\"062e24042ab73a01\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/uploadDrain.js\":\"ff5491bf0991d22b\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/uploadLaneStatus.js\":\"de00090ce5d921f5\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/uploadReconcile.js\":\"e0a58d58adb5d452\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/uploadRecovery.js\":\"60012ef3bfa19a47\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/uploadStore.js\":\"64c7e05614a275fe\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/attachments/useAssetObjectUrl.js\":\"2abe34aa713d3876\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"9e1aa67b8911e095\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/backlinks-view/BacklinksViewSection.js\":\"cb7595f231adba42\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/backlinks-view/facet.js\":\"abc9349802108b44\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/backlinks-view/index.js\":\"ba3dbb4646ed27c4\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/backlinks-view/prop.js\":\"6016cc25df3a03b3\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/backlinks/BacklinkFilters.js\":\"56a6f81f96f85338\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"2c21cf123600e8f5\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/backlinks/BlockEntry.js\":\"1b312bab52d33fce\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/backlinks/LinkedReferences.js\":\"6e1170117214e598\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"d01abc19ca8fc791\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/backlinks/dailyNoteDefaults.js\":\"acf85452c872dc00\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/backlinks/dataExtension.js\":\"ceeecb80233c7277\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/backlinks/edgeExclusions.js\":\"218d1617ba7db6e6\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/backlinks/filterProperty.js\":\"8ef81b858b1dc8f2\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/backlinks/index.js\":\"2605d50fe60aa0e7\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"e8724c668c01eaa6\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/backlinks/inline-counts/applies.js\":\"3b423d5475661a7d\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/backlinks/inline-counts/countQuery.js\":\"f724b201d08bbb77\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/backlinks/inline-counts/expansionStore.js\":\"f7e8d944bdfa05ef\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/backlinks/inline-counts/index.js\":\"dfefaa86d5a8f4f3\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"39dc75f63cc881c3\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/backlinks/presentationInvalidation.js\":\"e9edb0437399a68a\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/backlinks/propertyEditorOverride.js\":\"b00d24a0bb47c0be\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/backlinks/propertyFilter.js\":\"8cfcd10bf9311d69\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/backlinks/query.js\":\"41ac027273799cf9\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/backlinks/resolveFilter.js\":\"f5baf5d898783e8d\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/backlinks/sourceBatch.js\":\"e2f4b05b5d2afd6d\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/backlinks/sources.js\":\"d9159c3b9ece7d94\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/backlinks/useBacklinks.js\":\"f36c2a0278944eb9\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"fc0e3ded54a4acb0\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/birthday/BirthdayCelebration.js\":\"cedbeebdc2358733\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/birthday/BirthdayOverlay.js\":\"25e2cce94a28b15f\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/birthday/gate.js\":\"6333533d7f3549b6\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/birthday/index.js\":\"90074864cff3cf5a\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/birthday/wolfTheme.js\":\"769c50813f15b1bb\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/block-drag/BlockDragLayer.js\":\"9d621b35b58e4053\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/block-drag/dragController.js\":\"e9460c8d37b94edb\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/block-drag/dropTarget.js\":\"878d0092a614129a\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/block-drag/index.js\":\"80f7c27c18b46ec1\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/block-drag/projection.js\":\"8384dae21834b35b\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/block-info/BlockMetaCard.js\":\"a58027156e39fc97\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/block-info/index.js\":\"8748e5a786655326\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/block-tagging/AddTagDialog.js\":\"cf1dd9e77f178e6d\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"2f9bcb01768e9125\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/block-tagging/TagNameIssueHint.js\":\"a034b927a83f9f59\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/block-tagging/addTagAction.js\":\"3ba6431a297a539f\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/block-tagging/appendTag.js\":\"158c1d0ac908ce26\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/block-tagging/config.js\":\"558b94248ef1a4e7\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/block-tagging/dataExtension.js\":\"de5c05dc3e10c092\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/block-tagging/index.js\":\"07e61f33640c3a16\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/block-tagging/propertyEditorOverride.js\":\"db5f57fa9059672f\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/breadcrumbs/BreadcrumbList.js\":\"bf2dcbc835c8b504\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"5c06366ba1daa7a4\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/breadcrumbs/Breadcrumbs.js\":\"75754fd536fbd01d\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"a2d39af5e760a2bc\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"84e62580b21479f8\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/breadcrumbs/index.js\":\"e516bbeb76aa5dd6\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"bf88543c0e5bbff0\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/character-counter/CharacterCountItem.js\":\"b9a8101cbc1b3f78\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/character-counter/ProfilePropertyEditor.js\":\"d19171da336aac53\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/character-counter/actions.js\":\"077427ff86f1a1d8\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/character-counter/blockType.js\":\"0520e2a4bbe07955\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/character-counter/charCount.js\":\"925dd578223671cb\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/character-counter/dataExtension.js\":\"9291831b061f6ad8\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/character-counter/index.js\":\"1521c07dff01637e\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/character-counter/profiles.js\":\"5cd31e24ba2151e1\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/character-counter/properties.js\":\"7207fd9e9b88f0d5\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/character-counter/subtree.js\":\"cb4f8383a4f8f978\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/character-counter/textCounts.js\":\"00febb5d9195e266\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/colemak-keybindings/index.js\":\"a5edfa841d90427f\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/command-palette/CommandPalette.js\":\"48d1476d2d5c87bc\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/command-palette/HeaderItem.js\":\"a8dd36137c989111\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/command-palette/context.js\":\"06a8d672857683d7\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/command-palette/index.js\":\"c7938dd70e843147\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/command-palette/selection.js\":\"4841e055182d58aa\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/command-palette/toggleStore.js\":\"9e52e6600cb8ac14\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/command-palette/useCommandPaletteActions.js\":\"3772d0ae632915d0\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/contributors/ContributorBadges.js\":\"b9aff2da8c8ababb\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/contributors/ProfilePicture.js\":\"49f58d0008974cbb\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/contributors/author.js\":\"0c09705ef1bab99a\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/contributors/codeMirrorExtensions.js\":\"4ee749124b70ca87\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/contributors/dataExtension.js\":\"5349a16264ecbf05\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/contributors/index.js\":\"4cf05789da9900db\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/contributors/mentionAutocomplete.js\":\"c5b865139fe467fa\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/contributors/processor.js\":\"7a86a7485f13c04b\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/contributors/profiles.js\":\"b0f2f600d7490e2e\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/contributors/queries.js\":\"1734086004c47e61\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/contributors/schema.js\":\"4c99ea6035b025f8\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/contributors/useCommentAuthor.js\":\"a82ac4405195c234\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"608b19589b8081c3\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/cursor-follows-scroll/followOrigin.js\":\"046c903c4262e98c\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/cursor-follows-scroll/index.js\":\"253d2693b9e67fd5\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"cf13e3ce990b7780\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"de75b09a66d6afcb\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/daily-notes/CalendarGrid.js\":\"cb8bedf80e17c95a\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/daily-notes/DailyNotePicker.js\":\"0ccb5b34ee22eb51\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"6e9e007a09e99b0f\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/daily-notes/DateNavDecorator.js\":\"592b3f8aea0a716d\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/daily-notes/DateScrubOverlay.js\":\"c9ee6e58b405d5c3\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/daily-notes/DayPropertyControl.js\":\"43397a2b9f63f487\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/daily-notes/DayValueReferenceControl.js\":\"c11f264ceebf73fc\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/daily-notes/HeaderItem.js\":\"ed1ea51120fee381\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/daily-notes/ReschedulePicker.js\":\"2bbf8cfd964963cf\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/daily-notes/SpreadDatesDialog.js\":\"eb7715c2b8d7f395\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/daily-notes/actions.js\":\"94a44b91a6ee9ed1\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/daily-notes/blockDateAdapter.js\":\"0d4e77bc17aca6d2\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/daily-notes/calendar.js\":\"ef63bf43da129102\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/daily-notes/dailyNotes.js\":\"fe47e645d3383559\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/daily-notes/dataExtension.js\":\"5c0493ee056f754c\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/daily-notes/dateScrubActions.js\":\"0895e647cb603156\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/daily-notes/dateScrubGesture.js\":\"f9f5288b042a8e2e\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/daily-notes/dateScrubGestureActions.js\":\"9a4cccd18f40eff4\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/daily-notes/dateScrubRecognizer.js\":\"471dfb512a898f10\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/daily-notes/dayProperty.js\":\"1cc9a0af4959a19e\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"eb204fa79971a892\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/daily-notes/deletionGuard.js\":\"a6d33185734ad2f2\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/daily-notes/dueQuery.js\":\"508a0e1a5dc31eea\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/daily-notes/index.js\":\"725d2520f74116dd\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/daily-notes/landing.js\":\"170a6911d3b611c7\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/daily-notes/localSchema.js\":\"eae0ed3a9bba18e4\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/daily-notes/referenceDateAdapter.js\":\"8c984a4ce9345340\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/daily-notes/rescheduleAction.js\":\"52763f22bd9a5bcd\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/daily-notes/schema.js\":\"e668fb570a9509ad\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/daily-notes/spreadBlockDates.js\":\"631af4e4f7c2049f\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/daily-notes/spreadDatesAction.js\":\"7bd55b5d65939e54\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/daily-notes/today.js\":\"293fe5eb301a2553\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"a9f818eaadcdeb9a\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"ad81d7fa86dba6b4\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/data-integrity/audit.js\":\"81a2e4d4e5e226c7\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/data-integrity/auditAction.js\":\"8372a58521e07a39\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/data-integrity/auditRanges.js\":\"ecb926d6599d5bce\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/data-integrity/diagnosticsSource.js\":\"00164a4c863174ad\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/data-integrity/divergenceScan.js\":\"e0d18eeb5aee020d\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/data-integrity/index.js\":\"c07c3a28a386ac79\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/data-integrity/propertyChildrenChecks.js\":\"f47ed92f50710cd7\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/data-integrity/referencesMirror.js\":\"1a3477aba90f4e03\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/data-integrity/rowJson.js\":\"3ce7a76d00372d87\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/data-integrity/schedule.js\":\"80794fadae8cb639\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/data-integrity/store.js\":\"f51cb19dafb14b73\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/db-maintenance/action.js\":\"d82b5ff857c0ecb0\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/db-maintenance/index.js\":\"91c6a944aa0b0416\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/db-maintenance/plugin.js\":\"fab17a192def184a\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"54e8919d4246b943\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/db-mirror/actions.js\":\"7a599be7d8110f38\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/db-mirror/changeMarker.js\":\"46bbf6e23b31104c\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/db-mirror/diagnostics.js\":\"4d9021ef7445479c\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/db-mirror/fileSystemAccess.js\":\"71bf0bcc199e42f1\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/db-mirror/filenames.js\":\"e29614cfb7f4ad26\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/db-mirror/index.js\":\"401537bf4efe82ed\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/db-mirror/mirror.js\":\"a35f3d91786cbd58\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/db-mirror/runLock.js\":\"39c5b1e4030858bf\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/db-mirror/runtimeHealth.js\":\"eb5c4e83328a5eae\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/db-mirror/schedule.js\":\"fc60e971a49c7cd1\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/db-mirror/store.js\":\"2837926095d548fc\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/default-themes/index.js\":\"174f10c84aaf9fd0\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/default-themes/themes.js\":\"4a818a0fe3d01a74\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/diagnostics/facet.js\":\"bbc21259cf801220\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/diagnostics/useDiagnostics.js\":\"3eb51bab1b891d98\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/extension-prompts/dismissals.js\":\"323baf170d5f1ff2\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/extension-prompts/index.js\":\"e3e4de7e56b9434e\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/extension-prompts/status.js\":\"9a7d1d28eb9303cc\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/extension-prompts/store.js\":\"9b09e4d951e5cc33\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"8891af36a78ec00d\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/extensions-settings/ExtensionsSettings.js\":\"9c978c146a81fe6c\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/extensions-settings/actions.js\":\"d9562140d751a052\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/extensions-settings/config.js\":\"ccbd313c66ae127c\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/extensions-settings/dataExtension.js\":\"681694aee330db1d\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/extensions-settings/effect.js\":\"bee80e1659f5557f\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/extensions-settings/index.js\":\"4ef1707c3fbad5ed\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/extensions-settings/propertyEditorOverride.js\":\"748fc9d16e15b205\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/extensions-settings/useToggleTree.js\":\"6cdc8d20efe203e5\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/extract-type/ExtractTypeDialog.js\":\"194c3160eac66cac\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"b0d4331947b45838\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/extract-type/PropertyShapePicker.js\":\"913f98022071cdb2\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/extract-type/action.js\":\"5e189818173ec796\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/extract-type/index.js\":\"37cbaecb8b702e7f\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/find-replace/FindReplaceDialog.js\":\"ededb3c7d66d4ade\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/find-replace/HeaderItem.js\":\"4e898a357b14f2c8\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/find-replace/dataExtension.js\":\"682539296567b3ac\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/find-replace/index.js\":\"664a9cfdef77420c\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/find-replace/search.js\":\"c76d55c438b1608c\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/find-replace/toggleStore.js\":\"0750f4399bea008f\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/geo/LocationPropertyEditor.js\":\"8552d835ea760a7d\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/geo/MapView.js\":\"4a4b50af8f890534\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/geo/blockTypes.js\":\"5651a6911fc2601e\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/geo/codeMirrorExtensions.js\":\"40a6763123dcb8b5\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/geo/createOrFindPlace.js\":\"149962b04e3ae148\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/geo/currentLocation.js\":\"a9b27ccd4980f254\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/geo/dataExtension.js\":\"e75411be3fe455c6\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/geo/geoContentDecorator.js\":\"05e21a45791c782f\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/geo/googlePlacesClient.js\":\"e0f3974990cb6a25\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/geo/index.js\":\"be45ff8fae0984de\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/geo/locationsPage.js\":\"910e689ad3344081\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/geo/mapViewport.js\":\"11495e9fd6a613c1\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/geo/pickCurrentLocation.js\":\"4401bf97632a4b1a\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/geo/placeAutocomplete.js\":\"10a8062c83a686ca\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/geo/placeNameCollision.js\":\"d3f4b2e259139d4a\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/geo/properties.js\":\"b92a1c7e45627278\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/geo/propertyEditorOverrides.js\":\"69b2182ca2e4c7f8\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/geo/query.js\":\"30a79ab447ac511a\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/geo/usePlaceSearch.js\":\"ea2753c09e7abb5c\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"5e94e0844b994f94\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"dfd536e67ae136b6\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"fcad257b8742ec9e\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/grouped-backlinks/config.js\":\"383aae0eb49b3dc4\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/grouped-backlinks/dataExtension.js\":\"b5723803568a361c\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/grouped-backlinks/facet.js\":\"f10c2f6c90fc2d36\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/grouped-backlinks/grouping.js\":\"1757c6e636eb2cbc\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/grouped-backlinks/index.js\":\"65a59cc0f13387b3\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"ff40668ca67553ef\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/grouped-backlinks/query.js\":\"9208fa56ba93ab56\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/grouped-backlinks/resolveConfig.js\":\"680c3a706f3177c4\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"2b010a3cf6655355\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"5f98b0acb51f0ac7\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/html-document/HtmlDocumentContent.js\":\"a392be25f9daede9\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/html-document/HtmlFrame.js\":\"ad2a00d0bb111f2a\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/html-document/actions.js\":\"5c45358f228654c7\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/html-document/blockType.js\":\"8dacfe6cd9e0a343\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/html-document/confirmRunScripts.js\":\"6560acb6ef7d4588\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/html-document/dataExtension.js\":\"72c36fdea1206a14\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/html-document/frameAnnotations.js\":\"00ae26c011532c78\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/html-document/frameDocument.js\":\"7f24f6d5f6a2c9cc\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/html-document/frameTheme.js\":\"d25e08e5998ce109\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/html-document/index.js\":\"7cdc489593e9871c\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/html-document/scriptConsent.js\":\"4d3c0e1966bb22b8\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/html-document/sourceMap.js\":\"229cd4d0d5963275\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/html-document/useDocumentScripts.js\":\"6bb468c8c51d6225\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/interaction-metrics/index.js\":\"de7978bbb8e31fd1\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/interaction-metrics/record.js\":\"2d360e8aba61db43\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/interaction-metrics/recordStore.js\":\"ada7fd424950f026\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/interaction-metrics/responsiveness.js\":\"bf5c73e9256e3bb0\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/interaction-metrics/schedule.js\":\"2b03f41618778706\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/interaction-metrics/sessionContext.js\":\"e4853d902ae39143\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"e1b3030f727430ec\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"b0f3fb41bb452bdc\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/keybindings-settings/actions.js\":\"fede1c4bde445ee8\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/keybindings-settings/config.js\":\"326976d24c318608\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/keybindings-settings/dataExtension.js\":\"897c64179fbcc8c5\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/keybindings-settings/effect.js\":\"9c808933edaf353f\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/keybindings-settings/index.js\":\"2387e08b70151c17\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/keybindings-settings/keyCapture.js\":\"f30b456295d537ee\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/keybindings-settings/overrideStore.js\":\"4c4d2c1062f94630\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"74b5f1ceca33b2b0\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/left-sidebar/HeaderItem.js\":\"a4935288373a9cf0\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/left-sidebar/LeftSidebar.js\":\"7467f996be5493ec\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/left-sidebar/actions.js\":\"07c6703c2127cc04\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/left-sidebar/facet.js\":\"8d1ab618e217f979\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/left-sidebar/index.js\":\"8af9eb79dfcc66d7\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/left-sidebar/shortcuts.js\":\"1bf6d00b2f20dcb4\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/left-sidebar/toggleStore.js\":\"1281e7e4fe101e64\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/merge-blocks/MergePicker.js\":\"d83f94b015b0e9dc\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/merge-blocks/index.js\":\"13ee4efb3594d9c4\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/merge-blocks/mergeAction.js\":\"a70ef6bb7e1d8c50\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/merge-blocks/strategy.js\":\"4aead5c1e163edf1\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/mobile-bottom-nav/Button.js\":\"efcb6dd87ceaa15d\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"9539eb4829ae85ca\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/mobile-bottom-nav/defaultItems.js\":\"d17da924a03b4beb\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/mobile-bottom-nav/facet.js\":\"b77b624f9c58b27a\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/mobile-bottom-nav/index.js\":\"95787715bb22913b\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"ce6d3583bd8d8d7f\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/mobile-keyboard-toolbar/actions.js\":\"3b0294c55128c08d\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"7e9ba5a4c80b07fb\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/mobile-keyboard-toolbar/facet.js\":\"c9c7c06bf32bc7db\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/mobile-keyboard-toolbar/index.js\":\"d516f72606480ff2\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/move-blocks/MoveDestinationPicker.js\":\"aaa4196c82dcef66\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/move-blocks/blockSubtreeMembership.js\":\"7af3202317892c79\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/move-blocks/contextMenuItem.js\":\"e3fc953ee611982f\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/move-blocks/index.js\":\"cb26ec52aee98fdd\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/move-blocks/moveAction.js\":\"e0f78212358783a4\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/move-blocks/moveBlocks.js\":\"e81ccd379b5ee62a\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/move-blocks/selectionAfterMove.js\":\"c92a8b33080eabde\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/onboarding/TutorialBanner.js\":\"ef42984915396771\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/onboarding/action.js\":\"a7b98f157aea4aea\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/onboarding/bannerDismissal.js\":\"0a78dd3a3638cd9d\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/onboarding/documents/cheatSheet.js\":\"f1a7f606cd801a61\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/onboarding/index.js\":\"fec45298460d28e8\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/onboarding/keys.js\":\"8583a97046a9a646\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/onboarding/landing.js\":\"e2c89a49002bfd4d\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/onboarding/outline.js\":\"b9f9c31817e4bc39\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/onboarding/seed.js\":\"ca363ac4fb25cb85\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/perf-monitor/PerfTrendDialog.js\":\"de6f2ffb33e50e4f\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/perf-monitor/analyze.js\":\"51e7b20c80a7fa34\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/perf-monitor/diagnosticsSource.js\":\"ad3cc5cae7d9262c\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/perf-monitor/index.js\":\"bd2698444aa2c328\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/perf-monitor/load.js\":\"54a50453c342086b\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/perf-monitor/monitorRun.js\":\"13901d7f86e42f20\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/perf-monitor/schedule.js\":\"473767ddbc89f5ff\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/perf-monitor/series.js\":\"23d27343aae71085\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/perf-monitor/store.js\":\"5383928c84025a72\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/perf-monitor/trendAction.js\":\"7aba94a19d4353a3\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/perf-monitor/verdict.js\":\"f9d5e4b06710079d\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/plain-outliner/clickToEditAction.js\":\"7cc34673529868a2\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/plain-outliner/index.js\":\"e756bf5dde12fceb\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/plain-outliner/interactions.js\":\"20d9138c7c4d4849\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"1fb5775b4b971a6f\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/properties-migration/MigrationGate.js\":\"68ca49b1bae8f64d\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/properties-migration/MigrationGateDialog.js\":\"a6c562337be19aca\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/properties-migration/action.js\":\"ff84812aae82f42d\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/properties-migration/index.js\":\"832d03e9b3c12943\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/properties-migration/localRunMessage.js\":\"4733fffdea95189f\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/properties-migration/plugin.js\":\"921233f5075d5d65\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/properties-migration/progressReport.js\":\"c1786cbef80d750e\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/properties-migration/sweepProgress.js\":\"265a08fef7a77a6b\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/property-rows/FieldRowRenderer.js\":\"e75e75782cbc9ea1\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/property-rows/ValueRowRenderer.js\":\"0e6f9140ed609169\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/property-rows/actions.js\":\"b9e94e569ed86c14\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/property-rows/autocomplete.js\":\"da073da857979ba2\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/property-rows/fieldRow.js\":\"75cdde143823cfa0\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/property-rows/index.js\":\"20c6c55257e8def3\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/property-rows/referenceWarning.js\":\"314375fc257637e5\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/property-rows/valueAutocomplete.js\":\"883a2a0844dcc61f\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/property-rows/valueSchema.js\":\"b244a703341d4050\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/quick-find/HeaderItem.js\":\"8076fdcf5fd2d3b8\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/quick-find/QuickFind.js\":\"cc03ff7b4bd0f83f\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/quick-find/index.js\":\"23288867fc2ebd1c\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/quick-find/recents.js\":\"cb66f3f24bf16c8b\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/quick-find/resultItems.js\":\"738b7c3bf05b0870\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/quick-find/selection.js\":\"28da6bb8b9888c80\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/quick-find/toggleStore.js\":\"289212c82853a1d4\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/recents/HeaderItem.js\":\"e81ae9ba1013be89\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/recents/RecentsPageBlockRenderer.js\":\"2783899406e5e03c\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/recents/grouping.js\":\"401e210961384601\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/recents/index.js\":\"59b0d340df6a001b\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/recents/target.js\":\"202776dd7aced1a0\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/references/codeMirrorExtensions.js\":\"a8c2b2597be7f0f7\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/references/contentPrefill.js\":\"465993c5b7e33fa4\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/references/dataExtension.js\":\"0d612ba781230ce3\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/references/index.js\":\"97dbc61e57318433\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"95f46ca3809a9117\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/references/invalidation.js\":\"55675bd42d960ea5\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/references/localSchema.js\":\"4e774647fa50491b\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/references/markdown/blockrefs/index.js\":\"d07c617666c56a95\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"067f528b9f948667\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/references/markdown/index.js\":\"bc4ecdb1872295f9\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/references/markdown/referenceNode.js\":\"483d37910f4da34e\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/references/markdown/remark-reference-occurrences.js\":\"2876046eedfdf596\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"2d1ab49a3961467e\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/references/markdown/wikilinks/index.js\":\"8e119f52cae55b2f\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"15fb90c47e42455a\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"2f14ccb27933df16\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/references/mergeRetargetProcessor.js\":\"890e7a5b2189001c\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/references/parseFence.js\":\"f109317a7d1e3bf6\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/references/referenceParser.js\":\"945f205ec01c407b\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/references/referenceProjection.js\":\"92ee57a38f36a751\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/references/referencesProcessor.js\":\"bbe209ef949b8d9c\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/references/renameProcessor.js\":\"35ec6007fc61bc51\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/references/spanReplacement.js\":\"0139987cdc748ad9\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/rich-paste/htmlToOutline.js\":\"64cb2a0acef10806\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/rich-paste/index.js\":\"003ed56134e2e2c7\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/rich-paste/normalizeClipboardDom.js\":\"175d91e6ea4677ac\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/rich-paste/pasteDecision.js\":\"f1fb65ca184f31d8\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/roam-import/action.js\":\"81d12fbc41557469\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/roam-import/blockIds.js\":\"70803847fd3dcc31\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/roam-import/content.js\":\"26c876e3aa5a4e29\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/roam-import/effect.js\":\"aa5a7e606efb6cf1\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/roam-import/ids.js\":\"a1ca55263b4135bb\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/roam-import/import.js\":\"42bcd9c5740b7d1b\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/roam-import/index.js\":\"2c6f21600dd18f89\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/roam-import/plan.js\":\"ee1682eba441eb55\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/roam-import/plugin.js\":\"4568072bd18c2ec6\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/roam-import/promotion.js\":\"adec736cd0ed1ecb\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/roam-import/properties.js\":\"3bf84d52f2de4adf\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/roam-import/references.js\":\"1b878b51a5a2e0e0\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/roam-import/report.js\":\"02dad65b517bed03\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/roam-import/roamMemo.js\":\"54609cac8d581ff3\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/roam-import/runtime.js\":\"b92b60147c6b568b\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/roam-import/schemaReconciliation.js\":\"5ad1d1ece43da613\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/roam-import/srsMarkers.js\":\"b274b06760872845\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/roam-import/todo.js\":\"acc4fedfc309f9b6\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/roam-import/typeCandidates.js\":\"419c6d14edb037fe\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/roam-import/types.js\":\"db5fb79c44908551\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/search-health/index.js\":\"ae00face6482f2a9\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/search-health/store.js\":\"8c360777ed148bf9\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/shortcut-help/HeaderItem.js\":\"710d96f3ed81a3ba\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"879b7132ce8e28e6\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/shortcut-help/index.js\":\"15659e8a7936953c\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/shortcut-help/model.js\":\"095f84fa865404ec\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/shortcut-help/toggleStore.js\":\"b1814dba9dd8958b\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/shortcut-help/useKeyInspector.js\":\"7f9989dd79c4da73\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"a71390a594f158e6\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/spatial-navigation/ShellDecorator.js\":\"d3621cf8b8809a00\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/spatial-navigation/actions.js\":\"4bf960d8bdac29a0\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/spatial-navigation/exclusionsFacet.js\":\"05432d4865570d3e\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/spatial-navigation/index.js\":\"3e2adee55d50375c\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/spatial-navigation/shell.js\":\"ab9359e9d3254888\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/spatial-navigation/surface.js\":\"8fb181287b870480\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/spatial-navigation/walker.js\":\"1f725d77580d861f\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/srs-rescheduling/RescheduleToast.js\":\"46674ad98aa41e03\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/srs-rescheduling/dataExtension.js\":\"0387a7bbc28d4736\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/srs-rescheduling/index.js\":\"83843befc8533b44\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/srs-rescheduling/indicator.js\":\"a9f75010aff6a433\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/srs-rescheduling/moveSrsState.js\":\"c4a014007948ecaa\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"9d117297382e370d\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/srs-rescheduling/scheduler.js\":\"f690863eb06917b8\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/srs-rescheduling/schema.js\":\"badc7e15c7bf0f10\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"d21762b2ef094903\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/srs-rescheduling/srsClipboard.js\":\"016b3f197d278a47\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"1057077e5a994c8b\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/srs-review/DailyNoteReviewHint.js\":\"5159f536b2edf3b5\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/srs-review/DeckPicker.js\":\"85f015a096866d15\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/srs-review/ReviewControls.js\":\"d22edb3a00fd7493\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/srs-review/ReviewDeckRenderer.js\":\"4e2d2296ec2c3ccd\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/srs-review/ReviewSession.js\":\"983aec1636926888\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/srs-review/actions.js\":\"2ea29cb5cdeac4a0\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/srs-review/archive.js\":\"6bf1b11df0b02d71\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/srs-review/dataExtension.js\":\"c531c828aa718499\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/srs-review/deck.js\":\"1128ce773ee915a2\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/srs-review/dueQuery.js\":\"c912ef8eb1cd96de\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/srs-review/gradeDecision.js\":\"d9acc8da80fbe888\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/srs-review/index.js\":\"4a6e68c91e5dc60b\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/srs-review/keyHints.js\":\"f6c8f4031c80d242\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/srs-review/reviewCardLayout.js\":\"4ce7edd9f84ee934\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/srs-review/reviewProgress.js\":\"4bfa53e0af9a9fe7\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/srs-review/schema.js\":\"d128fac00f726105\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/srs-review/useDueCards.js\":\"736d8d2a35064935\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/startup-metrics/index.js\":\"c4b871e60509d09d\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/startup-metrics/record.js\":\"3fc9575659170eb7\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/storage-persistence/index.js\":\"ddd03ef640714257\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/storage-persistence/persistenceStatus.js\":\"cff21607ab2870d8\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/storage-persistence/requestAction.js\":\"d778386c34c914a1\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/supertags/TypeChipsDecorator.js\":\"b425eb0be2fcfa27\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/supertags/codeMirrorExtensions.js\":\"157184c58b04b4a5\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/supertags/index.js\":\"7502da0fd37c737f\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/supertags/typeAutocomplete.js\":\"626cd606645f01a1\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"81d7ff7ce3cf09bd\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/swipe-quick-actions/actions.js\":\"3a6b614981ccdc6c\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/swipe-quick-actions/anchor.js\":\"183cbf041e2f8e20\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/swipe-quick-actions/events.js\":\"d3357ffbb0db18f5\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/swipe-quick-actions/gestureActions.js\":\"ab292afd6aaafa19\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/swipe-quick-actions/index.js\":\"f0df1d2c962f461f\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"2fe1b7944dff508b\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/sync-metrics/collect.js\":\"9d9a888bc300efe8\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/sync-metrics/index.js\":\"9f64b46cfcbd7692\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/sync-metrics/record.js\":\"332f33f95b12040e\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/system-status/RejectionDialog.js\":\"6a005dd513332ff6\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/system-status/SystemStatusHeaderItem.js\":\"e1897a5d82b3e987\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/system-status/index.js\":\"5c4c1eb191dbc3e9\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/system-status/model.js\":\"6ccc7ef18790b882\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/system-status/queueCounts.js\":\"e6136e779c2b434a\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/system-status/rejectedHelpers.js\":\"0f3d48fd57b9434d\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/system-status/rematerializeAction.js\":\"0587d4e719036728\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/system-status/useHysteresis.js\":\"b65e9a6525b79cc7\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/tables/ColumnHeaders.js\":\"282a47b2663a7b83\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/tables/QueryUi.js\":\"7c2ed297d6d9e620\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/tables/TableLayout.js\":\"73cd112b7e5db50e\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/tables/actions.js\":\"033591bd06548113\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/tables/cellEdits.js\":\"6fc283bbe4e7218e\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/tables/childrenViews.js\":\"fd7af19936667d97\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/tables/columns.js\":\"ca728582a578f861\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/tables/controller.js\":\"b854821286b7fcba\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/tables/convert.js\":\"e2826948ffca9e50\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/tables/dataExtension.js\":\"e9067fda10701539\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/tables/index.js\":\"7fc0c233aa10247c\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/tables/keys.js\":\"e4ed0193eacc963e\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/tables/model.js\":\"5224bf1be279ffb3\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/tables/query/QueryText.js\":\"ef9a1bb3760eb671\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/tables/query/backfill.js\":\"a4e8054ecdd25f7d\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/tables/query/completion.js\":\"c8aa654854d9dad7\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/tables/query/format.js\":\"c02b4f72ad61e593\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/tables/query/parse.js\":\"f6626c5b2106a83c\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/tables/query/queryValue.js\":\"baeed1aec4c502ce\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/tables/query/registrations.js\":\"c2313e0189f4c59c\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/tables/query/source.js\":\"23bd21e409070a1b\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/tables/registry.js\":\"d7450ecf394b96f8\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/tables/rowGutter.js\":\"894ba4533733f189\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/tables/rowVerbs.js\":\"d060fee17ef64aa6\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/tables/schema.js\":\"b56412107d3a67f2\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/tables/sort.js\":\"baea00ae00239ac3\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/theme-toggle/effect.js\":\"1ad1cbc7dbe680dc\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/theme-toggle/index.js\":\"bd14b45ae5f1927e\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/theme-toggle/theme.js\":\"a2fd47616e1366bf\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/todo/actions.js\":\"54c231f9eb232157\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/todo/dataExtension.js\":\"a830ad1567202fdb\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/todo/index.js\":\"f3c2520b3a1c9b02\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/todo/schema.js\":\"a55fad1bf217c696\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/touch-selection/TouchSelectionLayer.js\":\"4a270d7a2b092f42\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/touch-selection/actions.js\":\"a56e9c4bf1fcd46e\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/touch-selection/defaultItems.js\":\"2333ddf6a2ca4226\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/touch-selection/facet.js\":\"b23c507f99791ee3\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/touch-selection/holdRecognizer.js\":\"ac1bd8faa322fd9d\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/touch-selection/index.js\":\"a13178dcaf2f8afa\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/update-indicator/UpdateIndicator.js\":\"55f18b20f67adaeb\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/update-indicator/index.js\":\"5b0d29b55ff7fb28\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/update-indicator/loadTimes.js\":\"71aea485ba67b738\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/video-player/VideoNotesRenderer.js\":\"c4392524f15a6d36\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/video-player/VideoPlayerRenderer.js\":\"a5659a263e96540a\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/video-player/VideoTimeStamp.js\":\"12f2545da01d29bf\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/video-player/actions.js\":\"b83a0acbcfb8e36f\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/video-player/index.js\":\"add1f82e18f972cf\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/video-player/markdown.js\":\"c5630fd2fa54c13a\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/video-player/notes.js\":\"f1dca9a92165dc2d\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/video-player/registry.js\":\"d68ac44f3b8d76d5\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/video-player/remark-timestamps.js\":\"8208a60956427913\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/video-player/view.js\":\"1c6c87183b3f714e\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/vim-link-hints/LinkHints.js\":\"0b3b600150fe886b\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/vim-link-hints/index.js\":\"8b89d0b97aa4329d\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/vim-link-hints/model.js\":\"6dbebf6f0ea50246\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/vim-link-hints/settings.js\":\"ae59e268f6984f0b\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/vim-normal-mode/actions.js\":\"d9783f5d75e5eab8\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/vim-normal-mode/index.js\":\"71865106b6ea7d56\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/vim-normal-mode/interactions.js\":\"3114ca8b47111799\",\"/knowledge-medium/pr-preview/pr-1929/src/plugins/workspace-header/index.js\":\"e41c09a46ab5961c\",\"/knowledge-medium/pr-preview/pr-1929/src/registerServiceWorker.js\":\"09381ba99f9522f4\",\"/knowledge-medium/pr-preview/pr-1929/src/requestPersistentStorage.js\":\"80366c1fa0a77bfd\",\"/knowledge-medium/pr-preview/pr-1929/src/services/authRequestDeadline.js\":\"6b5325af347d9208\",\"/knowledge-medium/pr-preview/pr-1929/src/services/authStorage.js\":\"2f289a9b6bce83b2\",\"/knowledge-medium/pr-preview/pr-1929/src/services/powersync.js\":\"13166394c0171670\",\"/knowledge-medium/pr-preview/pr-1929/src/services/supabase.js\":\"b683e4f5b09f9998\",\"/knowledge-medium/pr-preview/pr-1929/src/services/uploadErrorClassifier.js\":\"aaf48646c9b42ae6\",\"/knowledge-medium/pr-preview/pr-1929/src/shortcuts/ActiveContexts.js\":\"361c221e31421336\",\"/knowledge-medium/pr-preview/pr-1929/src/shortcuts/HotkeyReconciler.js\":\"927ce063a98299f1\",\"/knowledge-medium/pr-preview/pr-1929/src/shortcuts/WipeLocalDataDialog.js\":\"a5aa2e8003d0e057\",\"/knowledge-medium/pr-preview/pr-1929/src/shortcuts/actionDispatch.js\":\"a900d3e83a8703fe\",\"/knowledge-medium/pr-preview/pr-1929/src/shortcuts/actionKeyHints.js\":\"e44f838f207cf009\",\"/knowledge-medium/pr-preview/pr-1929/src/shortcuts/actionRefItems.js\":\"1b13fdb804e0d3fd\",\"/knowledge-medium/pr-preview/pr-1929/src/shortcuts/applyKeybindingOverrides.js\":\"8e1ce4ef8b520454\",\"/knowledge-medium/pr-preview/pr-1929/src/shortcuts/blockActions.js\":\"f64b315f2aa0184e\",\"/knowledge-medium/pr-preview/pr-1929/src/shortcuts/blockMergeGesture.js\":\"b7ba230ead4554cb\",\"/knowledge-medium/pr-preview/pr-1929/src/shortcuts/canonicalizeChord.js\":\"76806890bfa22ad5\",\"/knowledge-medium/pr-preview/pr-1929/src/shortcuts/defaultContexts.js\":\"be9e5b141a24bf5d\",\"/knowledge-medium/pr-preview/pr-1929/src/shortcuts/defaultShortcuts.js\":\"90557e9e0aa0939c\",\"/knowledge-medium/pr-preview/pr-1929/src/shortcuts/effectiveActions.js\":\"7524f12c93f61730\",\"/knowledge-medium/pr-preview/pr-1929/src/shortcuts/formatChord.js\":\"c473492410a9554a\",\"/knowledge-medium/pr-preview/pr-1929/src/shortcuts/gestureAction.js\":\"b41950e9532bb942\",\"/knowledge-medium/pr-preview/pr-1929/src/shortcuts/gestureBinding.js\":\"5345f07ac5e73aec\",\"/knowledge-medium/pr-preview/pr-1929/src/shortcuts/holdRegistry.js\":\"da0ad7752a05b29a\",\"/knowledge-medium/pr-preview/pr-1929/src/shortcuts/keybindingConflicts.js\":\"3bd7879d9d351b8e\",\"/knowledge-medium/pr-preview/pr-1929/src/shortcuts/keybindingOverrides.js\":\"f83ee6d03fc3c331\",\"/knowledge-medium/pr-preview/pr-1929/src/shortcuts/pointerAction.js\":\"82d9a3cc93427a75\",\"/knowledge-medium/pr-preview/pr-1929/src/shortcuts/resolve.js\":\"a4006741ed965745\",\"/knowledge-medium/pr-preview/pr-1929/src/shortcuts/runAction.js\":\"a5a39c1c95521b56\",\"/knowledge-medium/pr-preview/pr-1929/src/shortcuts/sequenceMatcher.js\":\"45fdafabd37f48fc\",\"/knowledge-medium/pr-preview/pr-1929/src/shortcuts/types.js\":\"a4e79fa526a39e90\",\"/knowledge-medium/pr-preview/pr-1929/src/shortcuts/useActionContext.js\":\"56d255ae7318d4ac\",\"/knowledge-medium/pr-preview/pr-1929/src/shortcuts/useActionDiscovery.js\":\"a5389c2fecf8dbfb\",\"/knowledge-medium/pr-preview/pr-1929/src/shortcuts/utils.js\":\"50fe91d39b91cae0\",\"/knowledge-medium/pr-preview/pr-1929/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1929/src/sw/bootStore.js\":\"3a1ad472b33c0799\",\"/knowledge-medium/pr-preview/pr-1929/src/sw/previewDatabases.js\":\"9c8ed873c7a95cb9\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/byteTransform.js\":\"03d133459271bc2f\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/conversion/attachmentCleaner.js\":\"c8c67d8775b56bbb\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/conversion/bundle/attachmentParts.js\":\"a2be1601a91a3ace\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/conversion/bundle/bundleParts.js\":\"be3e3eeccbba9401\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/conversion/bundle/bundleRecord.js\":\"124b82b1bdee03e9\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/conversion/bundle/manifest.js\":\"d8e28b677e0b33bd\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/conversion/bundle/takeBundle.js\":\"f764e10448814376\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/conversion/bundle/verifyBundle.js\":\"5897b1219a4a590d\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/conversion/cleaningStage.js\":\"a36bb15a55fb57de\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/conversion/conversionKey.js\":\"8a55798ef858375e\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/conversion/conversionServer.js\":\"ff7732f830897838\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/conversion/flip.js\":\"d34b55b576319839\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/conversion/flipAttempts.js\":\"afd7ca372463585c\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/conversion/pages.js\":\"fd667bf27052712d\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/conversion/preflight.js\":\"7311ccee49110440\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/conversion/reseal.js\":\"445e777d7a4c82b1\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/conversion/runConversion.js\":\"9a04d7ec1c98bf83\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/conversion/runLock.js\":\"29fae717b142603c\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/conversion/sealing.js\":\"f4d6b3125c6af76a\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/conversion/sealingStage.js\":\"6fe96ea87287838f\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/conversion/stage.js\":\"cc11305b922f49b1\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/conversion/verifyReseal.js\":\"b2722af8323676e7\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/crypto/aad.js\":\"55a8a87ab00c0fbe\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/crypto/aead.js\":\"581d6a8f2869d282\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/crypto/base32.js\":\"c4557bd3487230c9\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/crypto/base64url.js\":\"26c9895a84e4be9d\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/crypto/binaryEnvelope.js\":\"5abab60531cefc2d\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/crypto/byteAead.js\":\"def357cd64128760\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/crypto/canary.js\":\"d504b249e1dd3512\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/crypto/contentHash.js\":\"fd328237f82d33c1\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/crypto/contentKey.js\":\"d0fa32121870f1be\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/crypto/derivedIdNamespace.js\":\"21b7b5260bd97ccd\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/crypto/envelope.js\":\"7812c2b7a8dac808\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/crypto/hex.js\":\"bad91cdbc46d3e30\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/crypto/sha256Hex.js\":\"211f724f5a461852\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/crypto/workspaceKey.js\":\"5b450541e862360f\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/keys/conversionState.js\":\"7e756c114df9a87e\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/keys/flows/createEncryptedWorkspace.js\":\"3caaa85e9fe13341\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/keys/flows/pastedKey.js\":\"492b8c8497a45946\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"961255ffa1886d98\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/keys/flows/upgradeWorkspacePin.js\":\"856043c01987d426\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/keys/keyStore.js\":\"7a08ca0d5f24fe35\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/keys/mintWorkspaceKey.js\":\"964f4c0a520dd37a\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/keys/modePin.js\":\"ab3e6a162402dfa9\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/keys/openWorkspaceKeys.js\":\"0889804adc9c7c15\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/keys/resolveWorkspaceEntry.js\":\"e23ec23e81d212a1\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/keys/resolver.js\":\"4056c764b0680773\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/keys/workspaceAccess.js\":\"60cb67ac844f6d95\",\"/knowledge-medium/pr-preview/pr-1929/src/sync/transform.js\":\"f5f9dcffc940dc29\",\"/knowledge-medium/pr-preview/pr-1929/src/themeBootDefaults.js\":\"2dea15a1fcd5d996\",\"/knowledge-medium/pr-preview/pr-1929/src/types.js\":\"c87c2c63445479dd\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/ClientLocalSettings.js\":\"436ec4467681e7de\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/abortableSleep.js\":\"2969b20e06a86b93\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/array.js\":\"f981a688e67641db\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/backlinkAutocomplete.js\":\"951c32d021a1f92e\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/blockCrumbs.js\":\"d33d287c6193c61a\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/blockrefAutocomplete.js\":\"b076f4b609701144\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/cadencedIdleJob.js\":\"fadccd4f16e19c2b\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/callbackSet.js\":\"047adee9426777c8\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/clientId.js\":\"6bcf7b7c98b8cc6b\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/codemirror.js\":\"6b361c22f53a3707\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/codemirrorCompletion.js\":\"3d01b6d535330165\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/copy.js\":\"300e664849765354\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/dailyPage.js\":\"be30936b745384a6\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/dbForensics.js\":\"c1ba0069558c8a51\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/dbForensicsHooks.js\":\"f67b7dd4c97a5edb\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/deleteBlockThroughUi.js\":\"7ac18c9424f62ed9\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/dialogs.js\":\"01cd1f31e49cae12\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/dom.js\":\"99588e5e5f72089c\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/downloadBlob.js\":\"71e52e5820d07ff4\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/drawnWalk.js\":\"6ec35338fa949857\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/exportSqliteDb.js\":\"6e43ffc9b2c18d64\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/fileSystemAccess.js\":\"bdacb71449e8fe08\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/flipSlide.js\":\"9ed5cd64e6157835\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/fnv1a.js\":\"13190b5a84dd1b94\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/formatBytes.js\":\"77b0d1ecccb3ae5f\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/fuzzyRank.js\":\"3d5eb130c7b05697\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/idbKeyedStore.js\":\"e7619d7b4df23448\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/idleCallbackPolyfill.js\":\"556595e4c900a019\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/keyboardAwareScroll.js\":\"729983cf6fe5265a\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/keyboardViewport.js\":\"61453b543eac5e23\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/lastWorkspace.js\":\"1e7e4ab48f6d6b69\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/layoutColumns.js\":\"635feadb31166a0c\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/layoutSessionDom.js\":\"e1b0545efec963bf\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/layoutSessionId.js\":\"925b14988fc61ea0\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/linkClickGestures.js\":\"c6f89ce07367c3fc\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/linkTargetAutocomplete.js\":\"d008a91583517742\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/localDbCorruption.js\":\"f82b29b93b1eb135\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/localDbRecovery.js\":\"d5b5735364ecfd0f\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/markdownParser.js\":\"607598cad57061a0\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/memoize.js\":\"cdfb0281bbe74e03\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/nameFieldCommit.js\":\"3196dd167e8e1bae\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/nameList.js\":\"00c8686908162dc6\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/navigation.js\":\"d206ea576d753d2f\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/omnilinerNamespace.js\":\"177e2fd6019647a5\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/opfsPageScan.js\":\"4dd8be95e75b8e22\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/panelClearance.js\":\"617b0e804cce8938\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/panelHistory.js\":\"3160e4fbaa06d67b\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/panelLanes.js\":\"9391757ce5497776\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/panelLayoutProjection.js\":\"eea7049bafc78f8e\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/panelScrollAnchor.js\":\"5c92a79846735fab\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/panelUrlFlags.js\":\"4791d9c5f0eb8310\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/platform.js\":\"4bbbb8bd905a087e\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/pluralize.js\":\"cc9ff2faf690bbc6\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/propertyCreation.js\":\"e7d916176305ba3a\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/propertyNavigation.js\":\"23be25b2e6235aba\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/propertyValueContext.js\":\"bb4fc7dc04a2f5e9\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/react.js\":\"38a42b8ddfc3262f\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/relativeDate.js\":\"f653fe592bf81358\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/relativeTime.js\":\"52e0f165d94fc088\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/renderScope.js\":\"b07180c5491602ab\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/resolvedThenable.js\":\"96e7cac5cafe6051\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/routing.js\":\"5aa3be6f494be1e4\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/safeMode.js\":\"a6b70b376fbb58af\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/scheduleIdle.js\":\"4294c8c7c6b826ef\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/screenWakeLock.js\":\"45f34354971586d1\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/selection.js\":\"b1856ba8937ccd87\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/softKeyboardGrab.js\":\"b2152e7787473e10\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/startupTimeline.js\":\"f319e651fb54db78\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/state.js\":\"2ef241c875073c51\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/string.js\":\"bae090d4fda3b481\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/surfaceZoom.js\":\"68f9b5424d997fde\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/time.js\":\"e62abd17b514b3ad\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/toast.js\":\"6e3adcedb94ecc8c\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/toggleStore.js\":\"3e61df4fd8e19338\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/untilStopped.js\":\"dcdf6c640b5746b3\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/userActivity.js\":\"01a0c454841e9624\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/viewTransition.js\":\"00a78ebcbdee09c6\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/viewport.js\":\"6479cb072d82f161\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/webLock.js\":\"0f0fe8619ab807bc\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/workspaceRecovery.js\":\"3a27eade3f69391a\",\"/knowledge-medium/pr-preview/pr-1929/src/utils/workspaceSnapshotStore.js\":\"8d6387744e5fff81\",\"/knowledge-medium/pr-preview/pr-1929/src/vendor/react-compiler-runtime.js\":\"3cbf4ef27141318a\",\"/knowledge-medium/pr-preview/pr-1929/src/vendor/react-dom-client.js\":\"24b756c3930db3c0\",\"/knowledge-medium/pr-preview/pr-1929/src/vendor/react-dom-server-edge.js\":\"7560848217bfab5e\",\"/knowledge-medium/pr-preview/pr-1929/src/vendor/react-dom-server.js\":\"23ce55a539e97793\",\"/knowledge-medium/pr-preview/pr-1929/src/vendor/react-dom-static-edge.js\":\"8ce88373892a35d0\",\"/knowledge-medium/pr-preview/pr-1929/src/vendor/react-dom-static.js\":\"f0a553dc400629ba\",\"/knowledge-medium/pr-preview/pr-1929/src/vendor/react-dom-test-utils.js\":\"270c6a3e9990d01c\",\"/knowledge-medium/pr-preview/pr-1929/src/vendor/react-dom.js\":\"aadf261c7b046dc0\",\"/knowledge-medium/pr-preview/pr-1929/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1929/src/vendor/react-jsx-runtime.js\":\"30cae6d677427182\",\"/knowledge-medium/pr-preview/pr-1929/src/vendor/react.js\":\"b0c155bf0cd67a11\",\"/knowledge-medium/pr-preview/pr-1929/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1929/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1929/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

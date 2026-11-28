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
		buildId: "bedd3195603e-b5c1f13e",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1930/\":\"2f3f94cd5e657309\",\"/knowledge-medium/pr-preview/pr-1930/index.html\":\"2f3f94cd5e657309\",\"/knowledge-medium/pr-preview/pr-1930/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1930/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1930/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1930/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1930/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1930/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1930/app.css\":\"636abd7c6bcf3d23\",\"/knowledge-medium/pr-preview/pr-1930/assets/FacadeVFS-kSxUpPzk.js\":\"df265a97ccfc4863\",\"/knowledge-medium/pr-preview/pr-1930/assets/OPFSCoopSyncVFS-zcxYMOVH.js\":\"b38da57101167a2b\",\"/knowledge-medium/pr-preview/pr-1930/assets/OPFSWriteAheadVFS-CzvLlfWh.js\":\"df28a45579ac850e\",\"/knowledge-medium/pr-preview/pr-1930/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1930/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1930/assets/wa-sqlite-async-D8av5E3g.js\":\"cb79c17e427e5178\",\"/knowledge-medium/pr-preview/pr-1930/assets/wa-sqlite-ke_c8lAQ.js\":\"61537646462fd8e8\",\"/knowledge-medium/pr-preview/pr-1930/assets/worker-CoBeu3dF.js\":\"96a4c05139e0177f\",\"/knowledge-medium/pr-preview/pr-1930/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1930/chunks/app-C3BLxMDD.js\":\"bdd1248d8aff202e\",\"/knowledge-medium/pr-preview/pr-1930/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1930/index.js\":\"e6d767ba63f36e4c\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1930/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1930/assets/AccessHandlePoolVFS-DFGC82bp.js\":\"6b5c72a4ada31a2c\",\"/knowledge-medium/pr-preview/pr-1930/assets/IDBBatchAtomicVFS-gn-nE84_.js\":\"8f82b153ea529ddf\",\"/knowledge-medium/pr-preview/pr-1930/assets/MemoryVFS-C6i2nr-k.js\":\"14a2b56c269faa1d\",\"/knowledge-medium/pr-preview/pr-1930/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1930/assets/mc-wa-sqlite-DdgZe0If.js\":\"c6709e97b95e4d21\",\"/knowledge-medium/pr-preview/pr-1930/assets/mc-wa-sqlite-async-UfOOHQUe.js\":\"8cb5bab83d6642ac\",\"/knowledge-medium/pr-preview/pr-1930/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1930/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1930/chunks/AccessHandlePoolVFS-DhSkV7N8.js\":\"0aedc886b939d4cd\",\"/knowledge-medium/pr-preview/pr-1930/chunks/FacadeVFS-CintItfu.js\":\"cef8f7d6dd8f92cc\",\"/knowledge-medium/pr-preview/pr-1930/chunks/IDBBatchAtomicVFS-mw53cOWI.js\":\"c7759546f78cfa85\",\"/knowledge-medium/pr-preview/pr-1930/chunks/MemoryVFS-CJ_OFY6S.js\":\"f2cf98fad434a0f5\",\"/knowledge-medium/pr-preview/pr-1930/chunks/OPFSCoopSyncVFS-B-2qA3P3.js\":\"447643e0aaf795e6\",\"/knowledge-medium/pr-preview/pr-1930/chunks/OPFSWriteAheadVFS-Behy4A0e.js\":\"83be20223c89cbab\",\"/knowledge-medium/pr-preview/pr-1930/chunks/Preview-dVCnKgqa.js\":\"04e1fb8a5f9f3f45\",\"/knowledge-medium/pr-preview/pr-1930/chunks/babel-BHJmTJNa.js\":\"e63d95d8ac2f299c\",\"/knowledge-medium/pr-preview/pr-1930/chunks/card-C9JeR7cj.js\":\"68eca1f6438e108e\",\"/knowledge-medium/pr-preview/pr-1930/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1930/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1930/chunks/dist-BPmol6Mi.js\":\"012007371e3471b0\",\"/knowledge-medium/pr-preview/pr-1930/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1930/chunks/freezeExtensionImports-BFG3rEhl.js\":\"da41dc0d83f426cc\",\"/knowledge-medium/pr-preview/pr-1930/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1930/chunks/lib-sLsWaEIT.js\":\"54ea87940a765649\",\"/knowledge-medium/pr-preview/pr-1930/chunks/mc-wa-sqlite-BODI1odl.js\":\"3f9712281ee6bdf3\",\"/knowledge-medium/pr-preview/pr-1930/chunks/mc-wa-sqlite-async-BEQFcRzd.js\":\"ee032d189568b8af\",\"/knowledge-medium/pr-preview/pr-1930/chunks/react-B6SUgJew.js\":\"7bb196103e83ed35\",\"/knowledge-medium/pr-preview/pr-1930/chunks/react-Ba10igXz.js\":\"37e82acd3cdb4f52\",\"/knowledge-medium/pr-preview/pr-1930/chunks/react-CBJGd9Q6.js\":\"10a218e3fae2f1c1\",\"/knowledge-medium/pr-preview/pr-1930/chunks/react-C_O-f0cX.js\":\"dd790f31c6e1821c\",\"/knowledge-medium/pr-preview/pr-1930/chunks/react-DSqXUhxO.js\":\"5f6043ba6647f480\",\"/knowledge-medium/pr-preview/pr-1930/chunks/react-Db7j71JU.js\":\"1448a2d33693343f\",\"/knowledge-medium/pr-preview/pr-1930/chunks/react-TFDiZr2O.js\":\"eb07c5dccb55a02d\",\"/knowledge-medium/pr-preview/pr-1930/chunks/react-ZG_uPFx9.js\":\"fe677fcf51ab6bac\",\"/knowledge-medium/pr-preview/pr-1930/chunks/react-dom-server-legacy.browser.production-B0mguJq2.js\":\"5336d4640d173f47\",\"/knowledge-medium/pr-preview/pr-1930/chunks/react-dom-server.browser.production-Bob9dySq.js\":\"d8d0ec8413586257\",\"/knowledge-medium/pr-preview/pr-1930/chunks/react-dom-server.edge.production-CZ-h_lco.js\":\"eaebe926ced1a40e\",\"/knowledge-medium/pr-preview/pr-1930/chunks/server.browser-B0kijZ8M.js\":\"37ded3e463156baa\",\"/knowledge-medium/pr-preview/pr-1930/chunks/textarea-DXx_tc17.js\":\"c7d37fbfda13a1cd\",\"/knowledge-medium/pr-preview/pr-1930/chunks/ui-DKy_nxdL.js\":\"4eaa60f6c7e8f6eb\",\"/knowledge-medium/pr-preview/pr-1930/chunks/wa-sqlite-async-XVr4q7nP.js\":\"58c1af5903da141e\",\"/knowledge-medium/pr-preview/pr-1930/chunks/wa-sqlite-nkttgaNp.js\":\"460442296e256588\",\"/knowledge-medium/pr-preview/pr-1930/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1930/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1930/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1930/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1930/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1930/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1930/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1930/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1930/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1930/src/App.js\":\"9f65679557405bf8\",\"/knowledge-medium/pr-preview/pr-1930/src/appUpdate.js\":\"16999a8006c6cfa1\",\"/knowledge-medium/pr-preview/pr-1930/src/appVersion.js\":\"8dc5452544654aeb\",\"/knowledge-medium/pr-preview/pr-1930/src/bootstrap/initialLayout.js\":\"3d0c3f0ec38f67a5\",\"/knowledge-medium/pr-preview/pr-1930/src/bootstrap/openWorkspaceData.js\":\"f64a678b1f5a53b7\",\"/knowledge-medium/pr-preview/pr-1930/src/bootstrap/resolveWorkspace.js\":\"ef1154a2fc436041\",\"/knowledge-medium/pr-preview/pr-1930/src/bootstrap/workspaceBootstrap.js\":\"9f3da3a2af31b8aa\",\"/knowledge-medium/pr-preview/pr-1930/src/components/BlockComponent.js\":\"4e93f06451896c32\",\"/knowledge-medium/pr-preview/pr-1930/src/components/BlockCrumbs.js\":\"b92d14c1f402cf73\",\"/knowledge-medium/pr-preview/pr-1930/src/components/BlockEditor.js\":\"8daf31790646e04e\",\"/knowledge-medium/pr-preview/pr-1930/src/components/BlockLoadingPlaceholder.js\":\"ae1bf78d05745b51\",\"/knowledge-medium/pr-preview/pr-1930/src/components/BlockProperties.js\":\"582150ca6ab96e65\",\"/knowledge-medium/pr-preview/pr-1930/src/components/BlockSearchPicker.js\":\"ca30c74ed6b13a83\",\"/knowledge-medium/pr-preview/pr-1930/src/components/ConfirmBulkDeleteDialog.js\":\"63a1c8c119139aab\",\"/knowledge-medium/pr-preview/pr-1930/src/components/DividerHandle.js\":\"cc81ae7070cbe2bb\",\"/knowledge-medium/pr-preview/pr-1930/src/components/DraftEditor.js\":\"2bdd3e7112dfd747\",\"/knowledge-medium/pr-preview/pr-1930/src/components/GutterPill.js\":\"37dd89ca1734b6f9\",\"/knowledge-medium/pr-preview/pr-1930/src/components/Header.js\":\"98fc176280c15710\",\"/knowledge-medium/pr-preview/pr-1930/src/components/LazyBlockComponent.js\":\"b3e01537e577c514\",\"/knowledge-medium/pr-preview/pr-1930/src/components/Login.js\":\"b2cdab0a29e4e14a\",\"/knowledge-medium/pr-preview/pr-1930/src/components/ZoomableSurface.js\":\"32edb95c14de5c19\",\"/knowledge-medium/pr-preview/pr-1930/src/components/editModeKeepalive.js\":\"539d05db9d6bc1fd\",\"/knowledge-medium/pr-preview/pr-1930/src/components/propertyDisplay/PropertyDisplayScope.js\":\"3f201132c1e86d84\",\"/knowledge-medium/pr-preview/pr-1930/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"eed379abdf1783fd\",\"/knowledge-medium/pr-preview/pr-1930/src/components/propertyEditors/RefPropertyEditor.js\":\"76fa590450bcdab8\",\"/knowledge-medium/pr-preview/pr-1930/src/components/propertyEditors/RefTargetTypePicker.js\":\"5438b78bd7016d41\",\"/knowledge-medium/pr-preview/pr-1930/src/components/propertyEditors/SelectPropertyEditor.js\":\"9280527a6f2b5bce\",\"/knowledge-medium/pr-preview/pr-1930/src/components/propertyEditors/TypesPropertyEditor.js\":\"99c2c6fb49d32c58\",\"/knowledge-medium/pr-preview/pr-1930/src/components/propertyEditors/defaults.js\":\"96a46d93c4d5426c\",\"/knowledge-medium/pr-preview/pr-1930/src/components/propertyEditors/kernelValuePresets.js\":\"b470ed4866fc0bc6\",\"/knowledge-medium/pr-preview/pr-1930/src/components/propertyEditors/selectablePresets.js\":\"1b10229292bf5048\",\"/knowledge-medium/pr-preview/pr-1930/src/components/propertyEditors/typesPropertyUi.js\":\"cfc7f589bd464fe1\",\"/knowledge-medium/pr-preview/pr-1930/src/components/propertyPanel/AddPropertyForm.js\":\"83c9c1a573839227\",\"/knowledge-medium/pr-preview/pr-1930/src/components/propertyPanel/PropertyPicker.js\":\"5f8c26e63e93d6dc\",\"/knowledge-medium/pr-preview/pr-1930/src/components/propertyPanel/PropertyRow.js\":\"b0a203d5ca80fefc\",\"/knowledge-medium/pr-preview/pr-1930/src/components/propertyPanel/Rows.js\":\"8a9f0f70605420d2\",\"/knowledge-medium/pr-preview/pr-1930/src/components/propertyPanel/actions.js\":\"d7d2becb0b6893b8\",\"/knowledge-medium/pr-preview/pr-1930/src/components/propertyPanel/declarationOnly.js\":\"1eeb2042ee61896b\",\"/knowledge-medium/pr-preview/pr-1930/src/components/propertyPanel/layout.js\":\"ee805e711daa8679\",\"/knowledge-medium/pr-preview/pr-1930/src/components/propertyPanel/model.js\":\"11c37f7b5af5ffdb\",\"/knowledge-medium/pr-preview/pr-1930/src/components/propertyPanel/shapeUi.js\":\"c670c6e75c9a5f66\",\"/knowledge-medium/pr-preview/pr-1930/src/components/propertyPanel/shapes.js\":\"abb4c2cabba06cbc\",\"/knowledge-medium/pr-preview/pr-1930/src/components/propertyPanel/usePropertyEditingActivation.js\":\"116061c1a0a99cc0\",\"/knowledge-medium/pr-preview/pr-1930/src/components/propertyPanel/visibility.js\":\"9f06ed0b71ec21b2\",\"/knowledge-medium/pr-preview/pr-1930/src/components/propertyPanelSections.js\":\"a2c6537343c9f72a\",\"/knowledge-medium/pr-preview/pr-1930/src/components/references/BlockEmbed.js\":\"4b4aaa841cb50879\",\"/knowledge-medium/pr-preview/pr-1930/src/components/references/BlockLink.js\":\"ab05da3df46a40f7\",\"/knowledge-medium/pr-preview/pr-1930/src/components/references/BlockRef.js\":\"9046bfa72f8cbc5b\",\"/knowledge-medium/pr-preview/pr-1930/src/components/references/CompactReferenceLink.js\":\"7dd606303cefc518\",\"/knowledge-medium/pr-preview/pr-1930/src/components/references/ReferenceLink.js\":\"10c6d78ae0aa793f\",\"/knowledge-medium/pr-preview/pr-1930/src/components/references/cycleGuard.js\":\"df2bcac6e3bb6f24\",\"/knowledge-medium/pr-preview/pr-1930/src/components/references/cycleGuardContext.js\":\"e1bcc9cc9070630b\",\"/knowledge-medium/pr-preview/pr-1930/src/components/references/linkInteraction.js\":\"53aa2e9e8039fc11\",\"/knowledge-medium/pr-preview/pr-1930/src/components/references/referenceLayout.js\":\"0de691a1893ad194\",\"/knowledge-medium/pr-preview/pr-1930/src/components/references/useBlockRefAncestors.js\":\"de4fa3d79f21b49b\",\"/knowledge-medium/pr-preview/pr-1930/src/components/renderer/BlockGutter.js\":\"3956519025257dd3\",\"/knowledge-medium/pr-preview/pr-1930/src/components/renderer/BlockInfoDialog.js\":\"6b4bc456540b5e94\",\"/knowledge-medium/pr-preview/pr-1930/src/components/renderer/BlockReadText.js\":\"c3b97d80448cf742\",\"/knowledge-medium/pr-preview/pr-1930/src/components/renderer/BlockTypeBlockRenderer.js\":\"009d5a1d48cfd667\",\"/knowledge-medium/pr-preview/pr-1930/src/components/renderer/BulletHoverCard.js\":\"1691ce2a8e11ec73\",\"/knowledge-medium/pr-preview/pr-1930/src/components/renderer/CodeMirrorContentRenderer.js\":\"91a4ab0780a08acc\",\"/knowledge-medium/pr-preview/pr-1930/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"a3f48c42f308fc8e\",\"/knowledge-medium/pr-preview/pr-1930/src/components/renderer/ColumnResizeHandles.js\":\"fa95b8ce06fc5ffa\",\"/knowledge-medium/pr-preview/pr-1930/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"3887e377e591443e\",\"/knowledge-medium/pr-preview/pr-1930/src/components/renderer/DefaultBlockRenderer.js\":\"6bd404d9fdbfcf1f\",\"/knowledge-medium/pr-preview/pr-1930/src/components/renderer/LayoutRenderer.js\":\"773177671f026311\",\"/knowledge-medium/pr-preview/pr-1930/src/components/renderer/MarkdownContentRenderer.js\":\"399d31f5f02d00e5\",\"/knowledge-medium/pr-preview/pr-1930/src/components/renderer/MissingDataRenderer.js\":\"9deb7eebd89cc5d8\",\"/knowledge-medium/pr-preview/pr-1930/src/components/renderer/PanelRenderer.js\":\"3b3bd0081b501a08\",\"/knowledge-medium/pr-preview/pr-1930/src/components/renderer/PropertySchemaBlockRenderer.js\":\"ef95f0da54aa3430\",\"/knowledge-medium/pr-preview/pr-1930/src/components/renderer/TopLevelRenderer.js\":\"7e3f3c20f2c06342\",\"/knowledge-medium/pr-preview/pr-1930/src/components/renderer/blockGutterMode.js\":\"db59b30ca03f3053\",\"/knowledge-medium/pr-preview/pr-1930/src/components/renderer/blockTitleText.js\":\"11042b8dae5057f4\",\"/knowledge-medium/pr-preview/pr-1930/src/components/renderer/fieldCreationKeydown.js\":\"fda0a56e837f8b01\",\"/knowledge-medium/pr-preview/pr-1930/src/components/renderer/layoutRootContext.js\":\"3e54efbdef4baa25\",\"/knowledge-medium/pr-preview/pr-1930/src/components/typeChip/TypeChip.js\":\"d7a28fd92cf4f055\",\"/knowledge-medium/pr-preview/pr-1930/src/components/typeChip/chipStyle.js\":\"4d36d6089242a64b\",\"/knowledge-medium/pr-preview/pr-1930/src/components/ui/anchored-floating.js\":\"97a4831f4bcc7a6e\",\"/knowledge-medium/pr-preview/pr-1930/src/components/ui/button.js\":\"1824b34116ea784d\",\"/knowledge-medium/pr-preview/pr-1930/src/components/ui/card.js\":\"11dc0ddfaaac4e88\",\"/knowledge-medium/pr-preview/pr-1930/src/components/ui/checkbox.js\":\"e690235b27d1b3a5\",\"/knowledge-medium/pr-preview/pr-1930/src/components/ui/collapsible.js\":\"ed20c9e56942191c\",\"/knowledge-medium/pr-preview/pr-1930/src/components/ui/command.js\":\"400e8398c4885737\",\"/knowledge-medium/pr-preview/pr-1930/src/components/ui/context-menu.js\":\"1a5aca379ba96d67\",\"/knowledge-medium/pr-preview/pr-1930/src/components/ui/dialog.js\":\"958f2a1210365bed\",\"/knowledge-medium/pr-preview/pr-1930/src/components/ui/dropdown-menu.js\":\"019c9086cd6c86a4\",\"/knowledge-medium/pr-preview/pr-1930/src/components/ui/floating-listbox.js\":\"a898839af5e0ba6c\",\"/knowledge-medium/pr-preview/pr-1930/src/components/ui/index.js\":\"37e520066ce8b7e0\",\"/knowledge-medium/pr-preview/pr-1930/src/components/ui/input.js\":\"e84b51c9cf3cf52c\",\"/knowledge-medium/pr-preview/pr-1930/src/components/ui/kbd.js\":\"c63dcef2cf134584\",\"/knowledge-medium/pr-preview/pr-1930/src/components/ui/label.js\":\"08949c7490ebacdd\",\"/knowledge-medium/pr-preview/pr-1930/src/components/ui/textarea.js\":\"4cfd896a21899dbf\",\"/knowledge-medium/pr-preview/pr-1930/src/components/useEditModeYieldKeepalive.js\":\"4a040818fa64cbb2\",\"/knowledge-medium/pr-preview/pr-1930/src/components/util/BootFallback.js\":\"2d7da7ddafb0a0d0\",\"/knowledge-medium/pr-preview/pr-1930/src/components/util/FocusedRowLazyMount.js\":\"8f575894dfcc8faf\",\"/knowledge-medium/pr-preview/pr-1930/src/components/util/LazyViewportMount.js\":\"af4c2158f7bfdbf5\",\"/knowledge-medium/pr-preview/pr-1930/src/components/util/LocalDbCorruptionFallback.js\":\"3d44606067dc66b5\",\"/knowledge-medium/pr-preview/pr-1930/src/components/util/error.js\":\"afa9e9abe69ee879\",\"/knowledge-medium/pr-preview/pr-1930/src/components/util/lazyMountRegistry.js\":\"f37ea4659b9439f1\",\"/knowledge-medium/pr-preview/pr-1930/src/components/util/suspense.js\":\"6b23a98adb476057\",\"/knowledge-medium/pr-preview/pr-1930/src/components/workspace/CreateWorkspaceDialog.js\":\"365552df8c712600\",\"/knowledge-medium/pr-preview/pr-1930/src/components/workspace/PendingInvitations.js\":\"c30ceed507d68d49\",\"/knowledge-medium/pr-preview/pr-1930/src/components/workspace/SyncProgress.js\":\"5c10e1154692bbd8\",\"/knowledge-medium/pr-preview/pr-1930/src/components/workspace/UnlockProgress.js\":\"d230ad74eb060141\",\"/knowledge-medium/pr-preview/pr-1930/src/components/workspace/WorkspaceKeyGate.js\":\"ffab8c7f32d5e01a\",\"/knowledge-medium/pr-preview/pr-1930/src/components/workspace/WorkspaceSettingsDialog.js\":\"7ea4f2fdfbda3b07\",\"/knowledge-medium/pr-preview/pr-1930/src/components/workspace/WorkspaceSwitcher.js\":\"d3d72908ae02af46\",\"/knowledge-medium/pr-preview/pr-1930/src/components/workspace/WorkspaceSyncGate.js\":\"954fb75cff21485d\",\"/knowledge-medium/pr-preview/pr-1930/src/components/workspace/conversion/ConversionFlow.js\":\"a9f0bdeb07d57d18\",\"/knowledge-medium/pr-preview/pr-1930/src/components/workspace/conversion/ConversionFlowHost.js\":\"a783f5ca0bc3e550\",\"/knowledge-medium/pr-preview/pr-1930/src/components/workspace/conversion/EncryptionSection.js\":\"c75e6f41e22a04fd\",\"/knowledge-medium/pr-preview/pr-1930/src/components/workspace/conversion/attachmentPrompts.js\":\"240008a4ea101649\",\"/knowledge-medium/pr-preview/pr-1930/src/components/workspace/conversion/bundleFolderPrompts.js\":\"5c57dd91199a80d8\",\"/knowledge-medium/pr-preview/pr-1930/src/components/workspace/conversion/conversionFlowDeps.js\":\"9f8aa782bff97f1d\",\"/knowledge-medium/pr-preview/pr-1930/src/components/workspace/conversion/conversionFlowStore.js\":\"482519722d4fa70e\",\"/knowledge-medium/pr-preview/pr-1930/src/components/workspace/conversion/flowUi.js\":\"e27cd456b58ec7e7\",\"/knowledge-medium/pr-preview/pr-1930/src/components/workspace/conversion/useConversionRun.js\":\"b9ae437e8edb4545\",\"/knowledge-medium/pr-preview/pr-1930/src/components/workspace/keyUi.js\":\"6d4df35d18aa24fe\",\"/knowledge-medium/pr-preview/pr-1930/src/components/workspace/useCloseOnKeyLoss.js\":\"477e67499835b417\",\"/knowledge-medium/pr-preview/pr-1930/src/components/workspace/useCloseOnServerE2ee.js\":\"c9d8849d7bf31371\",\"/knowledge-medium/pr-preview/pr-1930/src/components/workspace/workspaceUnlocked.js\":\"cd377906aa46dfa0\",\"/knowledge-medium/pr-preview/pr-1930/src/context/backgroundSubtree.js\":\"4cff5debbda4b2e9\",\"/knowledge-medium/pr-preview/pr-1930/src/context/block.js\":\"eeb5e6477ebe5db2\",\"/knowledge-medium/pr-preview/pr-1930/src/context/layoutWsContext.js\":\"06d796e385ffe074\",\"/knowledge-medium/pr-preview/pr-1930/src/context/propertyDisplay.js\":\"e701c9320086c345\",\"/knowledge-medium/pr-preview/pr-1930/src/context/repo.js\":\"96256da6d14ddd4c\",\"/knowledge-medium/pr-preview/pr-1930/src/data/aliasClaim.js\":\"7f67e5f0673f0cdb\",\"/knowledge-medium/pr-preview/pr-1930/src/data/aliasSeatNamespace.js\":\"8843afded2b7f79a\",\"/knowledge-medium/pr-preview/pr-1930/src/data/api/blockData.js\":\"fb7cbd6c8278ae9f\",\"/knowledge-medium/pr-preview/pr-1930/src/data/api/blockType.js\":\"656137f208c6181b\",\"/knowledge-medium/pr-preview/pr-1930/src/data/api/changeScope.js\":\"8fc58b18b900d293\",\"/knowledge-medium/pr-preview/pr-1930/src/data/api/codecs.js\":\"f3c8491e51577f54\",\"/knowledge-medium/pr-preview/pr-1930/src/data/api/derivedData.js\":\"6b18bbc0ea7e10a8\",\"/knowledge-medium/pr-preview/pr-1930/src/data/api/errors.js\":\"5b9081a85d23cb1e\",\"/knowledge-medium/pr-preview/pr-1930/src/data/api/events.js\":\"87dfbe2b97cfedd7\",\"/knowledge-medium/pr-preview/pr-1930/src/data/api/handle.js\":\"9325c82b3230c8cc\",\"/knowledge-medium/pr-preview/pr-1930/src/data/api/index.js\":\"09fab86666c0c1e7\",\"/knowledge-medium/pr-preview/pr-1930/src/data/api/mutator.js\":\"6c0f3bfcda0251a2\",\"/knowledge-medium/pr-preview/pr-1930/src/data/api/processor.js\":\"6d8bebabd7f46d91\",\"/knowledge-medium/pr-preview/pr-1930/src/data/api/propertySchema.js\":\"c87f59ab8995dcac\",\"/knowledge-medium/pr-preview/pr-1930/src/data/api/query.js\":\"556c86a343f55901\",\"/knowledge-medium/pr-preview/pr-1930/src/data/api/sameTxProcessor.js\":\"a1baa18d04791176\",\"/knowledge-medium/pr-preview/pr-1930/src/data/api/schema.js\":\"9325c82b3230c8cc\",\"/knowledge-medium/pr-preview/pr-1930/src/data/api/tx.js\":\"9325c82b3230c8cc\",\"/knowledge-medium/pr-preview/pr-1930/src/data/api/typedBlockQuery.js\":\"bd415067107d1a27\",\"/knowledge-medium/pr-preview/pr-1930/src/data/api/user.js\":\"096a779274b6ac9a\",\"/knowledge-medium/pr-preview/pr-1930/src/data/api/valuePresetCore.js\":\"b0fd19ef07da8591\",\"/knowledge-medium/pr-preview/pr-1930/src/data/api/valuePresets.js\":\"c120efae2c38bb3a\",\"/knowledge-medium/pr-preview/pr-1930/src/data/attachmentCleanerIOVerb.js\":\"f62a1bd21689756f\",\"/knowledge-medium/pr-preview/pr-1930/src/data/block.js\":\"e932da9ffe226f75\",\"/knowledge-medium/pr-preview/pr-1930/src/data/blockCache.js\":\"0c6634c10a4867e3\",\"/knowledge-medium/pr-preview/pr-1930/src/data/blockId.js\":\"1b6ea30128780f08\",\"/knowledge-medium/pr-preview/pr-1930/src/data/blockLiveness.js\":\"d62404b67e239852\",\"/knowledge-medium/pr-preview/pr-1930/src/data/blockMerge.js\":\"f4be444b9800f4d1\",\"/knowledge-medium/pr-preview/pr-1930/src/data/blockSchema.js\":\"85f661fa50e45ecc\",\"/knowledge-medium/pr-preview/pr-1930/src/data/blockTypeLookup.js\":\"99674608187a5430\",\"/knowledge-medium/pr-preview/pr-1930/src/data/blockTypes.js\":\"f0da17b12319b0b7\",\"/knowledge-medium/pr-preview/pr-1930/src/data/childrenView.js\":\"5104a789feae0527\",\"/knowledge-medium/pr-preview/pr-1930/src/data/clientContext.js\":\"a2e73d961c644336\",\"/knowledge-medium/pr-preview/pr-1930/src/data/dbFileSiblings.js\":\"16ccbd1b2fa3f9e5\",\"/knowledge-medium/pr-preview/pr-1930/src/data/definitionSeeds.js\":\"02370ecf51743212\",\"/knowledge-medium/pr-preview/pr-1930/src/data/derivedIds.js\":\"b924366646f442c1\",\"/knowledge-medium/pr-preview/pr-1930/src/data/drawnSubtree.js\":\"c23d956e7c96a882\",\"/knowledge-medium/pr-preview/pr-1930/src/data/facetBridge.js\":\"8982ec53f1d7acbf\",\"/knowledge-medium/pr-preview/pr-1930/src/data/facets.js\":\"da480b1601fde8d4\",\"/knowledge-medium/pr-preview/pr-1930/src/data/globalState.js\":\"8f74f7ae484b1a9c\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/aliasClaimRederiveProcessor.js\":\"c7126378968c10b6\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/ancestorBatch.js\":\"983091ba418c3b1d\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/blockTypeTypeifyProcessor.js\":\"4271e2c9757a0d89\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/clientSchema.js\":\"0852c082c08ef133\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/commitPipeline.js\":\"3e226aa49112eb2a\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/devAssertions.js\":\"ddc4a3b41b130106\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/firstSync.js\":\"901ab912202e5494\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/freshInitialLoad.js\":\"8130d77cd0ddc5b9\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/graphBackfillClaim.js\":\"948232af810312a5\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/handleStore.js\":\"a9fa2b9fee5105a7\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/idleMarkerJobs.js\":\"845b69fa58f94565\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/initialDownload.js\":\"14ed5e882411bc17\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/initializeClientDatabase.js\":\"0cf04f6b88f3d400\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/jsonCanonical.js\":\"bcf655e84fd3b6f3\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/kernelInvalidation.js\":\"978f74b313b56766\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/kernelProcessors.js\":\"e8780230d5aa0533\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/kernelQueries.js\":\"98d72aaa2e98c5c7\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/mergeTypeMembershipProcessor.js\":\"1907906a92c34868\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/normalizeReferencesProcessor.js\":\"5633b78255fd035e\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/poolInstrumentation.js\":\"cfea8349d6435eeb\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/processorRunner.js\":\"a34dadfb467ade22\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/propertyCellBackfill.js\":\"6425adb4b8b5ebb4\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/propertyChildMint.js\":\"d8a02eb2782b2da9\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/propertyChildrenProcessor.js\":\"1ef813012a211676\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/propertyDefinitionChangeProcessor.js\":\"999dd95e227e33d7\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/propertyDefinitionSynthesis.js\":\"21cade0571db8e7e\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/propertyKeyScan.js\":\"a3f4db13281214b0\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/propertySchemaResolution.js\":\"8dd13589c6569c15\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/propertyValueEdits.js\":\"d40bedfaa6c794a7\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/raiseProtocol.js\":\"a2c2151cd6c5db60\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/readBatch.js\":\"f71f6e59199484db\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/refProjection.js\":\"87caf66bd169e92c\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/referenceTargetLookups.js\":\"e7b501cda1c1949b\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/referenceTargetProcessor.js\":\"5db915883f3fcdcc\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/replayMerge.js\":\"6e778513e594df62\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/sqlBinds.js\":\"9e8cf86b028facb3\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"5a86a378ce0ae311\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/syncObserver/arrivalProcessors.js\":\"ed2e285906e5ade4\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/syncObserver/invalidate.js\":\"a9a239fc15821917\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/syncObserver/materialize.js\":\"6951042171c099c3\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/syncObserver/observer.js\":\"a776cdc232af9905\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/syncObserver/reconcile.js\":\"ee361a23c269648a\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/timingMetrics.js\":\"db80d88c6d70be67\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/treeQueries.js\":\"c4d70b573520b8c2\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/txEngine.js\":\"7894479370c6de58\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/txSnapshots.js\":\"ee32aa19f7a418bf\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/typedBlockQuery.js\":\"b0ca155aaff58d5a\",\"/knowledge-medium/pr-preview/pr-1930/src/data/internals/undoManager.js\":\"75d646e1bc011f05\",\"/knowledge-medium/pr-preview/pr-1930/src/data/invalidation.js\":\"9e5fb6d9800dc916\",\"/knowledge-medium/pr-preview/pr-1930/src/data/kernelDataExtension.js\":\"6d9aa94021cf34a3\",\"/knowledge-medium/pr-preview/pr-1930/src/data/kernelPage.js\":\"727fbbf0e93f0f5f\",\"/knowledge-medium/pr-preview/pr-1930/src/data/kernelValuePresetCores.js\":\"d7d1bb52153154e2\",\"/knowledge-medium/pr-preview/pr-1930/src/data/localDbCorruptionSignal.js\":\"07de82f6c99c9dd5\",\"/knowledge-medium/pr-preview/pr-1930/src/data/localDbStorage.js\":\"89b85c9cc096db3b\",\"/knowledge-medium/pr-preview/pr-1930/src/data/localDbVfs.js\":\"015dee0300aebdac\",\"/knowledge-medium/pr-preview/pr-1930/src/data/localSchema.js\":\"ab852b4c4b655dda\",\"/knowledge-medium/pr-preview/pr-1930/src/data/maintenance.js\":\"a02aee288dae9ac5\",\"/knowledge-medium/pr-preview/pr-1930/src/data/mergeProperties.js\":\"a97c39fa621a7230\",\"/knowledge-medium/pr-preview/pr-1930/src/data/metricsConsoleHook.js\":\"96cd80fe67456143\",\"/knowledge-medium/pr-preview/pr-1930/src/data/migrationsPage.js\":\"0ce2a53818535b2d\",\"/knowledge-medium/pr-preview/pr-1930/src/data/mutators.js\":\"e9f3698469d0c80c\",\"/knowledge-medium/pr-preview/pr-1930/src/data/orderKey.js\":\"c1613cb58cd32cd2\",\"/knowledge-medium/pr-preview/pr-1930/src/data/orderKeyPlacement.js\":\"494dc65c26607771\",\"/knowledge-medium/pr-preview/pr-1930/src/data/outlineSurface.js\":\"fc752bd1f8cd8efb\",\"/knowledge-medium/pr-preview/pr-1930/src/data/pendingEditorContent.js\":\"d50b0b00138c4911\",\"/knowledge-medium/pr-preview/pr-1930/src/data/pendingUploadsSql.js\":\"f196c92d6d6b263e\",\"/knowledge-medium/pr-preview/pr-1930/src/data/pluginStateExtensions.js\":\"cefc21bb31ad7e3c\",\"/knowledge-medium/pr-preview/pr-1930/src/data/powerSyncLogger.js\":\"2961490f47b344b2\",\"/knowledge-medium/pr-preview/pr-1930/src/data/projectorRuntime.js\":\"7c7fcc1eb5fb6238\",\"/knowledge-medium/pr-preview/pr-1930/src/data/properties.js\":\"6ff3ea73cb898e0b\",\"/knowledge-medium/pr-preview/pr-1930/src/data/propertiesPage.js\":\"cb5ca2112b09bbd5\",\"/knowledge-medium/pr-preview/pr-1930/src/data/propertyChildren.js\":\"687f1686f32cc5ca\",\"/knowledge-medium/pr-preview/pr-1930/src/data/propertyDefinitionFanout.js\":\"18d6f15e4e892c65\",\"/knowledge-medium/pr-preview/pr-1930/src/data/propertyDefinitionMetadata.js\":\"55fe40ee91cff8ce\",\"/knowledge-medium/pr-preview/pr-1930/src/data/propertyDefinitionRegistry.js\":\"d0711aa5aaf94f52\",\"/knowledge-medium/pr-preview/pr-1930/src/data/propertyDisplayMode.js\":\"2624f43681b6395e\",\"/knowledge-medium/pr-preview/pr-1930/src/data/propertyRowCreation.js\":\"327049958b99bfa5\",\"/knowledge-medium/pr-preview/pr-1930/src/data/propertySchemaCreation.js\":\"7a50d61ee1482c12\",\"/knowledge-medium/pr-preview/pr-1930/src/data/propertySeeds.js\":\"1701af9a90cc0e5e\",\"/knowledge-medium/pr-preview/pr-1930/src/data/recentsPage.js\":\"cc38f845d399fa71\",\"/knowledge-medium/pr-preview/pr-1930/src/data/refTargetComparableProperty.js\":\"8ae2f88fe1b7d6ff\",\"/knowledge-medium/pr-preview/pr-1930/src/data/referenceBlock.js\":\"d34be00532c1056d\",\"/knowledge-medium/pr-preview/pr-1930/src/data/rejectedUploads.js\":\"1234b8bf8ccd38c5\",\"/knowledge-medium/pr-preview/pr-1930/src/data/releasePowerSyncConnection.js\":\"5c30e0fee5acb446\",\"/knowledge-medium/pr-preview/pr-1930/src/data/repo.js\":\"7060ddfd215d7659\",\"/knowledge-medium/pr-preview/pr-1930/src/data/repoProvider.js\":\"376bdaedaf786770\",\"/knowledge-medium/pr-preview/pr-1930/src/data/rowProperty.js\":\"b363e10ecb4bea0f\",\"/knowledge-medium/pr-preview/pr-1930/src/data/searchFilter.js\":\"4b40d20edfe27b5d\",\"/knowledge-medium/pr-preview/pr-1930/src/data/seedIdentityLedger.js\":\"fafc19afbe31f4e5\",\"/knowledge-medium/pr-preview/pr-1930/src/data/stateBlocks.js\":\"3fc1739d0ac81ded\",\"/knowledge-medium/pr-preview/pr-1930/src/data/structuralEditPolicy.js\":\"96cf2ab3850e8e0d\",\"/knowledge-medium/pr-preview/pr-1930/src/data/structuralInsert.js\":\"8d08551bd1da392a\",\"/knowledge-medium/pr-preview/pr-1930/src/data/subtreeDelete.js\":\"814d80f51a08d78c\",\"/knowledge-medium/pr-preview/pr-1930/src/data/syncStreamLock.js\":\"5c9b47b23acfd68d\",\"/knowledge-medium/pr-preview/pr-1930/src/data/syncedTableSqlRecognizer.js\":\"f0d7ebe4e118357a\",\"/knowledge-medium/pr-preview/pr-1930/src/data/syncedTableWriteGuard.js\":\"5d174019a40f5c48\",\"/knowledge-medium/pr-preview/pr-1930/src/data/targets.js\":\"c212679ee013ddc7\",\"/knowledge-medium/pr-preview/pr-1930/src/data/typeColors.js\":\"b0bb60bfa48f6662\",\"/knowledge-medium/pr-preview/pr-1930/src/data/typeDefinitionMetadata.js\":\"004b99f6e0dd6a58\",\"/knowledge-medium/pr-preview/pr-1930/src/data/typeDefinitionRegistry.js\":\"599ea934ac545b91\",\"/knowledge-medium/pr-preview/pr-1930/src/data/typeExtraction.js\":\"28a2cd28eca93a54\",\"/knowledge-medium/pr-preview/pr-1930/src/data/typeInitialValues.js\":\"dbebb19e6ad2210a\",\"/knowledge-medium/pr-preview/pr-1930/src/data/typePropertyGroups.js\":\"59ae6870411eadde\",\"/knowledge-medium/pr-preview/pr-1930/src/data/typeSeeds.js\":\"76a798bd0eeca2b2\",\"/knowledge-medium/pr-preview/pr-1930/src/data/typeTagger.js\":\"1f5214cf7b86eb5e\",\"/knowledge-medium/pr-preview/pr-1930/src/data/typedRecords.js\":\"e8a14c3fbd11f365\",\"/knowledge-medium/pr-preview/pr-1930/src/data/typesPage.js\":\"c4d054e9a66fa4b3\",\"/knowledge-medium/pr-preview/pr-1930/src/data/userPrefs.js\":\"9d274b3956c45988\",\"/knowledge-medium/pr-preview/pr-1930/src/data/userSchemasService.js\":\"0840a390a7193d16\",\"/knowledge-medium/pr-preview/pr-1930/src/data/userTypesService.js\":\"ddda7710480a9991\",\"/knowledge-medium/pr-preview/pr-1930/src/data/valuePresetRegistry.js\":\"d5347dfa549689b7\",\"/knowledge-medium/pr-preview/pr-1930/src/data/visibleChildren.js\":\"2f6f9454b769d7c4\",\"/knowledge-medium/pr-preview/pr-1930/src/data/workspaceConversion.js\":\"1d700976581131bd\",\"/knowledge-medium/pr-preview/pr-1930/src/data/workspaceFirstSync.js\":\"57fa5ef2ecd93daf\",\"/knowledge-medium/pr-preview/pr-1930/src/data/workspaceIdNamespace.js\":\"e612303d85972408\",\"/knowledge-medium/pr-preview/pr-1930/src/data/workspaceSchema.js\":\"f555946c1cb4c920\",\"/knowledge-medium/pr-preview/pr-1930/src/data/workspaces.js\":\"ba13dda9b38150de\",\"/knowledge-medium/pr-preview/pr-1930/src/data/writeAheadLog.js\":\"ddf6860809578f0d\",\"/knowledge-medium/pr-preview/pr-1930/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1930/src/editor/BlockPasteShellDecorator.js\":\"25c32de69cec9ffd\",\"/knowledge-medium/pr-preview/pr-1930/src/editor/atTrigger.js\":\"ed93e458021356e2\",\"/knowledge-medium/pr-preview/pr-1930/src/editor/autocomplete.js\":\"d5e433bc5a830b72\",\"/knowledge-medium/pr-preview/pr-1930/src/editor/codeMirrorExtensions.js\":\"f159e3d488478d20\",\"/knowledge-medium/pr-preview/pr-1930/src/editor/contentFlush.js\":\"e7f03ad2b4c85823\",\"/knowledge-medium/pr-preview/pr-1930/src/editor/defaultInteractions.js\":\"92c714302ad6bd62\",\"/knowledge-medium/pr-preview/pr-1930/src/editor/editSettleSignal.js\":\"e454b1fd0f999f83\",\"/knowledge-medium/pr-preview/pr-1930/src/editor/insertImage.js\":\"5da3db937f22587d\",\"/knowledge-medium/pr-preview/pr-1930/src/editor/referenceCompletionRange.js\":\"e1402b22177a4e84\",\"/knowledge-medium/pr-preview/pr-1930/src/editor/referenceTargetTypes.js\":\"874a56038db3f625\",\"/knowledge-medium/pr-preview/pr-1930/src/editor/syntaxContext.js\":\"2649a995dbf4c2f4\",\"/knowledge-medium/pr-preview/pr-1930/src/editor/triggerMatch.js\":\"addf7a3351476b87\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/AppRuntimeProvider.js\":\"e63b9d316814e6f1\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/BlockFocusShellDecorator.js\":\"6c0676bf3975f663\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/ExtensionRenderBoundary.js\":\"da1f729cc9321de7\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/PanelContentRecovery.js\":\"d7e683c37485d953\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/apiCatalog.js\":\"e2b8374665e54d87\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/appRuntimeController.js\":\"9d322c2f8c8dd442\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/approveExtensionHere.js\":\"3c80c3b30309ad4b\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/armedCutAppMount.js\":\"06d7ef93780b4dee\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/batchableKeyedStore.js\":\"21d9d6b590eed888\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/blockInteraction.js\":\"16ed7519c7371ca8\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/blockSelectionAction.js\":\"30caa43e15256678\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/buildApprovalRecord.js\":\"ffff4a6f35a84d12\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/compileExtensionModule.js\":\"37fa66fa03d28947\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/compiledModuleCache.js\":\"34aeeb7ac3888b19\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/continuousGestures.js\":\"bce9e340744e12d2\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/core.js\":\"a18d80fb0f241b28\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/defaultRenderers.js\":\"013bb171a6148d81\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/definitionFanoutAppMount.js\":\"f32bb03fd935e219\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/dialogAppMount.js\":\"48d2b8af938b7292\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/dynamicExtensionSeeds.js\":\"2964666a1c7e558a\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/dynamicExtensions.js\":\"0d36b9c0b5f16faa\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/exampleExtensions.js\":\"9ed67b9386c6cd07\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/extensionApprovalStatus.js\":\"36426ee8120074a5\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/extensionImportPolicy.js\":\"2d83421913884c9d\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/extensionLoadErrorToast.js\":\"e555171d885f1d8b\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/extensionLoadErrors.js\":\"d323259d1c9a9374\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/extensionLookup.js\":\"338eaa6d7f60fc77\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/extensionToggles.js\":\"682c90895607f134\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/extensionUtilitiesCss.js\":\"5fd3cf5dcd5d7835\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/kernelPageDeletionGuard.js\":\"6091a7586cd6bba5\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/liveRuntime.js\":\"2d0713bb24fd9f07\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/normalizeExtensionSource.js\":\"f346d5e9dc4ea8a8\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/openExtensionsSettings.js\":\"757643f557ea10f7\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/overridesCache.js\":\"3c9f05ba1475d4da\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/pluginIds.js\":\"f11ab99d58c9ed86\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/processorRejectionToast.js\":\"191791f05215e87a\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/runtimeActions.js\":\"f6cad0c16e09e36e\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/runtimeContext.js\":\"db213b72e6e39a3c\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/staticAppExtensions.js\":\"9e3f400386dd2a76\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/staticDataExtensions.js\":\"5dd17dac8e6f4fd6\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/toastAppMount.js\":\"5cb7ecb906a42394\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/transpileExtension.js\":\"194d5e7f53095865\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/useOverrides.js\":\"89e90a4ed042fa89\",\"/knowledge-medium/pr-preview/pr-1930/src/extensions/useShortcutSurfaceActivations.js\":\"f848448cbb513956\",\"/knowledge-medium/pr-preview/pr-1930/src/facets/discoverToggleTree.js\":\"19dd59f4d4ae7ae9\",\"/knowledge-medium/pr-preview/pr-1930/src/facets/facet.js\":\"9b1ffd7af0d2fbf9\",\"/knowledge-medium/pr-preview/pr-1930/src/facets/resolveAppRuntime.js\":\"b28c65b8118467b3\",\"/knowledge-medium/pr-preview/pr-1930/src/facets/runtimeEvents.js\":\"46fdcde3989e5035\",\"/knowledge-medium/pr-preview/pr-1930/src/facets/togglable.js\":\"8ca8545a2b2047fd\",\"/knowledge-medium/pr-preview/pr-1930/src/facets/variantFacet.js\":\"d2eb30e937e39e0f\",\"/knowledge-medium/pr-preview/pr-1930/src/facets/verbFacet.js\":\"2641f0ed51f6cf68\",\"/knowledge-medium/pr-preview/pr-1930/src/hooks/block.js\":\"195921891bc720d3\",\"/knowledge-medium/pr-preview/pr-1930/src/hooks/focusedChild.js\":\"61481170638a6fc1\",\"/knowledge-medium/pr-preview/pr-1930/src/hooks/propertySchemas.js\":\"1cdb08df54661bf9\",\"/knowledge-medium/pr-preview/pr-1930/src/hooks/typeRegistry.js\":\"1ab4bd9ff1cb5676\",\"/knowledge-medium/pr-preview/pr-1930/src/hooks/useAncestorCrumbs.js\":\"22046c8e4fbf74b5\",\"/knowledge-medium/pr-preview/pr-1930/src/hooks/useAutocompleteListbox.js\":\"b367bd794aa0b0d0\",\"/knowledge-medium/pr-preview/pr-1930/src/hooks/useDebouncedSearch.js\":\"f61c9fc64f099136\",\"/knowledge-medium/pr-preview/pr-1930/src/hooks/useDebouncedValue.js\":\"3c3102042653bf02\",\"/knowledge-medium/pr-preview/pr-1930/src/hooks/useFacetValue.js\":\"6c43a46ff69b5b81\",\"/knowledge-medium/pr-preview/pr-1930/src/hooks/useIsFocalRender.js\":\"7cf04df4f36b3b04\",\"/knowledge-medium/pr-preview/pr-1930/src/hooks/useIsReadOnly.js\":\"117d9d8e78bfe1e7\",\"/knowledge-medium/pr-preview/pr-1930/src/hooks/useMaterializeBacklog.js\":\"78d6a91c4700c93d\",\"/knowledge-medium/pr-preview/pr-1930/src/hooks/useMinuteClock.js\":\"93e3b1703f6286e4\",\"/knowledge-medium/pr-preview/pr-1930/src/hooks/usePanelLayoutProjection.js\":\"7c45d2a4b5e331f5\",\"/knowledge-medium/pr-preview/pr-1930/src/hooks/usePendingInvitations.js\":\"b92163a579af558a\",\"/knowledge-medium/pr-preview/pr-1930/src/hooks/useRendererRegistry.js\":\"f7e2d8c715a38968\",\"/knowledge-medium/pr-preview/pr-1930/src/hooks/useRetainedFieldRows.js\":\"8666a61ffe64b0f6\",\"/knowledge-medium/pr-preview/pr-1930/src/hooks/useWorkspaces.js\":\"00c6e39afa04780c\",\"/knowledge-medium/pr-preview/pr-1930/src/lib/utils.js\":\"9f2e64eaf2821c53\",\"/knowledge-medium/pr-preview/pr-1930/src/main.js\":\"443ac60796b96ba6\",\"/knowledge-medium/pr-preview/pr-1930/src/markdown/MarkdownImage.js\":\"443505f69530ac68\",\"/knowledge-medium/pr-preview/pr-1930/src/markdown/blockSeparators.js\":\"8e9f017c7c7acc5e\",\"/knowledge-medium/pr-preview/pr-1930/src/markdown/context.js\":\"04bf4ad891dde631\",\"/knowledge-medium/pr-preview/pr-1930/src/markdown/defaultMarkdownExtension.js\":\"7101c031e31a58d4\",\"/knowledge-medium/pr-preview/pr-1930/src/markdown/extensions.js\":\"a9c9b57c2c0de46a\",\"/knowledge-medium/pr-preview/pr-1930/src/markdown/renderMarkdownHtml.js\":\"a02a6ea8b991a5c3\",\"/knowledge-medium/pr-preview/pr-1930/src/minimal-editor.js\":\"8bc0505a578c4074\",\"/knowledge-medium/pr-preview/pr-1930/src/paste/armedCut.js\":\"ccec107ce2d8ef4f\",\"/knowledge-medium/pr-preview/pr-1930/src/paste/captureMediaVerb.js\":\"134441754ab423e6\",\"/knowledge-medium/pr-preview/pr-1930/src/paste/clipboard.js\":\"71ca116cd6aea324\",\"/knowledge-medium/pr-preview/pr-1930/src/paste/decision.js\":\"670e90e184694090\",\"/knowledge-medium/pr-preview/pr-1930/src/paste/operations.js\":\"2d76404bb40f62cb\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/account-header/AccountHeaderItem.js\":\"4184571afa198e6f\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/account-header/index.js\":\"18f0187d53e779ad\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"c310aece4bcb6e41\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-dispatch-companion/askAgent.js\":\"40a22e76ec2bc9ca\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-dispatch-companion/askedStore.js\":\"3b6663343b648d2f\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"5c6fe40b5f732779\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-dispatch-companion/chipState.js\":\"4654d69e73ad75cb\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-dispatch-companion/dataExtension.js\":\"ba25898905690e56\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-dispatch-companion/index.js\":\"d811bb9630d1c1df\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"70cdb6a68d39277f\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-dispatch-companion/retryAgent.js\":\"463e99609cf90f8b\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-dispatch-companion/schema.js\":\"f0726709149263c3\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/AgentTokensDialog.js\":\"737a67c170ccd1ba\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/BridgePairingDialog.js\":\"40aeb67b9cf0b935\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/addMedia.js\":\"47eade49f40991a5\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/agentViews/backlinks.js\":\"67a49ac0ff648bd8\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/agentViews/block.js\":\"87b263f704c22668\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/agentViews/context.js\":\"52eb7f55a6931191\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/agentViews/displayIds.js\":\"45fdd54bdb0b3c9b\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/agentViews/index.js\":\"3b0cad8b59da4f70\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/agentViews/outline.js\":\"1c7e7c4242693153\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/agentViews/properties.js\":\"2a8caa34c48924bb\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/agentViews/refs.js\":\"66cd0874ba373501\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"905cd149ae226ad5\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/agentViews/search.js\":\"bc53714bf64917a9\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/agentViews/shared.js\":\"a3a6fa409dfb6dad\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"e2763d31f078d607\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/agentViews/text.js\":\"64a340e070474750\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/agentWrites.js\":\"0580b42b18d19107\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/authoringCatalog.js\":\"6af5d792c75ffd77\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/blockRefTargets.js\":\"084f71af77d5640a\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/bridge.js\":\"d0d11f7b300ea310\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/bridgeLoop.js\":\"75cf9ec0948856a3\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/changeHistory.js\":\"009902d59e41468b\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/commands.js\":\"a0a1ceaeb8d4571b\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/commentsCommands.js\":\"818899e960e75f7b\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/dataExtension.js\":\"f0abfc0375226d05\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/dataModelGuide.js\":\"c43c2133fbfd8be2\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/dayPropertyInputs.js\":\"c8b72411a13f6c65\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/describeRuntime.js\":\"1601a02ce1645ee0\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/extensionLint.js\":\"4b2fe7be130c7539\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/grainAudit.js\":\"04c1280f9c1418bc\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/healthCommand.js\":\"39115c9e07dc0d22\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/index.js\":\"f165ff53536d9ab9\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/presetIdentity.js\":\"a71374cc7f766a14\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"d5c44943ab818859\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/readMedia.js\":\"ca83e7a975e189cc\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/schema.js\":\"25868f694ada0714\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/serialization.js\":\"ef0ddd23de63aac8\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/targets.js\":\"2e2dae52996c74c0\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/tokens.js\":\"7d5885dbda248160\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/watchEvents.js\":\"3d6f63a0d0557271\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/workspaceGuard.js\":\"6a8fba0d2826adff\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/agent-runtime/writeCommands.js\":\"26e61deac5e97aee\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/alias/AliasCollisionToast.js\":\"29e94a8225667c26\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/alias/DuplicateNameBanner.js\":\"9f800c0065bbc157\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/alias/collisionMerge.js\":\"14746f225c7f57c4\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/alias/dataExtension.js\":\"8d32e30c5b8692cf\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/alias/index.js\":\"c043173ee449e7fd\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/alias/mergeCollisionAction.js\":\"84dcd2ba19c966d2\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/alias/pageStyling.js\":\"0117266237f09372\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/alias/rejectionToast.js\":\"710ce5ac55edb6ac\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/alias/syncProcessor.js\":\"f44ac29dac55aacf\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/actions.js\":\"e6ad48bd482c77c6\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/addComment.js\":\"66a70f57c31ae497\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/anchor.js\":\"73eef6a746051a9b\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/anchorState.js\":\"c77f65fc74f0165a\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/commentLinks.js\":\"c3c85934512879c8\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/confirmThreadDeletion.js\":\"302b9b6290b62796\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/container.js\":\"f89550822743116e\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/dataExtension.js\":\"534feac3df58b62d\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/deleteComment.js\":\"545f25144ed606f0\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/highlights.js\":\"51d9b55d7efbcaeb\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/index.js\":\"3692990c3536a336\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/linkedCommentsPill.js\":\"5901f961fdb644e7\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/margin.js\":\"48879d7c62023a8b\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/marginAnchorLinks.js\":\"44c7e85c6f6a903e\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/marginSchema.js\":\"6213044e89bedbc3\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/newComment.js\":\"fc53e603b7e9e7c9\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/ownThreadPicker.js\":\"1bf0e9185c7d9b21\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/placement.js\":\"d2d5b7a5b4f87f8d\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/queries.js\":\"f9eb59d02351c7c2\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/quotePosition.js\":\"b4344b498ae979b6\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/quotedIn.js\":\"ae9cd44403fdea7b\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/quotedRange.js\":\"afb6f22ce2919cf7\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/rangeRefs.js\":\"50a6972edfbb0080\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/readHighlights.js\":\"6ebb537f61d0dd22\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/readSelection.js\":\"8d1943d1a4d11942\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/readSelectionUi.js\":\"41aa02da3202e58e\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/reanchor.js\":\"1aa87776b956027b\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/schema.js\":\"a26aaddaf979b7df\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/scope.js\":\"52c3493132f6f316\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/scopeThreads.js\":\"bf4382a2fe0303b6\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/splitRetarget.js\":\"d12fba5160b488f7\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/suggestionCard.js\":\"efb69eee00dcc4c2\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/suggestions.js\":\"f0c9383457573100\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/summaries.js\":\"7e5f0c80766d22c6\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/summaryBatch.js\":\"4e11f8abec750146\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/surface.js\":\"886dcc95f2a9e244\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/threadNavigation.js\":\"5cd88a4beb8916dd\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/threads.js\":\"4a6b021815b11b5e\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/ui.js\":\"ce74233a35b0ca22\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/annotations/uiStore.js\":\"f8564c1de5c90d24\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/app-intents/appIntents.js\":\"438d64c677ef31e6\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/app-intents/index.js\":\"d5f1a941a1a5f7a6\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/app-update-prompt/index.js\":\"c577798c6d423d7b\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/app-update-prompt/status.js\":\"c429354c670b8cd1\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"20c67538ac458e6a\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/MediaBlockRenderer.js\":\"15ed4556cf08f223\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/MediaDownLaneReplicator.js\":\"89626c8e9d9b3673\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/MediaUploadReconciler.js\":\"a4bd2524554e4404\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/assetDownLane.js\":\"411de34631190815\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/assetResolver.js\":\"8d14238402bf8f39\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/assetUpload.js\":\"8a7bc3466bd30bb2\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/attachmentCleanerIO.js\":\"1d507bc49dea7f0f\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/audit/supabaseAuditIO.js\":\"e9e16999d7ab3bc0\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/blobStore.js\":\"aa529bf3ad2a59e6\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/browserMedia.js\":\"07e1ef87070257bd\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/byteStore.js\":\"df0fe6c962afeb84\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/cleanerIO.js\":\"61fc5f32c3d21475\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/cleanupAttachments.js\":\"8bd9380914658218\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/dataExtension.js\":\"6f9918132a0ae8a0\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/downLane.js\":\"0581f141982df294\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/index.js\":\"f894502f404c4b1d\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/insertImageContribution.js\":\"17b11e10dc08b3fa\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/laneArming.js\":\"ceb5e4385edac803\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/laneLock.js\":\"6dcaeb5a8dbb466b\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/mediaBlock.js\":\"a2415fb7db5ba718\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/mediaCapture.js\":\"bc0a7204beebbce8\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/mediaLanes.js\":\"a62186d9755aa380\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/mediaViewers.js\":\"27bc3cd0ea199ab1\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/mediaViewersFacet.js\":\"22e330c506cf63e9\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/pasteCapture.js\":\"cefb28ffbafea6ce\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/resolver.js\":\"05a840a7271dc301\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/retryUploadsAction.js\":\"871dc460043d8c5a\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/storagePaths.js\":\"873005b34b6acbe9\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/uploadDrain.js\":\"090bb6c97a0d7473\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/uploadLaneStatus.js\":\"b744f1c9934341de\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/uploadReconcile.js\":\"636d90aeaaa62de9\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/uploadRecovery.js\":\"d6895bc7e6d4cfa4\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/uploadStore.js\":\"91e85a5a78a7170e\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/attachments/useAssetObjectUrl.js\":\"c4d1e435229686de\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"7b73bc91894d5118\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/backlinks-view/BacklinksViewSection.js\":\"ffb562e5982b6b8f\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/backlinks-view/facet.js\":\"714f39d1a2b984ae\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/backlinks-view/index.js\":\"5d143ff7d5481916\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/backlinks-view/prop.js\":\"c2c7993401a0716f\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/backlinks/BacklinkFilters.js\":\"6ae6bce5ba8d3b80\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"93f896e539419f6c\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/backlinks/BlockEntry.js\":\"df4264d12cc7f9df\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/backlinks/LinkedReferences.js\":\"41a4e84686f00ee6\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"38bffbe9aad60780\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/backlinks/dailyNoteDefaults.js\":\"6fe93fd373387ec2\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/backlinks/dataExtension.js\":\"e255e6cbc337cd48\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/backlinks/edgeExclusions.js\":\"44105d88777483fb\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/backlinks/filterProperty.js\":\"b5b8f730fb606d09\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/backlinks/index.js\":\"b74e886831d19132\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"e1b26e59219aed26\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/backlinks/inline-counts/applies.js\":\"ac83762e75b3be11\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/backlinks/inline-counts/countQuery.js\":\"b174cb54c1ac78c2\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/backlinks/inline-counts/expansionStore.js\":\"dd4e8a271d2786c9\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/backlinks/inline-counts/index.js\":\"f8aa9a3b42542788\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"46a3473cad53d18e\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/backlinks/presentationInvalidation.js\":\"c84e5c814e554035\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/backlinks/propertyEditorOverride.js\":\"15da97c9e20c6749\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/backlinks/propertyFilter.js\":\"411105ceaa24d154\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/backlinks/query.js\":\"407e0da469e8f825\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/backlinks/resolveFilter.js\":\"dfb74b405363bc8a\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/backlinks/sourceBatch.js\":\"11652e2b24d97cb7\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/backlinks/sources.js\":\"1b2d6d8036ca6b87\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/backlinks/useBacklinks.js\":\"8397ec964d7b8929\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"40a005506a9230a2\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/birthday/BirthdayCelebration.js\":\"c8d1f263adcf4d4e\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/birthday/BirthdayOverlay.js\":\"41a30a1787e6a28b\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/birthday/gate.js\":\"2780158524b2f7b3\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/birthday/index.js\":\"4d533ca6193c4377\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/birthday/wolfTheme.js\":\"7c69f69b9be30ed9\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/block-drag/BlockDragLayer.js\":\"4217e148ec32e545\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/block-drag/dragController.js\":\"d45f5bc00580af49\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/block-drag/dropTarget.js\":\"a623fc5b3c1a0343\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/block-drag/index.js\":\"51570c122ac81241\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/block-drag/projection.js\":\"b5f0b1f4c67ed1fd\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/block-info/BlockMetaCard.js\":\"c83f0d1fbf966e23\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/block-info/index.js\":\"4f8092e569c11d9b\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/block-tagging/AddTagDialog.js\":\"cd9d847d8db5f210\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"ddc1a2f3dddc0ba2\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/block-tagging/TagNameIssueHint.js\":\"8bb193b33d034af8\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/block-tagging/addTagAction.js\":\"8b636277e67e8b59\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/block-tagging/appendTag.js\":\"b77b7c00476e2e37\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/block-tagging/config.js\":\"495a9ecfef0d83fa\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/block-tagging/dataExtension.js\":\"33ef098d4ad1a90b\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/block-tagging/index.js\":\"0238c7fbe5549928\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/block-tagging/propertyEditorOverride.js\":\"295f27245067d5b1\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/breadcrumbs/BreadcrumbList.js\":\"8e6f489bdd78f900\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"6e8a11a113914bda\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/breadcrumbs/Breadcrumbs.js\":\"5bcd5b1d32a08681\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"8abe6ef4f61b5c11\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"845c8f4857dc4ff7\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/breadcrumbs/index.js\":\"9ad8d6bb7b91edd8\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"99447026c6f287d8\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/character-counter/CharacterCountItem.js\":\"676afffa371182a5\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/character-counter/ProfilePropertyEditor.js\":\"230378b3e5a6d0d2\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/character-counter/actions.js\":\"43d6289775690b69\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/character-counter/blockType.js\":\"04808a4c0e6c2a28\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/character-counter/charCount.js\":\"9591e2644f698d92\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/character-counter/dataExtension.js\":\"27a813dd7bf63987\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/character-counter/index.js\":\"bda839b1a6391ef1\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/character-counter/profiles.js\":\"62ffb1e8a60b8bf8\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/character-counter/properties.js\":\"d896e2cc3a45e79a\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/character-counter/subtree.js\":\"7fb84a81250faa50\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/character-counter/textCounts.js\":\"e0f271b30791f735\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/colemak-keybindings/index.js\":\"a0ec5406d7e886e3\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/command-palette/CommandPalette.js\":\"bbdcc2603ce6d60c\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/command-palette/HeaderItem.js\":\"ebf4512a96b8fa87\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/command-palette/context.js\":\"d799e9c201e41d2d\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/command-palette/index.js\":\"818c7157a181a727\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/command-palette/selection.js\":\"ec65ba3d44aefea7\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/command-palette/toggleStore.js\":\"f53219c852849ad8\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/command-palette/useCommandPaletteActions.js\":\"2a3d21f7788ccfb0\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/contributors/ContributorBadges.js\":\"7eb113a16ec2945d\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/contributors/ProfilePicture.js\":\"8ce401123cf1e48b\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/contributors/author.js\":\"b11824ae9148c462\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/contributors/codeMirrorExtensions.js\":\"94f57ec4a3673a20\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/contributors/dataExtension.js\":\"1b8798c096724ebc\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/contributors/index.js\":\"4b8ca3e2ef56098c\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/contributors/mentionAutocomplete.js\":\"1a24d4b41c193f54\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/contributors/processor.js\":\"3ac98bccbca7301a\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/contributors/profiles.js\":\"e5bc42632cce0686\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/contributors/queries.js\":\"dc5278444039fb9f\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/contributors/schema.js\":\"4626e126806e0d84\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/contributors/useCommentAuthor.js\":\"f1f3614e32a101b4\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"13b9e62bc7ae6a86\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/cursor-follows-scroll/followOrigin.js\":\"7359edc3d93934ba\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/cursor-follows-scroll/index.js\":\"435adff245e22282\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"4b03e484c795f6ba\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"3a5136fc3d1a42fb\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/daily-notes/CalendarGrid.js\":\"3aa8903940e47eb0\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/daily-notes/DailyNotePicker.js\":\"5c662bc20cb8cf44\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"e4f8e90d79c3bb66\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/daily-notes/DateNavDecorator.js\":\"ce8c030937ab04ce\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/daily-notes/DateScrubOverlay.js\":\"09e2314a85a508dd\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/daily-notes/DayPropertyControl.js\":\"919f1aeb37e8feb5\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/daily-notes/DayValueReferenceControl.js\":\"8e5581b3bf008e88\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/daily-notes/HeaderItem.js\":\"2dcb8a84dcac5c32\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/daily-notes/ReschedulePicker.js\":\"11c1175f49f33d93\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/daily-notes/SpreadDatesDialog.js\":\"48c6464874927d3b\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/daily-notes/actions.js\":\"b33db70c99b20e22\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/daily-notes/blockDateAdapter.js\":\"82f7b46037ecea67\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/daily-notes/calendar.js\":\"1607c66002385c37\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/daily-notes/dailyNotes.js\":\"5b35a2580b47ba79\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/daily-notes/dataExtension.js\":\"ec2c8a4f51dc9b4c\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/daily-notes/dateScrubActions.js\":\"b4a3ad4228fcc4c6\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/daily-notes/dateScrubGesture.js\":\"6fae4c00d20d271b\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/daily-notes/dateScrubGestureActions.js\":\"ed0a9a87277c7c97\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/daily-notes/dateScrubRecognizer.js\":\"59b7a5df2ba1f946\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/daily-notes/dayProperty.js\":\"ad731c636f25554b\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"4ab302c1bc4daf36\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/daily-notes/deletionGuard.js\":\"b2cce9058fb5fda6\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/daily-notes/dueQuery.js\":\"ae04fc5d7acb1348\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/daily-notes/index.js\":\"f699ecaf269b6eb5\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/daily-notes/landing.js\":\"97f96533c502ec59\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/daily-notes/localSchema.js\":\"94442c639cb34e7c\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/daily-notes/referenceDateAdapter.js\":\"482cfb027930e0f2\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/daily-notes/rescheduleAction.js\":\"954faf69eac5754a\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/daily-notes/schema.js\":\"916504f13b990d00\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/daily-notes/spreadBlockDates.js\":\"f1a900a66dc009e8\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/daily-notes/spreadDatesAction.js\":\"b2d1d0c240955fe2\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/daily-notes/today.js\":\"6eb688a6faff0b35\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"5c8aaac1509d4312\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"ff3891c3d79bd842\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/data-integrity/audit.js\":\"93d3f59190965e2d\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/data-integrity/auditAction.js\":\"0766173e2b1a7daf\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/data-integrity/auditRanges.js\":\"38f58325b07fc1ed\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/data-integrity/diagnosticsSource.js\":\"df26c73e0b7501f2\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/data-integrity/divergenceScan.js\":\"7949b8bafaad03ca\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/data-integrity/index.js\":\"c399cba22f1452e7\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/data-integrity/propertyChildrenChecks.js\":\"b364a0d57eaef199\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/data-integrity/referencesMirror.js\":\"77a760555e95fd77\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/data-integrity/rowJson.js\":\"a04563d4ae5f0968\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/data-integrity/schedule.js\":\"e525ba62767620d4\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/data-integrity/store.js\":\"2593d328b5eb6858\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/db-maintenance/action.js\":\"6a1a96ed6b8addf7\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/db-maintenance/index.js\":\"279118709a7bd72d\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/db-maintenance/plugin.js\":\"0d5e5ac4d3eafb5f\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"71bbfd29520c53ee\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/db-mirror/actions.js\":\"7bf507966824cfbd\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/db-mirror/changeMarker.js\":\"a54c51b698a0583a\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/db-mirror/diagnostics.js\":\"3e546147540fe542\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/db-mirror/fileSystemAccess.js\":\"0a338bf82c92f158\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/db-mirror/filenames.js\":\"dc74e93ca916531b\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/db-mirror/index.js\":\"a11640124a63fbe7\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/db-mirror/mirror.js\":\"b77f656168d2b756\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/db-mirror/runLock.js\":\"8bc2033bf4a60338\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/db-mirror/runtimeHealth.js\":\"4616fa752b711616\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/db-mirror/schedule.js\":\"b4b1ee1a5d8afff6\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/db-mirror/store.js\":\"1ccd0d1bf7f697f4\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/default-themes/index.js\":\"723db64d837ad97c\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/default-themes/themes.js\":\"29106d6b84b07ffb\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/diagnostics/facet.js\":\"ce16037c5f9eb2c6\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/diagnostics/useDiagnostics.js\":\"3509fedb63bfe2f0\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/extension-prompts/dismissals.js\":\"7d6149d66d27eca5\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/extension-prompts/index.js\":\"aa874edaf276b5db\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/extension-prompts/status.js\":\"93dea13ab4335514\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/extension-prompts/store.js\":\"999ac84ca5b30152\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"98d93222b2b548d9\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/extensions-settings/ExtensionsSettings.js\":\"ddaeddc673d41ac2\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/extensions-settings/actions.js\":\"6a69543becb10c5e\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/extensions-settings/config.js\":\"36bf11110c9d3e90\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/extensions-settings/dataExtension.js\":\"adbcf03f2db053a3\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/extensions-settings/effect.js\":\"2859218aba4c0847\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/extensions-settings/index.js\":\"bce5f39e0a0b9794\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/extensions-settings/propertyEditorOverride.js\":\"64b85e71f72c8cf2\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/extensions-settings/useToggleTree.js\":\"40f825a06da78a18\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/extract-type/ExtractTypeDialog.js\":\"765d0df47c842c42\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"40817694e2437572\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/extract-type/PropertyShapePicker.js\":\"be1d5991f30cc8a6\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/extract-type/action.js\":\"40f8bf62e2ae1d4f\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/extract-type/index.js\":\"254661d329229ca6\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/find-replace/FindReplaceDialog.js\":\"f02c2a209bda42f5\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/find-replace/HeaderItem.js\":\"dd8bc10eb2529004\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/find-replace/dataExtension.js\":\"88d045446e64c547\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/find-replace/index.js\":\"573a291c9e0108d5\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/find-replace/search.js\":\"90e9115c48dd864d\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/find-replace/toggleStore.js\":\"064e2c8a8fc8d9e7\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/geo/LocationPropertyEditor.js\":\"34200f553172d3c9\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/geo/MapView.js\":\"cb0a1230a4c928dc\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/geo/blockTypes.js\":\"a5af9828da4ddd0b\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/geo/codeMirrorExtensions.js\":\"f1790fb5351303eb\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/geo/createOrFindPlace.js\":\"ef0d43f64628c6c0\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/geo/currentLocation.js\":\"13ea16b8de126b24\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/geo/dataExtension.js\":\"dccab3a284322e24\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/geo/geoContentDecorator.js\":\"de8df0683b5f5e9e\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/geo/googlePlacesClient.js\":\"3eda30ed62144963\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/geo/index.js\":\"31aa06dd778a6d8d\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/geo/locationsPage.js\":\"2569d414feec280a\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/geo/mapViewport.js\":\"979bedeb5ef2cc94\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/geo/pickCurrentLocation.js\":\"d26d61a20f5f594d\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/geo/placeAutocomplete.js\":\"cafa9b15f754e574\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/geo/placeNameCollision.js\":\"bfc59fbaf8d76275\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/geo/properties.js\":\"0c8da2df47528f54\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/geo/propertyEditorOverrides.js\":\"69573ecbc7c142cb\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/geo/query.js\":\"bb69b4af7418ffb7\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/geo/usePlaceSearch.js\":\"f60a4100ee68d417\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"2d48961164f3e4a9\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"04dd9cb4dce6d1b4\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"29a332fcc31f9293\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/grouped-backlinks/config.js\":\"46503fe4204d9522\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/grouped-backlinks/dataExtension.js\":\"a8964986d675ff17\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/grouped-backlinks/facet.js\":\"74eac684ce682237\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/grouped-backlinks/grouping.js\":\"33ff14a7ae228223\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/grouped-backlinks/index.js\":\"7a5bfa9628ee3ec5\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"65900dfa23081504\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/grouped-backlinks/query.js\":\"e00593ecdc551e66\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/grouped-backlinks/resolveConfig.js\":\"e36d2c1a74b3d25f\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"e57ee90cc273a249\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"620c7c5dfd5a9c2a\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/html-document/HtmlDocumentContent.js\":\"9fc8002755156f92\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/html-document/HtmlFrame.js\":\"917fb5801790ebb2\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/html-document/actions.js\":\"e538300e3aeae372\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/html-document/blockType.js\":\"c5b3076fbbd0a060\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/html-document/confirmRunScripts.js\":\"39001b55d8c471c3\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/html-document/dataExtension.js\":\"87e7842567e615c8\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/html-document/frameAnnotations.js\":\"d0b8a6b1594ed57e\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/html-document/frameDocument.js\":\"75175e82d0d8456f\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/html-document/frameTheme.js\":\"5698df3eb6f3a9b4\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/html-document/index.js\":\"5803407ba8dbfa8a\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/html-document/scriptConsent.js\":\"88aeb30ce04a1b4b\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/html-document/sourceMap.js\":\"9624e9c59c43e03e\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/html-document/useDocumentScripts.js\":\"37710e4fa05b0ed8\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/interaction-metrics/index.js\":\"16265a4e2b14aec8\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/interaction-metrics/record.js\":\"b672ca554d25a9d3\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/interaction-metrics/recordStore.js\":\"9eea936773c7473b\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/interaction-metrics/responsiveness.js\":\"4bcf58734ca7e5e0\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/interaction-metrics/schedule.js\":\"7ff03ca7684de377\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/interaction-metrics/sessionContext.js\":\"ee7df5a501b6c4d9\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"01c0d9562bc1c26f\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"424e80b2b7ee4d2f\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/keybindings-settings/actions.js\":\"48ad682eebc147eb\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/keybindings-settings/config.js\":\"7530ef428f8df38c\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/keybindings-settings/dataExtension.js\":\"90744121047146ec\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/keybindings-settings/effect.js\":\"37cddb1f73db7fc5\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/keybindings-settings/index.js\":\"93713ed384ff08bc\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/keybindings-settings/keyCapture.js\":\"30aa1a97a5f86bd5\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/keybindings-settings/overrideStore.js\":\"037e8a445858325b\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"30a6504eb8cbf6ac\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/left-sidebar/HeaderItem.js\":\"8e5ceaa130dcc2fe\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/left-sidebar/LeftSidebar.js\":\"b2b38945efd42e94\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/left-sidebar/actions.js\":\"fa95b3842ca3e130\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/left-sidebar/facet.js\":\"ee9ef28013152c45\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/left-sidebar/index.js\":\"936cf235069b87c3\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/left-sidebar/shortcuts.js\":\"f31d61117038f3a5\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/left-sidebar/toggleStore.js\":\"4eea16bef4dcb48a\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/merge-blocks/MergePicker.js\":\"e4bd132135e7f6c3\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/merge-blocks/index.js\":\"3b83214f4cb03b68\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/merge-blocks/mergeAction.js\":\"f4be0421c53e9735\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/merge-blocks/strategy.js\":\"8662cef8f0a9ac59\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/mobile-bottom-nav/Button.js\":\"6ba4c65df4310dc0\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"527e0c9d66950393\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/mobile-bottom-nav/defaultItems.js\":\"44a4963d7346c0e2\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/mobile-bottom-nav/facet.js\":\"c79d4cafdc5f67c3\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/mobile-bottom-nav/index.js\":\"c42d4148a2776404\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"f13e26d2e467237b\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/mobile-keyboard-toolbar/actions.js\":\"49eb3ed8e3b77c55\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"f1ad7b4fead47d9c\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/mobile-keyboard-toolbar/facet.js\":\"0025cf59d0936cf9\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/mobile-keyboard-toolbar/index.js\":\"44b67b3a1d29b175\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/move-blocks/MoveDestinationPicker.js\":\"3a1f6de335300a93\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/move-blocks/blockSubtreeMembership.js\":\"b0d33f85c82b7e57\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/move-blocks/contextMenuItem.js\":\"1661b494598564de\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/move-blocks/index.js\":\"031c9aaf0732c9fc\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/move-blocks/moveAction.js\":\"c061abd7f9c6c892\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/move-blocks/moveBlocks.js\":\"e8e7192a890acc03\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/move-blocks/selectionAfterMove.js\":\"a8d6f6c005eb4151\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/onboarding/TutorialBanner.js\":\"c389cb5b8b86fa93\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/onboarding/action.js\":\"0f7f3b7372736a93\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/onboarding/bannerDismissal.js\":\"58d4fd452b23dfb5\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/onboarding/documents/cheatSheet.js\":\"0edc36d040221e54\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/onboarding/index.js\":\"3580b2bf6cece7d9\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/onboarding/keys.js\":\"5af30fcf8387c4aa\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/onboarding/landing.js\":\"be1eb6df3d7251a1\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/onboarding/outline.js\":\"5650dfae6ea76a10\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/onboarding/seed.js\":\"a798c2f9200dab1e\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/perf-monitor/PerfTrendDialog.js\":\"3678168ad84764af\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/perf-monitor/analyze.js\":\"de958a670c9ec214\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/perf-monitor/diagnosticsSource.js\":\"693f139ef7985cbc\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/perf-monitor/index.js\":\"310204c72387886f\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/perf-monitor/load.js\":\"842ba48413d261d1\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/perf-monitor/monitorRun.js\":\"845214dd5d0706e0\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/perf-monitor/schedule.js\":\"845c1bc76388834f\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/perf-monitor/series.js\":\"a3607287f3096fd1\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/perf-monitor/store.js\":\"ea82eb0ec33ca412\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/perf-monitor/trendAction.js\":\"04c1b5706c70044d\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/perf-monitor/verdict.js\":\"b88022ef1c3a5730\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/plain-outliner/clickToEditAction.js\":\"db42936769d6de87\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/plain-outliner/index.js\":\"c30feb5a0004a1ec\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/plain-outliner/interactions.js\":\"5f8745c61d35743e\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"5dabe4748854b85f\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/properties-migration/MigrationGate.js\":\"40e9f139c2cf5cba\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/properties-migration/MigrationGateDialog.js\":\"5768afb7aa44b885\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/properties-migration/action.js\":\"acdcd76a347408c7\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/properties-migration/index.js\":\"69dda9f9a5769993\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/properties-migration/localRunMessage.js\":\"c8065cba7709143c\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/properties-migration/plugin.js\":\"70278801f98e93a1\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/properties-migration/progressReport.js\":\"ef39564a2f3a223d\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/properties-migration/sweepProgress.js\":\"848c8e238841111b\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/property-rows/FieldRowRenderer.js\":\"bc780e05fff93eb2\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/property-rows/ValueRowRenderer.js\":\"d5d26ae1886bf338\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/property-rows/actions.js\":\"c1a30441fadc3c94\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/property-rows/autocomplete.js\":\"3d5494e395de5983\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/property-rows/fieldRow.js\":\"ad8551d8a36b8041\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/property-rows/index.js\":\"9b3b659fa4679405\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/property-rows/referenceWarning.js\":\"fb29a7eae67cf5ad\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/property-rows/valueAutocomplete.js\":\"3d72b0141cc61fac\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/property-rows/valueSchema.js\":\"866ec9ceaf529f26\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/quick-find/HeaderItem.js\":\"6bdcee712dfc3344\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/quick-find/QuickFind.js\":\"90ce8c3de03fa49e\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/quick-find/index.js\":\"bf4caa053bf4406f\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/quick-find/recents.js\":\"8e3dad43eb970d67\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/quick-find/resultItems.js\":\"2fa0605c3d3b10c0\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/quick-find/selection.js\":\"ff5ce8fd0b283b5e\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/quick-find/toggleStore.js\":\"50b3127f4ed1c37a\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/recents/HeaderItem.js\":\"adee5030fa1718ed\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/recents/RecentsPageBlockRenderer.js\":\"fa0684241d1d1028\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/recents/grouping.js\":\"69c801bee268b135\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/recents/index.js\":\"84d4c1e40d8f5f19\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/recents/target.js\":\"2946824243449e1c\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/references/codeMirrorExtensions.js\":\"948a5a0fcb02f1dc\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/references/contentPrefill.js\":\"45d0741fa0137a79\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/references/dataExtension.js\":\"f56cb56988222727\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/references/index.js\":\"5e12d1d62a6bf4c6\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"04cf29e63dbe3d2f\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/references/invalidation.js\":\"2fe4a805c10737e0\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/references/localSchema.js\":\"ea54def8784d053b\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/references/markdown/blockrefs/index.js\":\"498d524e739b3158\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"9690d0f57c61e931\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/references/markdown/index.js\":\"24299489fb8e9ca6\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/references/markdown/referenceNode.js\":\"9439bc90c0821d6e\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/references/markdown/remark-reference-occurrences.js\":\"e1600c9879bfa3ac\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"a72599b748fed2cf\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/references/markdown/wikilinks/index.js\":\"ed5a3fdf8c66b30e\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"aabbc125dde4016f\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"d02d31a6eb310e24\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/references/mergeRetargetProcessor.js\":\"2b9ad61fee26afda\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/references/parseFence.js\":\"5c2b88962a4a13dd\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/references/referenceParser.js\":\"b62007339d03bbea\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/references/referenceProjection.js\":\"f277683a760ed691\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/references/referencesProcessor.js\":\"e098189f5ec68ae4\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/references/renameProcessor.js\":\"da57bb3a280d7116\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/references/spanReplacement.js\":\"60bb82e2f3cb0c19\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/rich-paste/htmlToOutline.js\":\"2ae904f6e52a11f9\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/rich-paste/index.js\":\"5f831d4e09dc7a4c\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/rich-paste/normalizeClipboardDom.js\":\"95ad19bc5e6a3179\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/rich-paste/pasteDecision.js\":\"878c2e57d037cdc5\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/roam-import/action.js\":\"8d6a52d12b4ef631\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/roam-import/blockIds.js\":\"c10f2971f7879600\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/roam-import/content.js\":\"3aca81f5fd686570\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/roam-import/effect.js\":\"c5f62010270e5ba3\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/roam-import/ids.js\":\"7fc90fb57a9a9ed9\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/roam-import/import.js\":\"2537dbcecaa7837c\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/roam-import/index.js\":\"daffed8ab133330c\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/roam-import/plan.js\":\"bdf318686584ebe5\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/roam-import/plugin.js\":\"0f2a7597e9201d54\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/roam-import/promotion.js\":\"7e6cdcaf1953b59a\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/roam-import/properties.js\":\"7fe36f6e977ec9e8\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/roam-import/references.js\":\"44a0e8f56af60887\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/roam-import/report.js\":\"a22f39bc76361315\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/roam-import/roamMemo.js\":\"3bae80a4bd1c69e4\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/roam-import/runtime.js\":\"14e31cb0aa41c76c\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/roam-import/schemaReconciliation.js\":\"01dcf65259e6cb5c\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/roam-import/srsMarkers.js\":\"21391f6be2e5b3f9\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/roam-import/todo.js\":\"d263d028bcb7c765\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/roam-import/typeCandidates.js\":\"287a3f401e6e460f\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/roam-import/types.js\":\"245cce195eef60ca\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/search-health/index.js\":\"7c3608188ce2a3bd\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/search-health/store.js\":\"430fb196499312e6\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/shortcut-help/HeaderItem.js\":\"658080e682bbe5f1\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"3be14718e8c97769\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/shortcut-help/index.js\":\"2453d5ff3102a9ac\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/shortcut-help/model.js\":\"9ab162717fcf98b6\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/shortcut-help/toggleStore.js\":\"c2c4786e50f40ebf\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/shortcut-help/useKeyInspector.js\":\"317ea76261a61e16\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"c928cebadc9ad453\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/spatial-navigation/ShellDecorator.js\":\"d79546a357426ae3\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/spatial-navigation/actions.js\":\"fe7ba4a378d9d46c\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/spatial-navigation/exclusionsFacet.js\":\"c0d55623c194a0b3\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/spatial-navigation/index.js\":\"cdd5387cc5848d28\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/spatial-navigation/shell.js\":\"70e09a4579ce47c2\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/spatial-navigation/surface.js\":\"19eee62ea35d10c7\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/spatial-navigation/walker.js\":\"5b5124002becffed\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/srs-rescheduling/RescheduleToast.js\":\"e42c35450c9614a8\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/srs-rescheduling/dataExtension.js\":\"7770818b30ce7417\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/srs-rescheduling/index.js\":\"71352db836480dd6\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/srs-rescheduling/indicator.js\":\"faad31977228ee45\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/srs-rescheduling/moveSrsState.js\":\"7748c028bf468b12\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"f3725af4eea14776\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/srs-rescheduling/scheduler.js\":\"1a6c03ba84cd1a3f\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/srs-rescheduling/schema.js\":\"30e93aa8e7e7938e\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"51e45319eed62c43\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/srs-rescheduling/srsClipboard.js\":\"b7ade71456fac929\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"ad3d9400b2e274ab\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/srs-review/DailyNoteReviewHint.js\":\"c6e220049f6ee73f\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/srs-review/DeckPicker.js\":\"7dbdc381222e712f\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/srs-review/ReviewControls.js\":\"53d54a9a7725aaef\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/srs-review/ReviewDeckRenderer.js\":\"8762f621459c9c41\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/srs-review/ReviewSession.js\":\"538acaf662776721\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/srs-review/actions.js\":\"ce19bc6e39ef253e\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/srs-review/archive.js\":\"847b6ca8c0b017c9\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/srs-review/dataExtension.js\":\"259fc2099ed15605\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/srs-review/deck.js\":\"b2b192c9b6850868\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/srs-review/dueQuery.js\":\"de8caae8e1901035\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/srs-review/gradeDecision.js\":\"6952c73808bfebf1\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/srs-review/index.js\":\"72ebebc2a446f65a\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/srs-review/keyHints.js\":\"aa41f925423a441a\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/srs-review/reviewCardLayout.js\":\"23620e48cbcec544\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/srs-review/reviewProgress.js\":\"d6bfedcbce567eb4\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/srs-review/schema.js\":\"8002fe7c86e88faa\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/srs-review/useDueCards.js\":\"f7ce43271d786613\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/startup-metrics/index.js\":\"ca9a836eae4b34b3\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/startup-metrics/record.js\":\"fd602910bf2cde7c\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/storage-persistence/index.js\":\"f2ade6c56aa61046\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/storage-persistence/persistenceStatus.js\":\"28915e9e7496f65e\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/storage-persistence/requestAction.js\":\"a69bed934c42e1fc\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/supertags/TypeChipsDecorator.js\":\"562b3d142f4a878e\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/supertags/codeMirrorExtensions.js\":\"e41c5d20c1ad16d9\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/supertags/index.js\":\"701768dd62bf9520\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/supertags/typeAutocomplete.js\":\"6de615fddf5fca8d\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"12bf8be495e4c9d2\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/swipe-quick-actions/actions.js\":\"20de49b5dd642401\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/swipe-quick-actions/anchor.js\":\"a5ea9d18dc090820\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/swipe-quick-actions/events.js\":\"931d53693450091e\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/swipe-quick-actions/gestureActions.js\":\"00b79371a8b0f487\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/swipe-quick-actions/index.js\":\"21866b219f6c8d29\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"077c76575d2fd419\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/sync-metrics/collect.js\":\"94ead69be0696716\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/sync-metrics/index.js\":\"5bb25b0e18d20474\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/sync-metrics/record.js\":\"580b93d15e101911\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/system-status/RejectionDialog.js\":\"73041c49c3129260\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/system-status/SystemStatusHeaderItem.js\":\"430244c56585ddf6\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/system-status/index.js\":\"dcb08061071a3f34\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/system-status/model.js\":\"0147c3eae213383f\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/system-status/queueCounts.js\":\"321568aa1cf9cee3\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/system-status/rejectedHelpers.js\":\"3d3a23203cff5437\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/system-status/rematerializeAction.js\":\"19961ea374e64c2d\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/system-status/useHysteresis.js\":\"fad0a0e9bbc8ab0f\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/tables/ColumnHeaders.js\":\"4c9f437dc202c6e5\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/tables/QueryUi.js\":\"43cba5f1e292915c\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/tables/TableLayout.js\":\"6a940ec6c03ef86a\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/tables/actions.js\":\"1935ec206268c539\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/tables/cellEdits.js\":\"02d78206f5c4f731\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/tables/childrenViews.js\":\"ce1ba0ce2e7afa1f\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/tables/columns.js\":\"e46f7a559f4cfaf9\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/tables/controller.js\":\"77284170c8b85ab4\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/tables/convert.js\":\"e91890e9c5972503\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/tables/dataExtension.js\":\"5050e4c4059121e1\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/tables/index.js\":\"e9c7abf209ffc4a7\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/tables/keys.js\":\"5229bf20fa9f44c0\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/tables/model.js\":\"89395972a6624843\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/tables/query/QueryText.js\":\"c52eceabb8db4355\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/tables/query/backfill.js\":\"58c9a34e418fc951\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/tables/query/completion.js\":\"00ee889fc5aee09d\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/tables/query/format.js\":\"1d0b097ab08e956f\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/tables/query/parse.js\":\"816844b77f68b0e4\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/tables/query/queryValue.js\":\"7a547cdae4ccb3d3\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/tables/query/registrations.js\":\"d4412f2ebfc82582\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/tables/query/source.js\":\"76d9bed290b387d9\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/tables/registry.js\":\"5b8ec966d1526ee1\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/tables/rowGutter.js\":\"43c7edab83a53998\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/tables/rowVerbs.js\":\"44ab1e7fa2f03b44\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/tables/schema.js\":\"24b7da858415be89\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/tables/sort.js\":\"dfa83e97d1a00d5b\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/theme-toggle/effect.js\":\"dc4ae237ef158307\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/theme-toggle/index.js\":\"df1426e780c8094f\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/theme-toggle/theme.js\":\"4a54c85395199935\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/todo/actions.js\":\"bbeb0c4c23c254c4\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/todo/dataExtension.js\":\"3b107c024cc08f6f\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/todo/index.js\":\"019e9a37a40e99b4\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/todo/schema.js\":\"2e6ca5b5675223f1\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/touch-selection/TouchSelectionLayer.js\":\"cbdfa5858c939ab9\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/touch-selection/actions.js\":\"61c6f1d9670dce1f\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/touch-selection/defaultItems.js\":\"53ef09ff50c8d770\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/touch-selection/facet.js\":\"7b9a5e42693697d4\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/touch-selection/holdRecognizer.js\":\"ebad40613d7d7c29\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/touch-selection/index.js\":\"e7e3d667aa0ea92f\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/update-indicator/UpdateIndicator.js\":\"aafa1bcbd05f1263\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/update-indicator/index.js\":\"2c42078ddcbde96b\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/update-indicator/loadTimes.js\":\"4841ab53f922091c\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/video-player/VideoNotesRenderer.js\":\"bc059b03a589e9ab\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/video-player/VideoPlayerRenderer.js\":\"51ca66203d972837\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/video-player/VideoTimeStamp.js\":\"51d826176af6ac7e\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/video-player/actions.js\":\"8686d468fec75c86\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/video-player/index.js\":\"60ca2905e7f226ca\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/video-player/markdown.js\":\"f4bff9d0aa86906b\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/video-player/notes.js\":\"9f93b967d23a8b1c\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/video-player/registry.js\":\"14ea517ec42d4aef\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/video-player/remark-timestamps.js\":\"e9d92efec57d0a11\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/video-player/view.js\":\"ecf28dfc5a18ec3a\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/vim-link-hints/LinkHints.js\":\"69a3a3f103270cd0\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/vim-link-hints/index.js\":\"4d7722a525fba614\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/vim-link-hints/model.js\":\"871ef37d9cf8fb66\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/vim-link-hints/settings.js\":\"a1a4e3053fdf8ae9\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/vim-normal-mode/actions.js\":\"5ad0fb5d45ee3c85\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/vim-normal-mode/index.js\":\"c514e4fcb61f3802\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/vim-normal-mode/interactions.js\":\"fd83d6ebe1ca5bbb\",\"/knowledge-medium/pr-preview/pr-1930/src/plugins/workspace-header/index.js\":\"1042cb123250f718\",\"/knowledge-medium/pr-preview/pr-1930/src/registerServiceWorker.js\":\"59f354c6fd865c50\",\"/knowledge-medium/pr-preview/pr-1930/src/requestPersistentStorage.js\":\"f4d0e7994aa9acc9\",\"/knowledge-medium/pr-preview/pr-1930/src/services/authRequestDeadline.js\":\"76a6d1578ec5fb2a\",\"/knowledge-medium/pr-preview/pr-1930/src/services/authStorage.js\":\"d83e7ef9329a1b1a\",\"/knowledge-medium/pr-preview/pr-1930/src/services/powersync.js\":\"3c372006ba6e6fae\",\"/knowledge-medium/pr-preview/pr-1930/src/services/supabase.js\":\"202244f45a487463\",\"/knowledge-medium/pr-preview/pr-1930/src/services/uploadErrorClassifier.js\":\"a143c742ba599308\",\"/knowledge-medium/pr-preview/pr-1930/src/shortcuts/ActiveContexts.js\":\"c7127544ec01805b\",\"/knowledge-medium/pr-preview/pr-1930/src/shortcuts/HotkeyReconciler.js\":\"3422ceacd5308f68\",\"/knowledge-medium/pr-preview/pr-1930/src/shortcuts/WipeLocalDataDialog.js\":\"c1ed8e2319c30347\",\"/knowledge-medium/pr-preview/pr-1930/src/shortcuts/actionDispatch.js\":\"fb3ed2749973d892\",\"/knowledge-medium/pr-preview/pr-1930/src/shortcuts/actionKeyHints.js\":\"aff740b181182ffc\",\"/knowledge-medium/pr-preview/pr-1930/src/shortcuts/actionRefItems.js\":\"0b7de7b1029c00ad\",\"/knowledge-medium/pr-preview/pr-1930/src/shortcuts/applyKeybindingOverrides.js\":\"32eaaa79607b7af1\",\"/knowledge-medium/pr-preview/pr-1930/src/shortcuts/blockActions.js\":\"656bc030547ca1ba\",\"/knowledge-medium/pr-preview/pr-1930/src/shortcuts/blockMergeGesture.js\":\"776b17a2f4b2fcd5\",\"/knowledge-medium/pr-preview/pr-1930/src/shortcuts/canonicalizeChord.js\":\"6775afd957815c09\",\"/knowledge-medium/pr-preview/pr-1930/src/shortcuts/defaultContexts.js\":\"4ee8ae38488edf2f\",\"/knowledge-medium/pr-preview/pr-1930/src/shortcuts/defaultShortcuts.js\":\"5d6e27fa25aff62e\",\"/knowledge-medium/pr-preview/pr-1930/src/shortcuts/effectiveActions.js\":\"977367c203030c73\",\"/knowledge-medium/pr-preview/pr-1930/src/shortcuts/formatChord.js\":\"4f67f75830fe0680\",\"/knowledge-medium/pr-preview/pr-1930/src/shortcuts/gestureAction.js\":\"97e499b1818078a1\",\"/knowledge-medium/pr-preview/pr-1930/src/shortcuts/gestureBinding.js\":\"603e3e58db036d48\",\"/knowledge-medium/pr-preview/pr-1930/src/shortcuts/holdRegistry.js\":\"7485986ebbdf6fdf\",\"/knowledge-medium/pr-preview/pr-1930/src/shortcuts/keybindingConflicts.js\":\"3e064e3edd211c4d\",\"/knowledge-medium/pr-preview/pr-1930/src/shortcuts/keybindingOverrides.js\":\"5c731609ff42aa74\",\"/knowledge-medium/pr-preview/pr-1930/src/shortcuts/pointerAction.js\":\"0ae8a397ece6fd66\",\"/knowledge-medium/pr-preview/pr-1930/src/shortcuts/resolve.js\":\"2994c1706aa8b45f\",\"/knowledge-medium/pr-preview/pr-1930/src/shortcuts/runAction.js\":\"073b65b3f51f5dc0\",\"/knowledge-medium/pr-preview/pr-1930/src/shortcuts/sequenceMatcher.js\":\"bea1448478eaf949\",\"/knowledge-medium/pr-preview/pr-1930/src/shortcuts/types.js\":\"eb1442bdeb099aed\",\"/knowledge-medium/pr-preview/pr-1930/src/shortcuts/useActionContext.js\":\"f2702a5646ba7a95\",\"/knowledge-medium/pr-preview/pr-1930/src/shortcuts/useActionDiscovery.js\":\"2ab998f164454d69\",\"/knowledge-medium/pr-preview/pr-1930/src/shortcuts/utils.js\":\"155459ac24a72001\",\"/knowledge-medium/pr-preview/pr-1930/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1930/src/sw/bootStore.js\":\"754bf7035762b37c\",\"/knowledge-medium/pr-preview/pr-1930/src/sw/previewDatabases.js\":\"089ae9b62b93181b\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/byteTransform.js\":\"9cb3fe1bf559f67f\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/conversion/attachmentCleaner.js\":\"d42ffbd6d0221634\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/conversion/bundle/attachmentParts.js\":\"a53cf65d8fe4a5e4\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/conversion/bundle/bundleParts.js\":\"be1ceec927eb1bdb\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/conversion/bundle/bundleRecord.js\":\"a00bc3d9d849ccce\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/conversion/bundle/manifest.js\":\"b5d9e82c73205800\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/conversion/bundle/takeBundle.js\":\"408e561330ca921f\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/conversion/bundle/verifyBundle.js\":\"c17bee81954e5900\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/conversion/cleaningStage.js\":\"ded2e60d2af6ee15\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/conversion/conversionKey.js\":\"4f3785d1d770cc85\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/conversion/conversionServer.js\":\"e3d6caeef6106ba6\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/conversion/flip.js\":\"7452c7fc980051b7\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/conversion/flipAttempts.js\":\"5a7d96c726bd857e\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/conversion/pages.js\":\"77dbf0db3151955b\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/conversion/preflight.js\":\"11cf887bd7ee768e\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/conversion/reseal.js\":\"3dcd048cae1a6284\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/conversion/runConversion.js\":\"8d723f8ee67f3950\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/conversion/runLock.js\":\"a17f914f2c51e03d\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/conversion/sealing.js\":\"0bf1e1e059b3c5c8\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/conversion/sealingStage.js\":\"44a8098573ab900b\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/conversion/stage.js\":\"eada8b6c6d5481f7\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/conversion/verifyReseal.js\":\"c3a582976ed2be60\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/crypto/aad.js\":\"95ec0e0abc3d81fc\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/crypto/aead.js\":\"659831e993cf6717\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/crypto/base32.js\":\"86c90e77152b95ca\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/crypto/base64url.js\":\"17570decff1e7e4f\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/crypto/binaryEnvelope.js\":\"f507bf183ab58d70\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/crypto/byteAead.js\":\"99d1303a8e1119c0\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/crypto/canary.js\":\"fca21a60417d01ca\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/crypto/contentHash.js\":\"936acbd56ebb9429\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/crypto/contentKey.js\":\"3f8a6633a63c8a20\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/crypto/derivedIdNamespace.js\":\"0ebe4c11b930dd7e\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/crypto/envelope.js\":\"4608176965427a5d\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/crypto/hex.js\":\"caca049340a701ea\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/crypto/sha256Hex.js\":\"214f860f59dbc126\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/crypto/workspaceKey.js\":\"f2757cacd63be4df\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/keys/conversionState.js\":\"92b6af2ccf05f7a1\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/keys/flows/createEncryptedWorkspace.js\":\"6a0d037229155f50\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/keys/flows/pastedKey.js\":\"04492b84eb15e133\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"68d7d50a00ace72d\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/keys/flows/upgradeWorkspacePin.js\":\"352614676e9219fa\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/keys/keyStore.js\":\"8be4787c41a2caf2\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/keys/mintWorkspaceKey.js\":\"fefc7b0b712f8eee\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/keys/modePin.js\":\"e8abcc3371005eb3\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/keys/openWorkspaceKeys.js\":\"605a54fc281731d1\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/keys/resolveWorkspaceEntry.js\":\"7a5b57d1f46d4683\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/keys/resolver.js\":\"f5cfc8d15e751530\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/keys/workspaceAccess.js\":\"5270e612c8568f50\",\"/knowledge-medium/pr-preview/pr-1930/src/sync/transform.js\":\"e947beb0a5ed268a\",\"/knowledge-medium/pr-preview/pr-1930/src/themeBootDefaults.js\":\"e4148b76705f77f2\",\"/knowledge-medium/pr-preview/pr-1930/src/types.js\":\"b34ea4b2dff2081e\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/ClientLocalSettings.js\":\"103ad651c9a0c5e2\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/abortableSleep.js\":\"4ec12a62ff6642e5\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/array.js\":\"87f6b7e47f9ec6dd\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/backlinkAutocomplete.js\":\"3ed34c6718804cf1\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/blockCrumbs.js\":\"1361ccfb0306518d\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/blockrefAutocomplete.js\":\"53c9f7919e1e2d85\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/cadencedIdleJob.js\":\"7025e967886a82c5\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/callbackSet.js\":\"806bdb7a0fc2c627\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/clientId.js\":\"e66cbd9666d61192\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/codemirror.js\":\"3ff624e6e6e8a554\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/codemirrorCompletion.js\":\"7ef5b5e799207fd8\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/copy.js\":\"210ad72fa46b39a1\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/dailyPage.js\":\"6c44c5a4dd5711ca\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/dbForensics.js\":\"59e0903e0729a021\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/dbForensicsHooks.js\":\"68f7275e2af5eb8a\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/deleteBlockThroughUi.js\":\"fc43214e70794cd0\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/dialogs.js\":\"9b2f6bb9a6220946\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/dom.js\":\"d868b3defcf3e71a\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/downloadBlob.js\":\"070f6637856d38e3\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/drawnWalk.js\":\"01ce98374fd16d24\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/exportSqliteDb.js\":\"050b1fb11849b966\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/fileSystemAccess.js\":\"9d5e1ec5bfff0c8a\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/flipSlide.js\":\"0a3ad9bed9f2ef6a\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/fnv1a.js\":\"a60e4051c316cad9\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/formatBytes.js\":\"a6c9aaf0af93edb2\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/fuzzyRank.js\":\"1074b4e7eba468d0\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/idbKeyedStore.js\":\"7e93e8292930c63a\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/idleCallbackPolyfill.js\":\"3eff2016a387c612\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/keyboardAwareScroll.js\":\"82e745e18c4dbf1f\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/keyboardViewport.js\":\"c7215c9429c1ab79\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/lastWorkspace.js\":\"1cfb8b7870abe24a\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/layoutColumns.js\":\"5d615e8aa405c754\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/layoutSessionDom.js\":\"b0b23c2848eab230\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/layoutSessionId.js\":\"f00ce7aaa5095b8e\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/linkClickGestures.js\":\"0c5bf25e2e0c6153\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/linkTargetAutocomplete.js\":\"aa4b2123b620fd1e\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/localDbCorruption.js\":\"7310184fdebe3a05\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/localDbRecovery.js\":\"dd6266978c688866\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/markdownParser.js\":\"8fc36fe7e987afb9\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/memoize.js\":\"b0cbbfb82be621f6\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/nameFieldCommit.js\":\"1a8d1685e4e91699\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/nameList.js\":\"1f1c33733956bc82\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/navigation.js\":\"73e7eea2b2cc9628\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/omnilinerNamespace.js\":\"7d887e108aab6e94\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/opfsPageScan.js\":\"76f319f268471e24\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/panelClearance.js\":\"4dc7f1de45205258\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/panelHistory.js\":\"2ce910f6d09bf4f8\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/panelLanes.js\":\"8069b25dced9bdbf\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/panelLayoutProjection.js\":\"8b56a2bcf3a186b9\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/panelScrollAnchor.js\":\"7f87cbf7831d58c4\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/panelUrlFlags.js\":\"729f73c1c6e448f6\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/platform.js\":\"ba3460e634f31be6\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/pluralize.js\":\"6af6e8144e677997\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/propertyCreation.js\":\"bb7d5db330a23760\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/propertyNavigation.js\":\"61bc47c74fcb339c\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/propertyValueContext.js\":\"ed05540eabc98edb\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/react.js\":\"e4b5b53172fa48cc\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/relativeDate.js\":\"287b76aa4e0b0da3\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/relativeTime.js\":\"8556d7b313062465\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/renderScope.js\":\"5948b3018c79ae7c\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/resolvedThenable.js\":\"ddb28f94d5330fa1\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/routing.js\":\"f2d2c7314bbd5c3f\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/safeMode.js\":\"f8ceeb9f1012a833\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/scheduleIdle.js\":\"ab26e1a71cb461d7\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/screenWakeLock.js\":\"355bae7cf6fcdfd4\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/selection.js\":\"c55cd90128eaf4e3\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/softKeyboardGrab.js\":\"b672e62dd31ccc7c\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/startupTimeline.js\":\"606d44955cd641d9\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/state.js\":\"8d1e746319feac3a\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/string.js\":\"b06007a63f397ba8\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/surfaceZoom.js\":\"af786e61f0917371\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/time.js\":\"e8716bb9bb75aa79\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/toast.js\":\"54626c90276b1332\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/toggleStore.js\":\"38086bfb6e16b6c9\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/untilStopped.js\":\"b3676f6cf4fa00d0\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/userActivity.js\":\"1f551ca19d66db33\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/viewTransition.js\":\"18688b46450beb16\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/viewport.js\":\"c1c1255d912d020e\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/webLock.js\":\"e89013754eeef768\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/workspaceRecovery.js\":\"bbc40d4ec256b587\",\"/knowledge-medium/pr-preview/pr-1930/src/utils/workspaceSnapshotStore.js\":\"61ec2bc83faf1828\",\"/knowledge-medium/pr-preview/pr-1930/src/vendor/react-compiler-runtime.js\":\"a7ec96c433d4dd96\",\"/knowledge-medium/pr-preview/pr-1930/src/vendor/react-dom-client.js\":\"3494cef93a1564fe\",\"/knowledge-medium/pr-preview/pr-1930/src/vendor/react-dom-server-edge.js\":\"c28b24056a3d83f0\",\"/knowledge-medium/pr-preview/pr-1930/src/vendor/react-dom-server.js\":\"fa79963c92721879\",\"/knowledge-medium/pr-preview/pr-1930/src/vendor/react-dom-static-edge.js\":\"5c26a8e39d0f9a6d\",\"/knowledge-medium/pr-preview/pr-1930/src/vendor/react-dom-static.js\":\"2df0b58f059833e0\",\"/knowledge-medium/pr-preview/pr-1930/src/vendor/react-dom-test-utils.js\":\"e090a36e226e116c\",\"/knowledge-medium/pr-preview/pr-1930/src/vendor/react-dom.js\":\"4d2415d660f759a6\",\"/knowledge-medium/pr-preview/pr-1930/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1930/src/vendor/react-jsx-runtime.js\":\"dba0f217e39cd59e\",\"/knowledge-medium/pr-preview/pr-1930/src/vendor/react.js\":\"9284cbad76a368b3\",\"/knowledge-medium/pr-preview/pr-1930/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1930/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1930/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

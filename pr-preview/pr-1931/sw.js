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
		buildId: "678ce987108c-81236c68",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1931/\":\"2620710f2b3da7cd\",\"/knowledge-medium/pr-preview/pr-1931/index.html\":\"2620710f2b3da7cd\",\"/knowledge-medium/pr-preview/pr-1931/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1931/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1931/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1931/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1931/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1931/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1931/app.css\":\"636abd7c6bcf3d23\",\"/knowledge-medium/pr-preview/pr-1931/assets/FacadeVFS-KeIlof-T.js\":\"45e5beb32eaacbb0\",\"/knowledge-medium/pr-preview/pr-1931/assets/OPFSCoopSyncVFS-CRqLb08F.js\":\"45f779b5b6eec735\",\"/knowledge-medium/pr-preview/pr-1931/assets/OPFSWriteAheadVFS-Cpp9rwB4.js\":\"1a3edc87c2839126\",\"/knowledge-medium/pr-preview/pr-1931/assets/wa-sqlite-CcYgJ7IM.js\":\"eafc77a8d84e4ea5\",\"/knowledge-medium/pr-preview/pr-1931/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1931/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1931/assets/wa-sqlite-async-eGEauLYA.js\":\"b8035b13c0ac3ca3\",\"/knowledge-medium/pr-preview/pr-1931/assets/worker-CliHaDIs.js\":\"d44026b61b43476d\",\"/knowledge-medium/pr-preview/pr-1931/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1931/chunks/app-rl0BzYAC.js\":\"1288677d44d5ccab\",\"/knowledge-medium/pr-preview/pr-1931/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1931/index.js\":\"9b900892082791c0\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1931/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1931/assets/AccessHandlePoolVFS-BiDntfwJ.js\":\"283d9e0528529f97\",\"/knowledge-medium/pr-preview/pr-1931/assets/IDBBatchAtomicVFS-okgBZy5o.js\":\"1600fb5fc95a104f\",\"/knowledge-medium/pr-preview/pr-1931/assets/MemoryVFS-Bdlfhdt1.js\":\"fef90c904bd6bffc\",\"/knowledge-medium/pr-preview/pr-1931/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1931/assets/mc-wa-sqlite-IcsZpDEH.js\":\"c455ee59b976eb95\",\"/knowledge-medium/pr-preview/pr-1931/assets/mc-wa-sqlite-async-CxC68xQ_.js\":\"2ae3725fb9f93908\",\"/knowledge-medium/pr-preview/pr-1931/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1931/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1931/chunks/AccessHandlePoolVFS-DnWNXc8-.js\":\"169ba532aa245c48\",\"/knowledge-medium/pr-preview/pr-1931/chunks/FacadeVFS-CCGvpf4U.js\":\"8766648410154f58\",\"/knowledge-medium/pr-preview/pr-1931/chunks/IDBBatchAtomicVFS-Cn-_S_bH.js\":\"a68cb801d5fdeeb9\",\"/knowledge-medium/pr-preview/pr-1931/chunks/MemoryVFS-CGzTzKG8.js\":\"69b4601fb93891e1\",\"/knowledge-medium/pr-preview/pr-1931/chunks/OPFSCoopSyncVFS-CLTCI5GY.js\":\"05e42e8cfc3c5307\",\"/knowledge-medium/pr-preview/pr-1931/chunks/OPFSWriteAheadVFS-DcOUMWdu.js\":\"1a03c114676cb0d3\",\"/knowledge-medium/pr-preview/pr-1931/chunks/Preview-Bl_RIlD5.js\":\"5a1a2f91c9387352\",\"/knowledge-medium/pr-preview/pr-1931/chunks/babel-BHJmTJNa.js\":\"e63d95d8ac2f299c\",\"/knowledge-medium/pr-preview/pr-1931/chunks/card-Bax8fUO2.js\":\"11556849d8770d22\",\"/knowledge-medium/pr-preview/pr-1931/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1931/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1931/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1931/chunks/dist-DjhlQOxr.js\":\"0a378e10466de0fa\",\"/knowledge-medium/pr-preview/pr-1931/chunks/freezeExtensionImports-BomGV56b.js\":\"319f02db2e442b99\",\"/knowledge-medium/pr-preview/pr-1931/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1931/chunks/lib-sLsWaEIT.js\":\"54ea87940a765649\",\"/knowledge-medium/pr-preview/pr-1931/chunks/mc-wa-sqlite-BPoiHsDk.js\":\"602be4b30a82a281\",\"/knowledge-medium/pr-preview/pr-1931/chunks/mc-wa-sqlite-async-D7MhBkSv.js\":\"c594369f768fcaa9\",\"/knowledge-medium/pr-preview/pr-1931/chunks/react-BXDATIXV.js\":\"421f13582621f9ac\",\"/knowledge-medium/pr-preview/pr-1931/chunks/react-CHTXfn1L.js\":\"52eed0a5635022f7\",\"/knowledge-medium/pr-preview/pr-1931/chunks/react-CLCRwuKk.js\":\"e98930b14c031bde\",\"/knowledge-medium/pr-preview/pr-1931/chunks/react-DULjJaqS.js\":\"65ac515a130e41f8\",\"/knowledge-medium/pr-preview/pr-1931/chunks/react-DebZ3edm.js\":\"d57a39d95f8f1ad6\",\"/knowledge-medium/pr-preview/pr-1931/chunks/react-DkCU6Ngq.js\":\"7cf1c6c5a1cacde3\",\"/knowledge-medium/pr-preview/pr-1931/chunks/react-RKmtz5Dj.js\":\"55944150cdf4149f\",\"/knowledge-medium/pr-preview/pr-1931/chunks/react-dom-server-legacy.browser.production-CQ7MqWxz.js\":\"3de5e51fe791044b\",\"/knowledge-medium/pr-preview/pr-1931/chunks/react-dom-server.browser.production-ycMHmMtE.js\":\"842eb6449f1e58c1\",\"/knowledge-medium/pr-preview/pr-1931/chunks/react-dom-server.edge.production-DGFcEhjX.js\":\"304be70a63910448\",\"/knowledge-medium/pr-preview/pr-1931/chunks/react-mzXgD2A0.js\":\"28178cfd374155db\",\"/knowledge-medium/pr-preview/pr-1931/chunks/server.browser-DtqqUzXZ.js\":\"10a5e6eaf340bec7\",\"/knowledge-medium/pr-preview/pr-1931/chunks/textarea-CBaBW0DU.js\":\"1e35358a9414b038\",\"/knowledge-medium/pr-preview/pr-1931/chunks/ui-CtsWRo-g.js\":\"26498ba8cc333a00\",\"/knowledge-medium/pr-preview/pr-1931/chunks/wa-sqlite-DRe_Xm09.js\":\"e10e1e983f40101a\",\"/knowledge-medium/pr-preview/pr-1931/chunks/wa-sqlite-async-B0ooTFjB.js\":\"a2e1a867ca1776f5\",\"/knowledge-medium/pr-preview/pr-1931/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1931/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1931/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1931/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1931/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1931/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1931/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1931/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1931/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1931/src/App.js\":\"f2842a6eb284930b\",\"/knowledge-medium/pr-preview/pr-1931/src/appUpdate.js\":\"590f5d639b9e9229\",\"/knowledge-medium/pr-preview/pr-1931/src/appVersion.js\":\"4a8cfe39dc50fa66\",\"/knowledge-medium/pr-preview/pr-1931/src/bootstrap/initialLayout.js\":\"7db69a57b7d2a245\",\"/knowledge-medium/pr-preview/pr-1931/src/bootstrap/openWorkspaceData.js\":\"7356d604a6bba639\",\"/knowledge-medium/pr-preview/pr-1931/src/bootstrap/resolveWorkspace.js\":\"20581b3c3269240a\",\"/knowledge-medium/pr-preview/pr-1931/src/bootstrap/workspaceBootstrap.js\":\"c659ebedd218d112\",\"/knowledge-medium/pr-preview/pr-1931/src/components/BlockComponent.js\":\"df1392ed0e4bc221\",\"/knowledge-medium/pr-preview/pr-1931/src/components/BlockCrumbs.js\":\"0a574d669157fc37\",\"/knowledge-medium/pr-preview/pr-1931/src/components/BlockEditor.js\":\"61530234e5d2797b\",\"/knowledge-medium/pr-preview/pr-1931/src/components/BlockLoadingPlaceholder.js\":\"7e7fded068dfc575\",\"/knowledge-medium/pr-preview/pr-1931/src/components/BlockProperties.js\":\"c57bb1319393ed55\",\"/knowledge-medium/pr-preview/pr-1931/src/components/BlockSearchPicker.js\":\"43303320ce01b4dc\",\"/knowledge-medium/pr-preview/pr-1931/src/components/ConfirmBulkDeleteDialog.js\":\"6d2a5119ce969a75\",\"/knowledge-medium/pr-preview/pr-1931/src/components/DividerHandle.js\":\"4e45e3c01973e26a\",\"/knowledge-medium/pr-preview/pr-1931/src/components/DraftEditor.js\":\"bb8097609293da89\",\"/knowledge-medium/pr-preview/pr-1931/src/components/GutterPill.js\":\"575bde6d524c6610\",\"/knowledge-medium/pr-preview/pr-1931/src/components/Header.js\":\"49605dec9ad868df\",\"/knowledge-medium/pr-preview/pr-1931/src/components/LazyBlockComponent.js\":\"bfd6d260ab8a94c1\",\"/knowledge-medium/pr-preview/pr-1931/src/components/Login.js\":\"1f08c26bd336aeec\",\"/knowledge-medium/pr-preview/pr-1931/src/components/ZoomableSurface.js\":\"bc7413f07569c00e\",\"/knowledge-medium/pr-preview/pr-1931/src/components/editModeKeepalive.js\":\"76b78e08717ba205\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyDisplay/PropertyDisplayScope.js\":\"db7f0a0f5c2638d9\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"1054fd338b08f747\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyEditors/RefPropertyEditor.js\":\"cbe58b6a2a2ffd16\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyEditors/RefTargetTypePicker.js\":\"231ed4d58d46aa9e\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyEditors/SelectPropertyEditor.js\":\"39741159e239f4a8\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyEditors/TypesPropertyEditor.js\":\"b0092b496099e158\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyEditors/defaults.js\":\"08ce6cde7198ac8a\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyEditors/kernelValuePresets.js\":\"af55941679f3bf68\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyEditors/selectablePresets.js\":\"adeeb9b1336f3b49\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyEditors/typesPropertyUi.js\":\"84d17d88ef6d3ebc\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyPanel/AddPropertyForm.js\":\"23183391f475823b\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyPanel/PropertyPicker.js\":\"2633037480ce1ca5\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyPanel/PropertyRow.js\":\"a74e3142e8dbce64\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyPanel/Rows.js\":\"bc50115eeaba0503\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyPanel/actions.js\":\"9e2c150e80432765\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyPanel/declarationOnly.js\":\"d3e57064913ac766\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyPanel/layout.js\":\"1de3d463226dd07a\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyPanel/model.js\":\"f52d953c3ef6eba4\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyPanel/shapeUi.js\":\"5ab6abe2bc44c171\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyPanel/shapes.js\":\"60840ef21cb7c3f0\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyPanel/usePropertyEditingActivation.js\":\"628bb9bb7fcf97e2\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyPanel/visibility.js\":\"6d3aa4cf57dc0837\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyPanelSections.js\":\"0366f09cbfb0f39e\",\"/knowledge-medium/pr-preview/pr-1931/src/components/references/BlockEmbed.js\":\"7df7ec1d5f196ac3\",\"/knowledge-medium/pr-preview/pr-1931/src/components/references/BlockLink.js\":\"cce4f79fba790118\",\"/knowledge-medium/pr-preview/pr-1931/src/components/references/BlockRef.js\":\"9a152a61a9e71d3a\",\"/knowledge-medium/pr-preview/pr-1931/src/components/references/CompactReferenceLink.js\":\"f66ef3d1cb4804d2\",\"/knowledge-medium/pr-preview/pr-1931/src/components/references/ReferenceLink.js\":\"4158c68d0debff86\",\"/knowledge-medium/pr-preview/pr-1931/src/components/references/cycleGuard.js\":\"c8411f2cf82c9ca1\",\"/knowledge-medium/pr-preview/pr-1931/src/components/references/cycleGuardContext.js\":\"91f28bf0e7b6014f\",\"/knowledge-medium/pr-preview/pr-1931/src/components/references/linkInteraction.js\":\"c5c443c088970699\",\"/knowledge-medium/pr-preview/pr-1931/src/components/references/referenceLayout.js\":\"6bf2eb90e2b5238b\",\"/knowledge-medium/pr-preview/pr-1931/src/components/references/useBlockRefAncestors.js\":\"d40874e496d8cc69\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/BlockGutter.js\":\"c08f2d87bed48d69\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/BlockInfoDialog.js\":\"ef27bd5e99d59b39\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/BlockReadText.js\":\"c066dd8287ab5503\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/BlockTypeBlockRenderer.js\":\"24059058b26e8963\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/BulletHoverCard.js\":\"4a801a50fcacb33b\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/CodeMirrorContentRenderer.js\":\"5b4e6105e5bd6853\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"e59c3adcbb987896\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/ColumnResizeHandles.js\":\"774bfa7445d4246d\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"7aa8260efa5532af\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/DefaultBlockRenderer.js\":\"93b7c83d60a8f358\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/LayoutRenderer.js\":\"35dbd0206876d3fb\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/MarkdownContentRenderer.js\":\"b1c2679e617b6e97\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/MissingDataRenderer.js\":\"399e10c70f56d352\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/PanelRenderer.js\":\"fcceed5f7adfb0fe\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/PropertySchemaBlockRenderer.js\":\"c70f3b0770fb2507\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/TopLevelRenderer.js\":\"7e1a90b821c301bf\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/blockGutterMode.js\":\"eb7a0acbe6e1463c\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/blockTitleText.js\":\"4b4d9e32396ae518\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/fieldCreationKeydown.js\":\"6b1d5d18ea5807b3\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/layoutRootContext.js\":\"ad7f0c38b6a4c6bf\",\"/knowledge-medium/pr-preview/pr-1931/src/components/typeChip/TypeChip.js\":\"7e6929c1011797b3\",\"/knowledge-medium/pr-preview/pr-1931/src/components/typeChip/chipStyle.js\":\"cd336e13fbbd9eb8\",\"/knowledge-medium/pr-preview/pr-1931/src/components/ui/anchored-floating.js\":\"7501ab7523d39e13\",\"/knowledge-medium/pr-preview/pr-1931/src/components/ui/button.js\":\"aa3924ce338b8747\",\"/knowledge-medium/pr-preview/pr-1931/src/components/ui/card.js\":\"2962d2c533289faa\",\"/knowledge-medium/pr-preview/pr-1931/src/components/ui/checkbox.js\":\"81894eaa5cd207a9\",\"/knowledge-medium/pr-preview/pr-1931/src/components/ui/collapsible.js\":\"bdd02460b0529f46\",\"/knowledge-medium/pr-preview/pr-1931/src/components/ui/command.js\":\"86772ce4d4c1f727\",\"/knowledge-medium/pr-preview/pr-1931/src/components/ui/context-menu.js\":\"69d25aa699512264\",\"/knowledge-medium/pr-preview/pr-1931/src/components/ui/dialog.js\":\"e28a678f1800b463\",\"/knowledge-medium/pr-preview/pr-1931/src/components/ui/dropdown-menu.js\":\"a6b13dea7ae6f570\",\"/knowledge-medium/pr-preview/pr-1931/src/components/ui/floating-listbox.js\":\"90257bd064aa1689\",\"/knowledge-medium/pr-preview/pr-1931/src/components/ui/index.js\":\"d6d1230a5aeafb22\",\"/knowledge-medium/pr-preview/pr-1931/src/components/ui/input.js\":\"155e6beecdd12eaa\",\"/knowledge-medium/pr-preview/pr-1931/src/components/ui/kbd.js\":\"238d89837297866f\",\"/knowledge-medium/pr-preview/pr-1931/src/components/ui/label.js\":\"a1f184b06276e6f8\",\"/knowledge-medium/pr-preview/pr-1931/src/components/ui/textarea.js\":\"ee1da7ae2b5247f8\",\"/knowledge-medium/pr-preview/pr-1931/src/components/useEditModeYieldKeepalive.js\":\"b778e88fc1742c3b\",\"/knowledge-medium/pr-preview/pr-1931/src/components/util/BootFallback.js\":\"aee5a62ac7475ae1\",\"/knowledge-medium/pr-preview/pr-1931/src/components/util/FocusedRowLazyMount.js\":\"c224936fc041d19c\",\"/knowledge-medium/pr-preview/pr-1931/src/components/util/LazyViewportMount.js\":\"864ba52ccf71a2cd\",\"/knowledge-medium/pr-preview/pr-1931/src/components/util/LocalDbCorruptionFallback.js\":\"335c24994eb8133c\",\"/knowledge-medium/pr-preview/pr-1931/src/components/util/error.js\":\"4361cfe4e1845147\",\"/knowledge-medium/pr-preview/pr-1931/src/components/util/lazyMountRegistry.js\":\"7f106dcf387876c4\",\"/knowledge-medium/pr-preview/pr-1931/src/components/util/suspense.js\":\"b4313b4dd7ae4d12\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/CreateWorkspaceDialog.js\":\"308c090834c21e2f\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/PendingInvitations.js\":\"44f5b19a864d99d4\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/SyncProgress.js\":\"7fd52b98d6bf7b36\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/UnlockProgress.js\":\"880e5b348dcb5bd7\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/WorkspaceKeyGate.js\":\"f226b9b1453e3ea5\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/WorkspaceSettingsDialog.js\":\"66740e5ed01ec2fc\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/WorkspaceSwitcher.js\":\"d4283e2b151b4573\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/WorkspaceSyncGate.js\":\"70c4c490cc50e8a7\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/conversion/ConversionFlow.js\":\"6f3918529d93564d\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/conversion/ConversionFlowHost.js\":\"6182cef1e900167d\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/conversion/EncryptionSection.js\":\"012dd8eabae7707b\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/conversion/attachmentPrompts.js\":\"6ab487ea42921111\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/conversion/bundleFolderPrompts.js\":\"fdec16264dcb5daf\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/conversion/conversionFlowDeps.js\":\"3309681d92dbf4ed\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/conversion/conversionFlowStore.js\":\"6099f7acdb48dfc8\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/conversion/flowUi.js\":\"62b2b77d12336e14\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/conversion/useConversionRun.js\":\"6244d4b7fdd32480\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/keyUi.js\":\"ae5197625459648d\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/useCloseOnKeyLoss.js\":\"0c649c25d5942c3b\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/useCloseOnServerE2ee.js\":\"867b323b1a8eae0c\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/workspaceUnlocked.js\":\"1325ecc963dbc00e\",\"/knowledge-medium/pr-preview/pr-1931/src/context/backgroundSubtree.js\":\"b20ab87d3e490acf\",\"/knowledge-medium/pr-preview/pr-1931/src/context/block.js\":\"47102e2280106a49\",\"/knowledge-medium/pr-preview/pr-1931/src/context/layoutWsContext.js\":\"0be1c75a0becbcc5\",\"/knowledge-medium/pr-preview/pr-1931/src/context/propertyDisplay.js\":\"7627f17893ad82eb\",\"/knowledge-medium/pr-preview/pr-1931/src/context/repo.js\":\"9f63ab100d68ade8\",\"/knowledge-medium/pr-preview/pr-1931/src/data/aliasClaim.js\":\"f6e0d771ceea2a70\",\"/knowledge-medium/pr-preview/pr-1931/src/data/aliasSeatNamespace.js\":\"184e210c6d5e5fd1\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/blockData.js\":\"7c49088a8564341b\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/blockType.js\":\"0cf428ab1126cac2\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/changeScope.js\":\"e13a8181f8735810\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/codecs.js\":\"ae1d403f2311ccc2\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/derivedData.js\":\"346b8151aa97307e\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/errors.js\":\"cba8bb9146c2cc7c\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/events.js\":\"49d2ee1fbb5222ff\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/handle.js\":\"20cf9c57cd759004\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/index.js\":\"03f2daa37ce1972f\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/mutator.js\":\"ce9dffc978d829f1\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/processor.js\":\"6413a0dc3dc14cb0\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/propertySchema.js\":\"5b515b19ef09dac0\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/query.js\":\"954bf02158b1f6de\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/sameTxProcessor.js\":\"4f1da858448f5f9e\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/schema.js\":\"20cf9c57cd759004\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/tx.js\":\"20cf9c57cd759004\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/typedBlockQuery.js\":\"5a19fd3029002dc6\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/user.js\":\"10d420d2a65fd72b\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/valuePresetCore.js\":\"d4332cece56825ae\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/valuePresets.js\":\"4c2e7c444e75f276\",\"/knowledge-medium/pr-preview/pr-1931/src/data/attachmentCleanerIOVerb.js\":\"5ed244ae0d9f90bc\",\"/knowledge-medium/pr-preview/pr-1931/src/data/block.js\":\"aacb3d618018b8af\",\"/knowledge-medium/pr-preview/pr-1931/src/data/blockCache.js\":\"51389fcb4de02f45\",\"/knowledge-medium/pr-preview/pr-1931/src/data/blockId.js\":\"66ed9e6cfc5cdc0f\",\"/knowledge-medium/pr-preview/pr-1931/src/data/blockLiveness.js\":\"9bcc52d37c59729c\",\"/knowledge-medium/pr-preview/pr-1931/src/data/blockMerge.js\":\"e207893d10155559\",\"/knowledge-medium/pr-preview/pr-1931/src/data/blockSchema.js\":\"2de5fea7e96cb7f9\",\"/knowledge-medium/pr-preview/pr-1931/src/data/blockTypeLookup.js\":\"c714f0368875c77f\",\"/knowledge-medium/pr-preview/pr-1931/src/data/blockTypes.js\":\"a6949e7c39c007f9\",\"/knowledge-medium/pr-preview/pr-1931/src/data/childrenView.js\":\"f37079dbfd806199\",\"/knowledge-medium/pr-preview/pr-1931/src/data/clientContext.js\":\"6b87980a290869b1\",\"/knowledge-medium/pr-preview/pr-1931/src/data/dbFileSiblings.js\":\"d25c94f6a95615f3\",\"/knowledge-medium/pr-preview/pr-1931/src/data/definitionSeeds.js\":\"3958ed005aa0d5e3\",\"/knowledge-medium/pr-preview/pr-1931/src/data/derivedIds.js\":\"4d3d3771e5afad1f\",\"/knowledge-medium/pr-preview/pr-1931/src/data/drawnSubtree.js\":\"4832970ce4079135\",\"/knowledge-medium/pr-preview/pr-1931/src/data/facetBridge.js\":\"ded1a24940c2b634\",\"/knowledge-medium/pr-preview/pr-1931/src/data/facets.js\":\"34b59f616023704f\",\"/knowledge-medium/pr-preview/pr-1931/src/data/globalState.js\":\"323caeea4fbe791a\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/aliasClaimRederiveProcessor.js\":\"580a30e5790fa866\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/ancestorBatch.js\":\"0b784e2dfdca2f43\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/blockTypeTypeifyProcessor.js\":\"946f0664e6c55343\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/clientSchema.js\":\"ef39389e6fe324c6\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/commitPipeline.js\":\"0f197f5a5479d9fd\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/devAssertions.js\":\"ef771cff98d0d6c1\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/firstSync.js\":\"102af8d9222d95b9\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/freshInitialLoad.js\":\"c0990d823a843050\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/graphBackfillClaim.js\":\"cc580b0003aa38a3\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/handleStore.js\":\"9835fd02968d3d70\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/idleMarkerJobs.js\":\"8ac881986889d2a7\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/initialDownload.js\":\"50d98d3dbd3e88ee\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/initializeClientDatabase.js\":\"ddab7f90853d2bc5\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/jsonCanonical.js\":\"14cbc41f7feda94a\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/kernelInvalidation.js\":\"9a583fbfc01a1620\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/kernelProcessors.js\":\"f87028d051fe304c\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/kernelQueries.js\":\"a9ff28daa504eabd\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/mergeTypeMembershipProcessor.js\":\"fe38b4617b76e477\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/normalizeReferencesProcessor.js\":\"d9a44444cbcfbda6\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/poolInstrumentation.js\":\"ea18bbb60043b2c7\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/processorRunner.js\":\"fe73e39112971a57\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/propertyCellBackfill.js\":\"612834529f456a2c\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/propertyChildMint.js\":\"258be40ade1a6aed\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/propertyChildrenProcessor.js\":\"bded8bf77b2dc230\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/propertyDefinitionChangeProcessor.js\":\"9f69e4beb109f0b3\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/propertyDefinitionSynthesis.js\":\"4d5cb3ad0ee058c4\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/propertyKeyScan.js\":\"dd28e432502b1388\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/propertySchemaResolution.js\":\"adc150e273d9d52b\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/propertyValueEdits.js\":\"437d3ee21d6ef700\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/raiseProtocol.js\":\"1ffa83ac1121667c\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/readBatch.js\":\"f45a63d7ce981702\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/refProjection.js\":\"486ea77f731e2cba\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/referenceTargetLookups.js\":\"95d5b2fd2f658457\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/referenceTargetProcessor.js\":\"027a3f39bc34b2eb\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/replayMerge.js\":\"89e527915b311524\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/sqlBinds.js\":\"f6a8f049f00f8f6b\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"e061ab6784d2d619\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/syncObserver/arrivalProcessors.js\":\"f9433d03edd0578c\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/syncObserver/invalidate.js\":\"75c6265371fb3bd3\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/syncObserver/materialize.js\":\"1ac09841273d84a6\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/syncObserver/observer.js\":\"39e793e4ab8a2547\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/syncObserver/reconcile.js\":\"f8dfc8d2e5de3300\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/timingMetrics.js\":\"3f6aeb4f55e10ef1\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/treeQueries.js\":\"dccfa3c133d02c2f\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/txEngine.js\":\"e47fb3315370efa4\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/txSnapshots.js\":\"763858c6097952dd\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/typedBlockQuery.js\":\"2ec43cb6e93c5840\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/undoManager.js\":\"8bdd01629007951c\",\"/knowledge-medium/pr-preview/pr-1931/src/data/invalidation.js\":\"adf04a32b0e7246c\",\"/knowledge-medium/pr-preview/pr-1931/src/data/kernelDataExtension.js\":\"704d604ed627f970\",\"/knowledge-medium/pr-preview/pr-1931/src/data/kernelPage.js\":\"54f9490855ae3020\",\"/knowledge-medium/pr-preview/pr-1931/src/data/kernelValuePresetCores.js\":\"ad932b27e0cd88ff\",\"/knowledge-medium/pr-preview/pr-1931/src/data/localDbCorruptionSignal.js\":\"38b4f605345802f6\",\"/knowledge-medium/pr-preview/pr-1931/src/data/localDbStorage.js\":\"b779d7a3d2b7b499\",\"/knowledge-medium/pr-preview/pr-1931/src/data/localDbVfs.js\":\"f75e4d6cf04885b7\",\"/knowledge-medium/pr-preview/pr-1931/src/data/localSchema.js\":\"9ee22c7f62e5d4d3\",\"/knowledge-medium/pr-preview/pr-1931/src/data/maintenance.js\":\"955454593d00f524\",\"/knowledge-medium/pr-preview/pr-1931/src/data/mergeProperties.js\":\"8c61b5fda9320969\",\"/knowledge-medium/pr-preview/pr-1931/src/data/metricsConsoleHook.js\":\"5e020a374e99e8b4\",\"/knowledge-medium/pr-preview/pr-1931/src/data/migrationsPage.js\":\"c0bdfbcafdc4036a\",\"/knowledge-medium/pr-preview/pr-1931/src/data/mutators.js\":\"3a96ed93269e19f3\",\"/knowledge-medium/pr-preview/pr-1931/src/data/orderKey.js\":\"a6f4800c6e996418\",\"/knowledge-medium/pr-preview/pr-1931/src/data/orderKeyPlacement.js\":\"13a23e8251258862\",\"/knowledge-medium/pr-preview/pr-1931/src/data/outlineSurface.js\":\"7f18ab0291e5dc26\",\"/knowledge-medium/pr-preview/pr-1931/src/data/pendingEditorContent.js\":\"7eca93c94e61825a\",\"/knowledge-medium/pr-preview/pr-1931/src/data/pendingUploadsSql.js\":\"c6ff4843d389d0a1\",\"/knowledge-medium/pr-preview/pr-1931/src/data/pluginStateExtensions.js\":\"623fedfeb51e0720\",\"/knowledge-medium/pr-preview/pr-1931/src/data/powerSyncLogger.js\":\"d0706282d6b18a2c\",\"/knowledge-medium/pr-preview/pr-1931/src/data/projectorRuntime.js\":\"8dd1c512e8d4a4fd\",\"/knowledge-medium/pr-preview/pr-1931/src/data/properties.js\":\"463565c00448022e\",\"/knowledge-medium/pr-preview/pr-1931/src/data/propertiesPage.js\":\"1f5c6097d95f25bb\",\"/knowledge-medium/pr-preview/pr-1931/src/data/propertyChildren.js\":\"51148a9c5b2e1742\",\"/knowledge-medium/pr-preview/pr-1931/src/data/propertyDefinitionFanout.js\":\"aa1ef2237e7326b7\",\"/knowledge-medium/pr-preview/pr-1931/src/data/propertyDefinitionMetadata.js\":\"a8f9e4044d84f66c\",\"/knowledge-medium/pr-preview/pr-1931/src/data/propertyDefinitionRegistry.js\":\"b7ba934ffecf7e47\",\"/knowledge-medium/pr-preview/pr-1931/src/data/propertyDisplayMode.js\":\"838b23539a1ce6e3\",\"/knowledge-medium/pr-preview/pr-1931/src/data/propertyRowCreation.js\":\"416ee91d96a940ca\",\"/knowledge-medium/pr-preview/pr-1931/src/data/propertySchemaCreation.js\":\"c569311b70335169\",\"/knowledge-medium/pr-preview/pr-1931/src/data/propertySeeds.js\":\"ac8bdd318bda1dcb\",\"/knowledge-medium/pr-preview/pr-1931/src/data/recentsPage.js\":\"20a8ef38166b7ab9\",\"/knowledge-medium/pr-preview/pr-1931/src/data/refTargetComparableProperty.js\":\"9da4a24400d5553c\",\"/knowledge-medium/pr-preview/pr-1931/src/data/referenceBlock.js\":\"6f88459bc3c83d6c\",\"/knowledge-medium/pr-preview/pr-1931/src/data/rejectedUploads.js\":\"105e8174dc9dfc57\",\"/knowledge-medium/pr-preview/pr-1931/src/data/releasePowerSyncConnection.js\":\"1f9ee319e47099ee\",\"/knowledge-medium/pr-preview/pr-1931/src/data/repo.js\":\"f5f9e8f57a1dd7d7\",\"/knowledge-medium/pr-preview/pr-1931/src/data/repoProvider.js\":\"33337cd9c12a1669\",\"/knowledge-medium/pr-preview/pr-1931/src/data/rowProperty.js\":\"29ecb1170947816d\",\"/knowledge-medium/pr-preview/pr-1931/src/data/searchFilter.js\":\"45644a9a59f20c42\",\"/knowledge-medium/pr-preview/pr-1931/src/data/seedIdentityLedger.js\":\"2b61792cd4316b00\",\"/knowledge-medium/pr-preview/pr-1931/src/data/stateBlocks.js\":\"d8acaa515f93c8db\",\"/knowledge-medium/pr-preview/pr-1931/src/data/structuralEditPolicy.js\":\"8a25e78cbcc99433\",\"/knowledge-medium/pr-preview/pr-1931/src/data/structuralInsert.js\":\"116b53761cbbcb8e\",\"/knowledge-medium/pr-preview/pr-1931/src/data/subtreeDelete.js\":\"70f646d17de1e881\",\"/knowledge-medium/pr-preview/pr-1931/src/data/syncStreamLock.js\":\"1735b204c1b093ef\",\"/knowledge-medium/pr-preview/pr-1931/src/data/syncedTableSqlRecognizer.js\":\"dae08e70e4d39bba\",\"/knowledge-medium/pr-preview/pr-1931/src/data/syncedTableWriteGuard.js\":\"0ae5abed945fdaaf\",\"/knowledge-medium/pr-preview/pr-1931/src/data/targets.js\":\"4a2228f08f1a8044\",\"/knowledge-medium/pr-preview/pr-1931/src/data/typeColors.js\":\"1a2db53a62625bbf\",\"/knowledge-medium/pr-preview/pr-1931/src/data/typeDefinitionMetadata.js\":\"22f49ea863d23f28\",\"/knowledge-medium/pr-preview/pr-1931/src/data/typeDefinitionRegistry.js\":\"1cfe5723e633798b\",\"/knowledge-medium/pr-preview/pr-1931/src/data/typeExtraction.js\":\"9edf6e01ff9ba726\",\"/knowledge-medium/pr-preview/pr-1931/src/data/typeInitialValues.js\":\"c04d8863a25da7b2\",\"/knowledge-medium/pr-preview/pr-1931/src/data/typePropertyGroups.js\":\"af8e956d47638e03\",\"/knowledge-medium/pr-preview/pr-1931/src/data/typeSeeds.js\":\"fcbc4dc9fe2acde1\",\"/knowledge-medium/pr-preview/pr-1931/src/data/typeTagger.js\":\"7a52286f94b11092\",\"/knowledge-medium/pr-preview/pr-1931/src/data/typedRecords.js\":\"7ba013989d791607\",\"/knowledge-medium/pr-preview/pr-1931/src/data/typesPage.js\":\"a0ed8a9feac6b677\",\"/knowledge-medium/pr-preview/pr-1931/src/data/userPrefs.js\":\"504e6b16828af865\",\"/knowledge-medium/pr-preview/pr-1931/src/data/userSchemasService.js\":\"6ac83563239aa8b0\",\"/knowledge-medium/pr-preview/pr-1931/src/data/userTypesService.js\":\"226086e1f24ee38e\",\"/knowledge-medium/pr-preview/pr-1931/src/data/valuePresetRegistry.js\":\"b37c63d3e2b6266c\",\"/knowledge-medium/pr-preview/pr-1931/src/data/visibleChildren.js\":\"dedcc8059c70685f\",\"/knowledge-medium/pr-preview/pr-1931/src/data/workspaceConversion.js\":\"31584f533fbd55f4\",\"/knowledge-medium/pr-preview/pr-1931/src/data/workspaceFirstSync.js\":\"ef3fa47be551191d\",\"/knowledge-medium/pr-preview/pr-1931/src/data/workspaceIdNamespace.js\":\"249a855c83aa7627\",\"/knowledge-medium/pr-preview/pr-1931/src/data/workspaceSchema.js\":\"677d4a0b2f83a911\",\"/knowledge-medium/pr-preview/pr-1931/src/data/workspaces.js\":\"f100fafa71a0198a\",\"/knowledge-medium/pr-preview/pr-1931/src/data/writeAheadLog.js\":\"93b4b98d59e02158\",\"/knowledge-medium/pr-preview/pr-1931/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1931/src/editor/BlockPasteShellDecorator.js\":\"59bac353edadeb7e\",\"/knowledge-medium/pr-preview/pr-1931/src/editor/atTrigger.js\":\"2ba64a723e1da337\",\"/knowledge-medium/pr-preview/pr-1931/src/editor/autocomplete.js\":\"efe7ed74f43badf2\",\"/knowledge-medium/pr-preview/pr-1931/src/editor/codeMirrorExtensions.js\":\"6eec30f308b6cc8c\",\"/knowledge-medium/pr-preview/pr-1931/src/editor/contentFlush.js\":\"852b3afac8e32f55\",\"/knowledge-medium/pr-preview/pr-1931/src/editor/defaultInteractions.js\":\"2b851f8e2b1cdcb1\",\"/knowledge-medium/pr-preview/pr-1931/src/editor/editSettleSignal.js\":\"48a305e11c425e3a\",\"/knowledge-medium/pr-preview/pr-1931/src/editor/insertImage.js\":\"94ba2e904bde532c\",\"/knowledge-medium/pr-preview/pr-1931/src/editor/referenceCompletionRange.js\":\"31ed66dbfa3be517\",\"/knowledge-medium/pr-preview/pr-1931/src/editor/referenceTargetTypes.js\":\"d3eb704aa099ded7\",\"/knowledge-medium/pr-preview/pr-1931/src/editor/syntaxContext.js\":\"1a5d322c74fcf132\",\"/knowledge-medium/pr-preview/pr-1931/src/editor/triggerMatch.js\":\"eb7908f6f43bc0ff\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/AppRuntimeProvider.js\":\"59be9c78ddab6331\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/BlockFocusShellDecorator.js\":\"ce06150e53dd09c6\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/ExtensionRenderBoundary.js\":\"9c0552fdb07e2cf0\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/PanelContentRecovery.js\":\"8bdace03d0c1097b\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/apiCatalog.js\":\"a137c0ccb283fb09\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/appRuntimeController.js\":\"02172b1865dfa2e4\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/approveExtensionHere.js\":\"37029be7021165da\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/armedCutAppMount.js\":\"8927fb15218e8ffe\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/batchableKeyedStore.js\":\"e52a51fb6725d9b4\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/blockInteraction.js\":\"572b6a7a3bb8d476\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/blockSelectionAction.js\":\"a0b669365b10536a\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/buildApprovalRecord.js\":\"3295f64d5073519b\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/compileExtensionModule.js\":\"e9e7b923d05a9c36\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/compiledModuleCache.js\":\"7f34635c86afbdb0\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/continuousGestures.js\":\"16ec1d52b169026b\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/core.js\":\"878a8728ac0a1594\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/defaultRenderers.js\":\"57a209a4d4180daf\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/definitionFanoutAppMount.js\":\"994354b2934360d8\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/dialogAppMount.js\":\"edcc70e612a60709\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/dynamicExtensionSeeds.js\":\"1bd3304cc5309228\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/dynamicExtensions.js\":\"4f8982c14621a7a1\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/exampleExtensions.js\":\"49cceabce758528c\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/extensionApprovalStatus.js\":\"b70f4cc20c5795d8\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/extensionImportPolicy.js\":\"4e866e97db23b9a5\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/extensionLoadErrorToast.js\":\"6eba81912a4b7044\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/extensionLoadErrors.js\":\"6340e6d32bfaeddb\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/extensionLookup.js\":\"5f5ff7c9504c6d57\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/extensionToggles.js\":\"2ae8e5d0f401d358\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/extensionUtilitiesCss.js\":\"cbf83818e7bf28ef\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/kernelPageDeletionGuard.js\":\"7312e3b0497a3feb\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/liveRuntime.js\":\"0e2f830505636c61\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/normalizeExtensionSource.js\":\"cf8d4ec15ee1dd74\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/openExtensionsSettings.js\":\"3192a4b050c63215\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/overridesCache.js\":\"172836e79f31769c\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/pluginIds.js\":\"a99ac1d7a5d93c71\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/processorRejectionToast.js\":\"dd10b7aac98e3bdb\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/runtimeActions.js\":\"b0ea71cd368a68c2\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/runtimeContext.js\":\"a9ab8d27f253d0d9\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/staticAppExtensions.js\":\"39644e571b8e4044\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/staticDataExtensions.js\":\"7e2277df1cd1973d\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/toastAppMount.js\":\"a7a7c255bdaef45f\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/transpileExtension.js\":\"04cf0b5fb215c551\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/useOverrides.js\":\"59716089a149b264\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/useShortcutSurfaceActivations.js\":\"4e7b1561318cd177\",\"/knowledge-medium/pr-preview/pr-1931/src/facets/discoverToggleTree.js\":\"4614af4cd31c96de\",\"/knowledge-medium/pr-preview/pr-1931/src/facets/facet.js\":\"5a69443171f0ad37\",\"/knowledge-medium/pr-preview/pr-1931/src/facets/resolveAppRuntime.js\":\"551a9bf96ab66893\",\"/knowledge-medium/pr-preview/pr-1931/src/facets/runtimeEvents.js\":\"eaca46050979471b\",\"/knowledge-medium/pr-preview/pr-1931/src/facets/togglable.js\":\"d3cf28e58471e93f\",\"/knowledge-medium/pr-preview/pr-1931/src/facets/variantFacet.js\":\"f6c93cba770b3ca7\",\"/knowledge-medium/pr-preview/pr-1931/src/facets/verbFacet.js\":\"9d19717e2449a6fa\",\"/knowledge-medium/pr-preview/pr-1931/src/hooks/block.js\":\"07f44a4557af961f\",\"/knowledge-medium/pr-preview/pr-1931/src/hooks/focusedChild.js\":\"6ad91d9b7d744352\",\"/knowledge-medium/pr-preview/pr-1931/src/hooks/propertySchemas.js\":\"3e74928716aea054\",\"/knowledge-medium/pr-preview/pr-1931/src/hooks/typeRegistry.js\":\"df425d478834ec65\",\"/knowledge-medium/pr-preview/pr-1931/src/hooks/useAncestorCrumbs.js\":\"ebe87864b09c11b8\",\"/knowledge-medium/pr-preview/pr-1931/src/hooks/useAutocompleteListbox.js\":\"836cc7505e919ab2\",\"/knowledge-medium/pr-preview/pr-1931/src/hooks/useDebouncedSearch.js\":\"32dd39dfac7b6ae7\",\"/knowledge-medium/pr-preview/pr-1931/src/hooks/useDebouncedValue.js\":\"c9c4da24a02f87fd\",\"/knowledge-medium/pr-preview/pr-1931/src/hooks/useFacetValue.js\":\"85f1f6b9d5c0d271\",\"/knowledge-medium/pr-preview/pr-1931/src/hooks/useIsFocalRender.js\":\"3ba5dd0c7a8ea690\",\"/knowledge-medium/pr-preview/pr-1931/src/hooks/useIsReadOnly.js\":\"09b1057c0c1681c3\",\"/knowledge-medium/pr-preview/pr-1931/src/hooks/useMaterializeBacklog.js\":\"f49e6cdff890085c\",\"/knowledge-medium/pr-preview/pr-1931/src/hooks/useMinuteClock.js\":\"b6aabca7793ed19a\",\"/knowledge-medium/pr-preview/pr-1931/src/hooks/usePanelLayoutProjection.js\":\"3698c5c28abf6657\",\"/knowledge-medium/pr-preview/pr-1931/src/hooks/usePendingInvitations.js\":\"03f83aa8643be47a\",\"/knowledge-medium/pr-preview/pr-1931/src/hooks/useRendererRegistry.js\":\"6b4360b9bf0dc629\",\"/knowledge-medium/pr-preview/pr-1931/src/hooks/useRetainedFieldRows.js\":\"f4f6c866b29d9589\",\"/knowledge-medium/pr-preview/pr-1931/src/hooks/useWorkspaces.js\":\"44e067eb4ff6e832\",\"/knowledge-medium/pr-preview/pr-1931/src/lib/utils.js\":\"3a2b8e8c971d4639\",\"/knowledge-medium/pr-preview/pr-1931/src/main.js\":\"418908f6d8171e8c\",\"/knowledge-medium/pr-preview/pr-1931/src/markdown/MarkdownImage.js\":\"de6efe8163caed12\",\"/knowledge-medium/pr-preview/pr-1931/src/markdown/blockSeparators.js\":\"458784d74f1beb88\",\"/knowledge-medium/pr-preview/pr-1931/src/markdown/context.js\":\"bfe8e3d4a1922c77\",\"/knowledge-medium/pr-preview/pr-1931/src/markdown/defaultMarkdownExtension.js\":\"366d76dcb111c551\",\"/knowledge-medium/pr-preview/pr-1931/src/markdown/extensions.js\":\"7094a279352232e9\",\"/knowledge-medium/pr-preview/pr-1931/src/markdown/renderMarkdownHtml.js\":\"0f7fb7c09dde96e2\",\"/knowledge-medium/pr-preview/pr-1931/src/minimal-editor.js\":\"90704fbf4d170252\",\"/knowledge-medium/pr-preview/pr-1931/src/paste/armedCut.js\":\"2cee6834280f4033\",\"/knowledge-medium/pr-preview/pr-1931/src/paste/captureMediaVerb.js\":\"012128ab03e2e05b\",\"/knowledge-medium/pr-preview/pr-1931/src/paste/clipboard.js\":\"e3edaf1f875fe173\",\"/knowledge-medium/pr-preview/pr-1931/src/paste/decision.js\":\"02c41cd65dadca57\",\"/knowledge-medium/pr-preview/pr-1931/src/paste/operations.js\":\"db88ce6350a12fe6\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/account-header/AccountHeaderItem.js\":\"2dc0c45d0bb2353b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/account-header/index.js\":\"6a4e561c0d6c9e14\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"55f350ea4af096b2\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-dispatch-companion/askAgent.js\":\"c843b13498d4285d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-dispatch-companion/askedStore.js\":\"1d23395678f8a46c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"9955a3fb8a27ea7b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-dispatch-companion/chipState.js\":\"1ba4801130f96897\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-dispatch-companion/dataExtension.js\":\"af819555fcd956f2\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-dispatch-companion/index.js\":\"3bbd2247fafb21d5\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"9b589c1d87be3284\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-dispatch-companion/retryAgent.js\":\"2a683d33fca48424\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-dispatch-companion/schema.js\":\"e4906224c03fc218\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/AgentTokensDialog.js\":\"6745f23468490618\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/BridgePairingDialog.js\":\"144be0ca43256678\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/addMedia.js\":\"4f8039b2999b8d4a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/agentViews/backlinks.js\":\"569241717e5d1e30\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/agentViews/block.js\":\"e788a70efaf3e574\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/agentViews/context.js\":\"3f2af680d9d2b23b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/agentViews/displayIds.js\":\"dbacd697f3db5449\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/agentViews/index.js\":\"67c0cd8a1898c23e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/agentViews/outline.js\":\"f56286a6cd8d1b32\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/agentViews/properties.js\":\"baa21a02c323a746\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/agentViews/refs.js\":\"eb4806ecc19448b7\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"c2e9a870232abc2c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/agentViews/search.js\":\"4392a3be9da25ac7\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/agentViews/shared.js\":\"49f9c3dfa886f26f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"4e5b48f4abbdb868\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/agentViews/text.js\":\"d661dcda2ca61565\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/agentWrites.js\":\"df3ae344b85adc17\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/authoringCatalog.js\":\"99da32d5e8094427\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/blockRefTargets.js\":\"203256d08b7c27d7\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/bridge.js\":\"4697e5a3aefd70bf\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/bridgeLoop.js\":\"ff96055edf8d54e9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/changeHistory.js\":\"e73ce2a1a1a9fd5d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/commands.js\":\"8ebe2bcb3da3ab10\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/commentsCommands.js\":\"84b66ddf9d58ef3f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/dataExtension.js\":\"8fde5dab7601e5c7\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/dataModelGuide.js\":\"79eaa95c8b051c98\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/dayPropertyInputs.js\":\"c2455e0bef449ee8\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/describeRuntime.js\":\"8cfa133a67ff11c9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/extensionLint.js\":\"ae6c1d26868272b0\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/grainAudit.js\":\"ab4804cc110401f9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/healthCommand.js\":\"d46327bae66a20d7\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/index.js\":\"19cd7ad6dee8060f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/presetIdentity.js\":\"713798f06fb565ed\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"003983a122de51b5\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/readMedia.js\":\"9dfbe34f1aba039c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/schema.js\":\"f885c049cf11778a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/serialization.js\":\"76079afe67434992\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/targets.js\":\"a77ccdf26b592064\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/tokens.js\":\"dfa2804d5d8a781e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/watchEvents.js\":\"2e5e8606b948c037\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/workspaceGuard.js\":\"1fd922f972da4cd8\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/writeCommands.js\":\"ca481693411e1749\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/alias/AliasCollisionToast.js\":\"06edb4dca3dc1d6e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/alias/DuplicateNameBanner.js\":\"e41fc7b6be6d8f9c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/alias/collisionMerge.js\":\"22878d75a6a3a394\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/alias/dataExtension.js\":\"8e8b94692f25f66f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/alias/index.js\":\"5d26db3eb47dbb3b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/alias/mergeCollisionAction.js\":\"52a786802cda7244\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/alias/pageStyling.js\":\"e9493450e54affa4\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/alias/rejectionToast.js\":\"d98dffa7b57dc407\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/alias/syncProcessor.js\":\"4013503b02db84c2\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/actions.js\":\"d9154e13500d7fae\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/addComment.js\":\"3483f3f78075e6bd\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/anchor.js\":\"2613aa7dc7381e1b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/anchorState.js\":\"c8a0f63979989efc\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/commentLinks.js\":\"13fab86910d1e7d6\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/confirmThreadDeletion.js\":\"5db37260259db8eb\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/container.js\":\"5718caa57541086f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/dataExtension.js\":\"22a351242b1cd81e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/deleteComment.js\":\"bf3d412c6d88dae2\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/highlights.js\":\"808007a167c5debb\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/index.js\":\"19f90eb5e254a8f6\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/linkedCommentsPill.js\":\"f14e25643d07544b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/margin.js\":\"4ba7ac87cd8140e2\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/marginAnchorLinks.js\":\"3631b361df6a8a16\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/marginSchema.js\":\"6d47ef5158342844\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/newComment.js\":\"8bdd7a1a30de438a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/ownThreadPicker.js\":\"695865173c5faca7\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/placement.js\":\"7baa6fe73ad035fa\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/queries.js\":\"bd406ba7e11f540b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/quotePosition.js\":\"f23b653aeef76c05\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/quotedIn.js\":\"37e0dd6a563e1eae\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/quotedRange.js\":\"18db9b14be9c5e5c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/rangeRefs.js\":\"f49345d5075595d2\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/readHighlights.js\":\"d547b92a9aaf74ec\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/readSelection.js\":\"b598f1aca95120d1\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/readSelectionUi.js\":\"3e63f6ce342f813a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/reanchor.js\":\"c842443cb40c64d2\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/schema.js\":\"ab4be7b6da30bfc6\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/scope.js\":\"d2915349d7264e4c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/scopeThreads.js\":\"eb0a665165280efa\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/splitRetarget.js\":\"9fcf8b0dcf9b10ff\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/suggestionCard.js\":\"b9d9960c729ccb9c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/suggestions.js\":\"1d6f8a6eb7c1ec10\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/summaries.js\":\"6cbc4a51605599b5\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/summaryBatch.js\":\"d923d3451ca0157a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/surface.js\":\"aab4d5e469b256a2\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/threadNavigation.js\":\"d9f1085f9ef53ec5\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/threads.js\":\"cefc88aa70d240e1\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/ui.js\":\"2f4cc8e1ea11777d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/uiStore.js\":\"0bb53622d2272690\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/app-intents/appIntents.js\":\"44a7daa67de9b428\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/app-intents/index.js\":\"2f9c61c9089d1638\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/app-update-prompt/index.js\":\"2b6d4f92cebd3c83\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/app-update-prompt/status.js\":\"e229d88617791a2b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"2271688071a5c93f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/MediaBlockRenderer.js\":\"9601ff7299f62b4b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/MediaDownLaneReplicator.js\":\"d8d487a25b19b217\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/MediaUploadReconciler.js\":\"bee0608f2817645a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/assetDownLane.js\":\"6a8cdc962d4ed79e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/assetResolver.js\":\"47ce6ce5c5eabce5\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/assetUpload.js\":\"74ebd16deea11606\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/attachmentCleanerIO.js\":\"a941b7b5da6ce942\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/audit/supabaseAuditIO.js\":\"8faf236e31d256a0\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/blobStore.js\":\"e066da65a782bf7c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/browserMedia.js\":\"95380d4a15bbdff3\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/byteStore.js\":\"5e2adc894a529d94\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/cleanerIO.js\":\"639226acdb130223\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/cleanupAttachments.js\":\"e76fc6d18a5e35b5\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/dataExtension.js\":\"7053e2ee74374c34\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/downLane.js\":\"13e9408d7cfb48a2\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/index.js\":\"7349818800b15f60\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/insertImageContribution.js\":\"6f0e5101cf8cc89e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/laneArming.js\":\"67a6745a3b69e072\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/laneLock.js\":\"e80dffe437a3c318\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/mediaBlock.js\":\"a3706988df0020b8\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/mediaCapture.js\":\"e0e3e683956f1dcc\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/mediaLanes.js\":\"41c633dfcaa90401\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/mediaViewers.js\":\"f803dff037231ee2\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/mediaViewersFacet.js\":\"64be1c7c1c1aa4fd\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/pasteCapture.js\":\"5e52016e830cf48c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/resolver.js\":\"580611f36ccd9673\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/retryUploadsAction.js\":\"f6b47c8aa4159a09\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/storagePaths.js\":\"c5a8f071d0dcc090\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/uploadDrain.js\":\"edd0937ea9221ac2\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/uploadLaneStatus.js\":\"cbdeb94394bfc71f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/uploadReconcile.js\":\"0ae7768ea2af058e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/uploadRecovery.js\":\"69c6ca787da5c898\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/uploadStore.js\":\"182042800b2f07e8\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/useAssetObjectUrl.js\":\"87c80397dc648916\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"d28882807026097c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks-view/BacklinksViewSection.js\":\"7ad448e908dcdaff\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks-view/facet.js\":\"6be6b54783d572ed\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks-view/index.js\":\"3f03c4713d723a01\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks-view/prop.js\":\"201e03fc1e5ff1f0\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/BacklinkFilters.js\":\"cd8804bd7f7df75d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"91822c547f6f91b2\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/BlockEntry.js\":\"82a6efcbc7e60334\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/LinkedReferences.js\":\"0c6c2452d59eeee1\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"53e27c6e620e92e9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/dailyNoteDefaults.js\":\"c032af1880dad061\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/dataExtension.js\":\"89391af010fc9c72\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/edgeExclusions.js\":\"1a3c2584d000c4f8\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/filterProperty.js\":\"4ac2b7bc6b708cf7\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/index.js\":\"480b8be3adf239df\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"b0f094f72fbc4f89\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/inline-counts/applies.js\":\"b3014a313bf2004e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/inline-counts/countQuery.js\":\"5cd89b13ea9efa1d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/inline-counts/expansionStore.js\":\"c709936d074e53e1\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/inline-counts/index.js\":\"5be1c643df4eafd7\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"aa6a906b9b036c37\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/presentationInvalidation.js\":\"7800fcf18eb7dd33\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/propertyEditorOverride.js\":\"f2991bdce705757b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/propertyFilter.js\":\"77560214c0e1c81c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/query.js\":\"ce160ede72502b11\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/resolveFilter.js\":\"77ba8fa6ccebd956\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/sourceBatch.js\":\"b8541b8e6403cd19\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/sources.js\":\"bc38e9e509cab368\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/useBacklinks.js\":\"52589335e87c5572\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"6da8eb31d6fa1b14\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/birthday/BirthdayCelebration.js\":\"ddd1d7a980537c7b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/birthday/BirthdayOverlay.js\":\"251be71c18b10b08\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/birthday/gate.js\":\"fc93267fab776323\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/birthday/index.js\":\"10f357878a4d793f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/birthday/wolfTheme.js\":\"f9966935cf2dc318\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/block-drag/BlockDragLayer.js\":\"2231dccd211dd4b9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/block-drag/dragController.js\":\"3d930c2ba3453821\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/block-drag/dropTarget.js\":\"263439ece0bf6892\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/block-drag/index.js\":\"d71acc6479c51ea0\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/block-drag/projection.js\":\"284add6defdcc7ae\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/block-info/BlockMetaCard.js\":\"1a7a73dd1bb058ef\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/block-info/index.js\":\"3f56b43985e085b9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/block-tagging/AddTagDialog.js\":\"88ec9b7dc8b96676\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"9ed9daadea9987ef\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/block-tagging/TagNameIssueHint.js\":\"09017266a5bbbd48\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/block-tagging/addTagAction.js\":\"1759bc952a7e0131\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/block-tagging/appendTag.js\":\"427fa545c3f2a070\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/block-tagging/config.js\":\"d5a8a4f04156cb9f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/block-tagging/dataExtension.js\":\"e4a40bb46067acd9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/block-tagging/index.js\":\"8de185e9aac1e061\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/block-tagging/propertyEditorOverride.js\":\"a359609eb248042f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/breadcrumbs/BreadcrumbList.js\":\"aa85d2d2c6b084d9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"c967727f120e532c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/breadcrumbs/Breadcrumbs.js\":\"0dc3d296e086ccb9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"51a227cc38e69f65\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"dd59890a9fd8b5fa\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/breadcrumbs/index.js\":\"d8b69ec3c3431796\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"1eba4b8981674717\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/character-counter/CharacterCountItem.js\":\"56e4b06688729b7f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/character-counter/ProfilePropertyEditor.js\":\"5e7fc188dfec6744\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/character-counter/actions.js\":\"111154c53b120cdc\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/character-counter/blockType.js\":\"32dd303ec08e58d7\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/character-counter/charCount.js\":\"950d29054aa7d3c7\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/character-counter/dataExtension.js\":\"ea8aa5e82e0c58a0\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/character-counter/index.js\":\"7cb1be37091af754\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/character-counter/profiles.js\":\"7c766c200b79af3c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/character-counter/properties.js\":\"10f09cbaae7043a7\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/character-counter/subtree.js\":\"735d7f9c82ac1d9d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/character-counter/textCounts.js\":\"d60beca9fe73c815\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/colemak-keybindings/index.js\":\"2b531c66a68e25fb\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/command-palette/CommandPalette.js\":\"ae49a5559ed7bd36\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/command-palette/HeaderItem.js\":\"26b430e053f8ec20\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/command-palette/context.js\":\"fe0af5b8ec47368a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/command-palette/index.js\":\"9242065cb98fb5fa\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/command-palette/selection.js\":\"d15d7766e4701726\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/command-palette/toggleStore.js\":\"2de1e022f4013311\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/command-palette/useCommandPaletteActions.js\":\"6c0ba32f0c2e90e8\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/contributors/ContributorBadges.js\":\"77adb8d4ab6b6f70\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/contributors/ProfilePicture.js\":\"f5afabf65615b271\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/contributors/author.js\":\"03066f42d4cdf2a6\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/contributors/codeMirrorExtensions.js\":\"8a3128d06ef6a2d1\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/contributors/dataExtension.js\":\"6becead3b1a29547\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/contributors/index.js\":\"6ae82fa75d20f4b8\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/contributors/mentionAutocomplete.js\":\"1b44df51a9934d80\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/contributors/processor.js\":\"7c46dd6c75a0d625\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/contributors/profiles.js\":\"38ee10587b29879e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/contributors/queries.js\":\"8e37a4745bf52f79\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/contributors/schema.js\":\"c6894939985bae93\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/contributors/useCommentAuthor.js\":\"dde3f48f755e67eb\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"38501de5422c3c19\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/cursor-follows-scroll/followOrigin.js\":\"4b49dc6479b7e2be\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/cursor-follows-scroll/index.js\":\"f244ff3aae8ba8d0\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"a0f49a40dd9eb0c6\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"8f825f5d87fc0da6\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/CalendarGrid.js\":\"06a35bb39121ab2c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/DailyNotePicker.js\":\"ff8f2f875569e01f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"091db952b1e532ae\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/DateNavDecorator.js\":\"bf1b64c7e00340e8\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/DateScrubOverlay.js\":\"d4b90f10ceece9de\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/DayPropertyControl.js\":\"2e37f2f5b6b76077\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/DayValueReferenceControl.js\":\"3e950aa4196b8995\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/HeaderItem.js\":\"0d0b73813f014e50\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/ReschedulePicker.js\":\"ae313e08de434289\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/SpreadDatesDialog.js\":\"187fb8a8853ff498\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/actions.js\":\"d0c803a7d1ca6fe6\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/blockDateAdapter.js\":\"35d012f3645c6afe\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/calendar.js\":\"164ea38f50109a6b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/dailyNotes.js\":\"670d6eab06ea235b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/dataExtension.js\":\"8bb3f1a7791d4dc8\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/dateScrubActions.js\":\"fab03e00945db426\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/dateScrubGesture.js\":\"ddf180e3ea33279c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/dateScrubGestureActions.js\":\"29314176dca315ee\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/dateScrubRecognizer.js\":\"555d000a205c9ef6\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/dayProperty.js\":\"abd8bff9318f66bc\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"5023d5b775d64e09\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/deletionGuard.js\":\"4d5a07c22e7306d3\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/dueQuery.js\":\"99a1d63d3eba577f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/index.js\":\"7cc7f96e78dd6f34\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/landing.js\":\"3e238a136bf95b19\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/localSchema.js\":\"c5a5376810343e80\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/referenceDateAdapter.js\":\"ca3627ab9f688986\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/rescheduleAction.js\":\"39d78ff5ed400cf7\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/schema.js\":\"db992ca51d3a07fc\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/spreadBlockDates.js\":\"6220fc1c8f458590\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/spreadDatesAction.js\":\"443f29da78a82d88\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/today.js\":\"072572a8cfb24fcc\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"4b6de4bf36068d92\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"30879b085c02a778\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/data-integrity/audit.js\":\"2301800683301cd0\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/data-integrity/auditAction.js\":\"9903da7f2cf72ed5\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/data-integrity/auditRanges.js\":\"d3988f92c63ddbc9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/data-integrity/diagnosticsSource.js\":\"07215ce5b9d0b75c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/data-integrity/divergenceScan.js\":\"e4a89a6a47cb4343\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/data-integrity/index.js\":\"f2c27c303f609820\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/data-integrity/propertyChildrenChecks.js\":\"4c558182272eef36\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/data-integrity/referencesMirror.js\":\"3eea61753243098c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/data-integrity/rowJson.js\":\"0a1f0708a23ac2ca\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/data-integrity/schedule.js\":\"fa713d9c1a5e920a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/data-integrity/store.js\":\"877800f2880bb8d7\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/db-maintenance/action.js\":\"87ce26cc9ca7da44\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/db-maintenance/index.js\":\"47d74ddef15bac1f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/db-maintenance/plugin.js\":\"9b67b8eeace2fa58\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"9feb0534bf0f0125\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/db-mirror/actions.js\":\"203a5417efa903e1\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/db-mirror/changeMarker.js\":\"83d73eb2bd544bb2\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/db-mirror/diagnostics.js\":\"d842ca331c3875dc\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/db-mirror/fileSystemAccess.js\":\"349b58fe96ea6cb0\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/db-mirror/filenames.js\":\"2e8377f3cf4aef5a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/db-mirror/index.js\":\"2888008ac947ee6a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/db-mirror/mirror.js\":\"e4982c5f6776e7ee\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/db-mirror/runLock.js\":\"d52a83611f322f96\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/db-mirror/runtimeHealth.js\":\"149848655fa51526\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/db-mirror/schedule.js\":\"059f5b42576cec0a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/db-mirror/store.js\":\"8c27baa7aaa323a3\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/default-themes/index.js\":\"9da5e7ec096244d9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/default-themes/themes.js\":\"a7a92efa593015b5\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/diagnostics/facet.js\":\"bab822669793fee4\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/diagnostics/useDiagnostics.js\":\"9577cda3486d60d7\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/extension-prompts/dismissals.js\":\"c8223ef4f7b03f25\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/extension-prompts/index.js\":\"68a3aae74e7b7940\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/extension-prompts/status.js\":\"b4d8c275a2cacfbe\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/extension-prompts/store.js\":\"510192dfa708462b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"537e1cf92b8e45ac\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/extensions-settings/ExtensionsSettings.js\":\"12ad69e055531aa0\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/extensions-settings/actions.js\":\"a7e30ab66923805f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/extensions-settings/config.js\":\"dee6a55cbc9b34a1\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/extensions-settings/dataExtension.js\":\"f7897710a071eb89\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/extensions-settings/effect.js\":\"91ac0d5a978e3668\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/extensions-settings/index.js\":\"f7717acef438de98\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/extensions-settings/propertyEditorOverride.js\":\"8b0ed3b94834fbf5\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/extensions-settings/useToggleTree.js\":\"344eb27121b658ac\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/extract-type/ExtractTypeDialog.js\":\"a55656dd89431d08\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"0c9fef21f33f6b2b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/extract-type/PropertyShapePicker.js\":\"a2eb57152deeea3c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/extract-type/action.js\":\"834580df449cfaa5\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/extract-type/index.js\":\"f23be6c17b96b57a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/find-replace/FindReplaceDialog.js\":\"3e8e6ee405294ad9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/find-replace/HeaderItem.js\":\"a967976f7bd611c3\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/find-replace/dataExtension.js\":\"10bba55631582222\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/find-replace/index.js\":\"bde11300d549bd7e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/find-replace/search.js\":\"3c3531675a4bf98f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/find-replace/toggleStore.js\":\"91f792036b1581ca\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/LocationPropertyEditor.js\":\"eacc2913d5272b6f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/MapView.js\":\"13e9e0756f7af404\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/blockTypes.js\":\"0d2f6c1d157b2116\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/codeMirrorExtensions.js\":\"ebd5a7a4fd6a51fc\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/createOrFindPlace.js\":\"02184f8cdf6aa05e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/currentLocation.js\":\"f3f149b759ab4ecc\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/dataExtension.js\":\"0cee9318a687b1aa\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/geoContentDecorator.js\":\"f4f1eb4ffc1dd15b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/googlePlacesClient.js\":\"0b1ad87973b04da7\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/index.js\":\"4ca6362f15829bee\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/locationsPage.js\":\"ddbd592ce1d407a2\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/mapViewport.js\":\"8ea3a86061125c0e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/pickCurrentLocation.js\":\"9c14f181e489aea2\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/placeAutocomplete.js\":\"d0844855d97ce1c9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/placeNameCollision.js\":\"84425aeced2e6f79\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/properties.js\":\"bf4f415c2ef14c43\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/propertyEditorOverrides.js\":\"42a0ca1795b87c1b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/query.js\":\"71feb86b11bf2be9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/usePlaceSearch.js\":\"3b9c9cfd2cbac7b9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"d54c422097b18048\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"62bd3d11733652c3\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"8f3a88ba7b0eaf07\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/grouped-backlinks/config.js\":\"50bce3e4c3a1a5c3\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/grouped-backlinks/dataExtension.js\":\"b49c9fb794116743\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/grouped-backlinks/facet.js\":\"9c51e2323dc23520\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/grouped-backlinks/grouping.js\":\"163286fb704a0754\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/grouped-backlinks/index.js\":\"191d95e0c52fd700\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"a43d5375f7b6aed9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/grouped-backlinks/query.js\":\"f6591cc687ad6585\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/grouped-backlinks/resolveConfig.js\":\"657a7277649c011d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"1200fb3cf94df133\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"2aaedb8124dae586\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/html-document/HtmlDocumentContent.js\":\"ece89084669166b7\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/html-document/HtmlFrame.js\":\"b2f3503be1a3c62d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/html-document/actions.js\":\"5b4946fa931b1197\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/html-document/blockType.js\":\"94c72ed1846747e2\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/html-document/confirmRunScripts.js\":\"8689fd62279c4b02\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/html-document/dataExtension.js\":\"932e57458b5cb4e5\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/html-document/frameAnnotations.js\":\"643656d66fae83f7\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/html-document/frameDocument.js\":\"4e3bd0a3cc9810e8\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/html-document/frameTheme.js\":\"28dca5a4e7218c4e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/html-document/index.js\":\"fef00d4a596b9381\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/html-document/scriptConsent.js\":\"991fc2a3467f751c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/html-document/sourceMap.js\":\"a6adf6bf7fdeb68d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/html-document/useDocumentScripts.js\":\"719e4e3308b8c13d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/interaction-metrics/index.js\":\"28acb584481daef5\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/interaction-metrics/record.js\":\"e4a5db375975b4a8\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/interaction-metrics/recordStore.js\":\"4a71d9ce21e5a62b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/interaction-metrics/responsiveness.js\":\"d2febab9bce052d1\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/interaction-metrics/schedule.js\":\"04c5bcb70f8b6389\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/interaction-metrics/sessionContext.js\":\"689a7440216a8547\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"16af69969a2240bc\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"5904958c3341af12\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/keybindings-settings/actions.js\":\"6ee603e6551b4e0e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/keybindings-settings/config.js\":\"1acab786d0102ce3\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/keybindings-settings/dataExtension.js\":\"a6d34d14eb0104c9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/keybindings-settings/effect.js\":\"45be6559c951ce87\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/keybindings-settings/index.js\":\"5dcf6ce726fae53b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/keybindings-settings/keyCapture.js\":\"04ea11109361bad9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/keybindings-settings/overrideStore.js\":\"c6bedca4ec9df425\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"0a51a0ba779a4c53\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/left-sidebar/HeaderItem.js\":\"a6a1c5a35086212e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/left-sidebar/LeftSidebar.js\":\"a996ee1c6f0b3524\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/left-sidebar/actions.js\":\"1cd0ff74394b0b75\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/left-sidebar/facet.js\":\"625e1097c6268b39\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/left-sidebar/index.js\":\"5ba31d7af7ad7160\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/left-sidebar/shortcuts.js\":\"060d434584ee81a4\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/left-sidebar/toggleStore.js\":\"f3800624b47c358c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/merge-blocks/MergePicker.js\":\"7940d6c773715331\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/merge-blocks/index.js\":\"8459bb1daea06d84\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/merge-blocks/mergeAction.js\":\"9223dc3e30bb10fc\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/merge-blocks/strategy.js\":\"2a75e4bbf99fb238\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/mobile-bottom-nav/Button.js\":\"6ffa99ec74b4bf0c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"e8ead989210c9fbe\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/mobile-bottom-nav/defaultItems.js\":\"3e6bb8ccfa0436ce\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/mobile-bottom-nav/facet.js\":\"8561ff2d6d4e4e82\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/mobile-bottom-nav/index.js\":\"db31dace804bf33c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"39b0f5bcaef9f50a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/mobile-keyboard-toolbar/actions.js\":\"e6f5a8f3ee2f712a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"0dc3bfc0e08e4b9b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/mobile-keyboard-toolbar/facet.js\":\"2a5550c712c65deb\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/mobile-keyboard-toolbar/index.js\":\"35a205e7e649b956\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/move-blocks/MoveDestinationPicker.js\":\"db0170c589fe426b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/move-blocks/blockSubtreeMembership.js\":\"326fdedb44752eba\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/move-blocks/contextMenuItem.js\":\"63f0259c0d23c1ba\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/move-blocks/index.js\":\"3cef164cbddc3775\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/move-blocks/moveAction.js\":\"a003f256cb976a40\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/move-blocks/moveBlocks.js\":\"f4362ef113cb0376\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/move-blocks/selectionAfterMove.js\":\"201420bb8b9e6c01\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/onboarding/TutorialBanner.js\":\"5d6112c4a3e9fead\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/onboarding/action.js\":\"5db6b93f950543a3\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/onboarding/bannerDismissal.js\":\"173bb1f46cb3d5a3\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/onboarding/documents/cheatSheet.js\":\"266b0b72fde94a7f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/onboarding/index.js\":\"f452edac5ba45bd1\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/onboarding/keys.js\":\"0eee02ea010ccf53\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/onboarding/landing.js\":\"08c3feb447c12c63\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/onboarding/outline.js\":\"7dd9a250827c0460\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/onboarding/seed.js\":\"546af4c53cc9ca1a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/perf-monitor/PerfTrendDialog.js\":\"15bb18dacc57d199\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/perf-monitor/analyze.js\":\"c91a53612bcdaec0\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/perf-monitor/diagnosticsSource.js\":\"a87a5fcb96abae43\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/perf-monitor/index.js\":\"e748ef8eab250953\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/perf-monitor/load.js\":\"a8f0762464a45212\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/perf-monitor/monitorRun.js\":\"36396f5bb014530b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/perf-monitor/schedule.js\":\"4bd429bc92e9f416\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/perf-monitor/series.js\":\"9642841dbd9804db\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/perf-monitor/store.js\":\"a37fba8372e65070\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/perf-monitor/trendAction.js\":\"ce8f4136a0d77ec9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/perf-monitor/verdict.js\":\"061832f04d3cacdd\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/plain-outliner/clickToEditAction.js\":\"e09fd92843362705\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/plain-outliner/index.js\":\"a36c889beda14221\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/plain-outliner/interactions.js\":\"41a45346ff60ed59\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"da5dd5edda4faf8c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/properties-migration/MigrationGate.js\":\"9669b049d60b7671\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/properties-migration/MigrationGateDialog.js\":\"7ebfeb30bf5f28a9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/properties-migration/action.js\":\"2f4a6036b73db5c3\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/properties-migration/index.js\":\"843343f22e816520\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/properties-migration/localRunMessage.js\":\"ed3c40c66748fb6e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/properties-migration/plugin.js\":\"953499cb2b526faf\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/properties-migration/progressReport.js\":\"cd9cf69e1b7da7b2\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/properties-migration/sweepProgress.js\":\"aef797e925eda83d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/property-rows/FieldRowRenderer.js\":\"9ef0c5816a7cfdac\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/property-rows/ValueRowRenderer.js\":\"168383e25ec12abe\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/property-rows/actions.js\":\"1f7cb5acaedbf9fb\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/property-rows/autocomplete.js\":\"2d50f2df9995ce34\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/property-rows/fieldRow.js\":\"bc37463dce4f6dda\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/property-rows/index.js\":\"f630596ab6738013\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/property-rows/referenceWarning.js\":\"868dbd64d4234fe2\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/property-rows/valueAutocomplete.js\":\"01e34886835464c9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/property-rows/valueSchema.js\":\"5cbeead090d71154\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/quick-find/HeaderItem.js\":\"5d215038d691b03c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/quick-find/QuickFind.js\":\"d4a799fcbebc716f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/quick-find/index.js\":\"46c79461ae8f9ca1\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/quick-find/recents.js\":\"ee6126e0428c4154\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/quick-find/resultItems.js\":\"6e3449f3d4f6be76\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/quick-find/selection.js\":\"55ad6d94cfe68fa5\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/quick-find/toggleStore.js\":\"fac32e4236dd7b33\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/recents/HeaderItem.js\":\"91ccc96a3406801f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/recents/RecentsPageBlockRenderer.js\":\"7ef7d6e4f12e80c7\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/recents/grouping.js\":\"3795f56666c451f9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/recents/index.js\":\"0c4ab850e7a11296\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/recents/target.js\":\"cabbe9d361e910bd\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/codeMirrorExtensions.js\":\"89f05cad59a72b1b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/contentPrefill.js\":\"ab11c1fdb30a725f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/dataExtension.js\":\"4fb2c0e5cf6dc3ba\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/index.js\":\"8ffea04819c683c4\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"934db3c2746026af\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/invalidation.js\":\"863056292a8673a6\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/localSchema.js\":\"c03c119bd376f483\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/markdown/blockrefs/index.js\":\"ff892024efdc41d5\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"f4454c5c1dfc23c3\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/markdown/index.js\":\"66ecb87bbe53ea16\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/markdown/referenceNode.js\":\"dd246fd68050b939\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/markdown/remark-reference-occurrences.js\":\"556f4935c9b5870a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"06640136dbbdd1ac\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/markdown/wikilinks/index.js\":\"3a7275776344db99\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"f7666cadd7144e36\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"106f173cd889c88f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/mergeRetargetProcessor.js\":\"4ad0bc032f51b29f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/parseFence.js\":\"f663e2426134de20\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/referenceParser.js\":\"056b25d993a1d147\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/referenceProjection.js\":\"932121960481967b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/referencesProcessor.js\":\"043fb09911b0146b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/renameProcessor.js\":\"7ad340ba69e0b0dc\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/spanReplacement.js\":\"ce48fbcfb47bce9c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/rich-paste/htmlToOutline.js\":\"01935f987371555e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/rich-paste/index.js\":\"d3ff3e6ce78872ca\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/rich-paste/normalizeClipboardDom.js\":\"f08f982db6c81bd7\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/rich-paste/pasteDecision.js\":\"6a3c859275838b64\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/action.js\":\"793663b95ee887fa\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/blockIds.js\":\"5137cf8d1d6f2ecb\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/content.js\":\"472fef8e15c018cd\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/effect.js\":\"9dbf5b1c12eb9002\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/ids.js\":\"8a05138a0fde44e9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/import.js\":\"527d4f45ea93a4d4\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/index.js\":\"c41c1614852eb01e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/plan.js\":\"dbeb2651158f0dc9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/plugin.js\":\"db0dacb848d418ef\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/promotion.js\":\"2573e0aea89de307\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/properties.js\":\"fc402419570a13d3\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/references.js\":\"fc418832017e8641\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/report.js\":\"093505758a17fb06\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/roamMemo.js\":\"12bdea6fd6ce41bc\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/runtime.js\":\"a52761bc5f4413e2\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/schemaReconciliation.js\":\"d4dc1707ef7b9f29\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/srsMarkers.js\":\"db54f6e0c8b2e168\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/todo.js\":\"204d8d8d9f7362fd\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/typeCandidates.js\":\"c7cd2e7b2f95fd94\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/types.js\":\"d1fd1255cca4b286\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/search-health/index.js\":\"866a8272bef244af\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/search-health/store.js\":\"e6fcbeb28f102f7e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/shortcut-help/HeaderItem.js\":\"db7ee4dd7aaa8530\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"7798a48186627123\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/shortcut-help/index.js\":\"54f4d4846fcac508\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/shortcut-help/model.js\":\"ad5c0e3856f5f52e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/shortcut-help/toggleStore.js\":\"8fa0ae9d249d3167\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/shortcut-help/useKeyInspector.js\":\"784f857e851ee604\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"948c3efa460bac16\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/spatial-navigation/ShellDecorator.js\":\"5cc77f39276e915d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/spatial-navigation/actions.js\":\"2e06f715c10cef07\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/spatial-navigation/exclusionsFacet.js\":\"05df7a101c48eb09\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/spatial-navigation/index.js\":\"743883bcdb78c886\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/spatial-navigation/shell.js\":\"577df27c254bb62d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/spatial-navigation/surface.js\":\"fafb274b588eb96f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/spatial-navigation/walker.js\":\"b6c1b4d14776e9a4\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-rescheduling/RescheduleToast.js\":\"fbfab43670828ee1\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-rescheduling/dataExtension.js\":\"6593530398e8729d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-rescheduling/index.js\":\"cec7d0457a05f47b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-rescheduling/indicator.js\":\"43d6dc023a85bea5\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-rescheduling/moveSrsState.js\":\"e6507686ddc1ad83\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"f926515f43860f6a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-rescheduling/scheduler.js\":\"03c4c0b6d18575e2\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-rescheduling/schema.js\":\"5004ac9a81b571db\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"96188628ec382d49\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-rescheduling/srsClipboard.js\":\"00a0916eeb2af4f2\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"a89b2197a98b862c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-review/DailyNoteReviewHint.js\":\"6653d36853b76b50\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-review/DeckPicker.js\":\"df7c1bee418f3a12\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-review/ReviewControls.js\":\"87f5651388abeb47\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-review/ReviewDeckRenderer.js\":\"1061bcf6b346d13a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-review/ReviewSession.js\":\"00499bfae8791468\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-review/actions.js\":\"7b89a5a9e3da1afc\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-review/archive.js\":\"832ab7fc36899572\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-review/dataExtension.js\":\"3f2a47a7a300b3d4\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-review/deck.js\":\"d85317f6a7afb443\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-review/dueQuery.js\":\"185bb1712aa09a97\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-review/gradeDecision.js\":\"875774c90975a0b8\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-review/index.js\":\"90277152ee4b9ff3\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-review/keyHints.js\":\"5fe9f262cbd66ccb\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-review/reviewCardLayout.js\":\"7a91faa09a6b862a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-review/reviewProgress.js\":\"3f804543b5e62888\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-review/schema.js\":\"e18cf3e4cc839fb9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-review/useDueCards.js\":\"c229aae27e3e24b0\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/startup-metrics/index.js\":\"f1c0cab46c815da4\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/startup-metrics/record.js\":\"0438b8b509a75836\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/storage-persistence/index.js\":\"a527c4981607ec31\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/storage-persistence/persistenceStatus.js\":\"09e80fbc23ad9c5d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/storage-persistence/requestAction.js\":\"a2a79e46201d2845\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/supertags/TypeChipsDecorator.js\":\"64e29f2c6ace0a0e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/supertags/codeMirrorExtensions.js\":\"2906cc9704e73416\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/supertags/index.js\":\"1774213d7ff1708a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/supertags/typeAutocomplete.js\":\"fffedde836ef892b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"7415aff023de5063\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/swipe-quick-actions/actions.js\":\"79101e1986771db4\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/swipe-quick-actions/anchor.js\":\"0226efe650cb2878\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/swipe-quick-actions/events.js\":\"bc46ed08c4e94bf9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/swipe-quick-actions/gestureActions.js\":\"80d5785dcfeb5b6e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/swipe-quick-actions/index.js\":\"3d89a6b8f886415f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"81d54f9c03751500\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/sync-metrics/collect.js\":\"de2d7523eb6a1fac\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/sync-metrics/index.js\":\"3e82ddfded80cf06\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/sync-metrics/record.js\":\"82da0d95f109ceb3\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/system-status/RejectionDialog.js\":\"b469cb6d5d3d9d32\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/system-status/SystemStatusHeaderItem.js\":\"d29551c2101d1a6e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/system-status/index.js\":\"81aedda4a2ae09bb\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/system-status/model.js\":\"a15ef1f184d279ef\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/system-status/queueCounts.js\":\"ec3c563d52fa7464\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/system-status/rejectedHelpers.js\":\"673115fe04f1436f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/system-status/rematerializeAction.js\":\"c8b1a7b30b9e9442\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/system-status/useHysteresis.js\":\"add3d82bd656d22b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/ColumnHeaders.js\":\"462adacaddf13069\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/QueryUi.js\":\"7782b5ea2c5522f7\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/TableLayout.js\":\"a4a2c90c33c55db8\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/actions.js\":\"77fb977e7b419fb9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/cellEdits.js\":\"8bd689747b53215e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/childrenViews.js\":\"1c8dfe094589ec4f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/columns.js\":\"b7874937a8088b47\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/controller.js\":\"edbfb766b75baed6\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/convert.js\":\"f72839913a0987ce\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/dataExtension.js\":\"8383e1c363af6cfa\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/index.js\":\"510aa01254f668b2\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/keys.js\":\"d1c2d3f5f2eb843e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/model.js\":\"5741f371a8d2b0ba\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/query/QueryText.js\":\"bee508591f3913cc\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/query/backfill.js\":\"13f41c07081e4443\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/query/completion.js\":\"8207c0bb8b336905\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/query/format.js\":\"e437ccd9f6e09080\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/query/parse.js\":\"9d1b81bbaabe3239\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/query/queryValue.js\":\"c42478f0e8d492c0\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/query/registrations.js\":\"4769af6a288c938d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/query/source.js\":\"4372bc923ad14f48\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/registry.js\":\"526df6eb263eb2a5\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/rowGutter.js\":\"d3372f88fc6f3e00\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/rowVerbs.js\":\"783d9cd87cf5de8c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/schema.js\":\"601126b3ce93b432\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/sort.js\":\"fedffb544d9056a7\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/theme-toggle/effect.js\":\"d15c95b36202b9ef\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/theme-toggle/index.js\":\"f86a176a3a3b8c15\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/theme-toggle/theme.js\":\"ee1a4a4e7324a62f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/todo/actions.js\":\"da3d6cb4ae577aec\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/todo/dataExtension.js\":\"7d1d81d46eb2cef3\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/todo/index.js\":\"32b4d4ad693b03db\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/todo/schema.js\":\"5e010ac72cee18b0\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/touch-selection/TouchSelectionLayer.js\":\"60c2b5ae10b962e8\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/touch-selection/actions.js\":\"24e2639641fff70a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/touch-selection/defaultItems.js\":\"5b3e04853fd052fe\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/touch-selection/facet.js\":\"a0077f345992a5da\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/touch-selection/holdRecognizer.js\":\"9445b37ca9e5f94d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/touch-selection/index.js\":\"315de7cec1b5774e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/update-indicator/UpdateIndicator.js\":\"53434c4b58f5f584\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/update-indicator/index.js\":\"17e2771661df0d91\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/update-indicator/loadTimes.js\":\"e089fbec65f0afcc\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/video-player/VideoNotesRenderer.js\":\"917877f55c8b868a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/video-player/VideoPlayerRenderer.js\":\"51db4881b6aeaae7\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/video-player/VideoTimeStamp.js\":\"63fd049a800331a6\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/video-player/actions.js\":\"a82a767e7aa0cc36\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/video-player/index.js\":\"f9bac439dadf6f3a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/video-player/markdown.js\":\"bb400288872a53ff\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/video-player/notes.js\":\"2cb1b31f35a36912\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/video-player/registry.js\":\"0911839d2ef6de09\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/video-player/remark-timestamps.js\":\"183956d56ee50c34\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/video-player/view.js\":\"3d1de2911dba6826\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/vim-link-hints/LinkHints.js\":\"17efc9896ad8ffc0\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/vim-link-hints/index.js\":\"ad6b527daca7990d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/vim-link-hints/model.js\":\"f76ce0c964f51fe4\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/vim-link-hints/settings.js\":\"dc67d0679c1b60ef\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/vim-normal-mode/actions.js\":\"8712d4b819e64345\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/vim-normal-mode/index.js\":\"28f924d25be8311e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/vim-normal-mode/interactions.js\":\"bbd11f8097ecfc9f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/workspace-header/index.js\":\"08a64f82805f00b4\",\"/knowledge-medium/pr-preview/pr-1931/src/registerServiceWorker.js\":\"97b7742245af5534\",\"/knowledge-medium/pr-preview/pr-1931/src/requestPersistentStorage.js\":\"79ea7c88e150f8d8\",\"/knowledge-medium/pr-preview/pr-1931/src/services/authRequestDeadline.js\":\"05ab6136220e0164\",\"/knowledge-medium/pr-preview/pr-1931/src/services/authStorage.js\":\"61d2a4a28f21ee24\",\"/knowledge-medium/pr-preview/pr-1931/src/services/powersync.js\":\"838ec6422911eaa7\",\"/knowledge-medium/pr-preview/pr-1931/src/services/supabase.js\":\"1b9466f4cb47d000\",\"/knowledge-medium/pr-preview/pr-1931/src/services/uploadErrorClassifier.js\":\"caa072fd2423d52d\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/ActiveContexts.js\":\"71a775250fc67c06\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/HotkeyReconciler.js\":\"2c2cb7f7d40fe876\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/WipeLocalDataDialog.js\":\"1c52c75afb9398fb\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/actionDispatch.js\":\"91c89c9586c0103b\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/actionKeyHints.js\":\"af5a530d3eb5b935\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/actionRefItems.js\":\"e0cf8cf3bb8f8d75\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/applyKeybindingOverrides.js\":\"9d7d5c983e8ec9d2\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/blockActions.js\":\"463d692d591d0388\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/blockMergeGesture.js\":\"8ffdd9e9ebbc4650\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/canonicalizeChord.js\":\"3140c7bd20a4ea5b\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/defaultContexts.js\":\"f7d80c7cf8eedbf6\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/defaultShortcuts.js\":\"39f04857048a4ed7\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/effectiveActions.js\":\"83d6862863f015e9\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/formatChord.js\":\"4650ea98d9cc8809\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/gestureAction.js\":\"24fa57a15ae5f883\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/gestureBinding.js\":\"5a706900895d1d2b\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/holdRegistry.js\":\"fb6b9af1be2a2712\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/keybindingConflicts.js\":\"e835454a6f699aa7\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/keybindingOverrides.js\":\"96267d8ac3e58fd3\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/pointerAction.js\":\"fe275937e8887699\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/resolve.js\":\"aff1d8979ab18d23\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/runAction.js\":\"235148cbc575defd\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/sequenceMatcher.js\":\"0a07434f78132808\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/types.js\":\"4ecd68aaba8ef7f3\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/useActionContext.js\":\"cb986d6968d961a0\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/useActionDiscovery.js\":\"4089fab9ea613aee\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/utils.js\":\"259fae9faafc2905\",\"/knowledge-medium/pr-preview/pr-1931/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1931/src/sw/bootStore.js\":\"7fac60ca4a5d5807\",\"/knowledge-medium/pr-preview/pr-1931/src/sw/previewDatabases.js\":\"eeedfb7819576731\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/byteTransform.js\":\"6d7b5334c6c45ca0\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/attachmentCleaner.js\":\"97bf7c4bd1d704c1\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/bundle/attachmentParts.js\":\"1e3a2c9da66fbaef\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/bundle/bundleParts.js\":\"6d203cb3d8e29a27\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/bundle/bundleRecord.js\":\"5f85a9cc1800bd37\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/bundle/manifest.js\":\"22a38ad9e2c80c69\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/bundle/takeBundle.js\":\"0399ee4dca14fe65\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/bundle/verifyBundle.js\":\"f8882ca6603bfd6d\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/cleaningStage.js\":\"f1753c43f56067f5\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/conversionKey.js\":\"855ed36ddd741a16\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/conversionServer.js\":\"cc689f41a570ff67\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/flip.js\":\"90692d86576d1769\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/flipAttempts.js\":\"9dbed51eda3b2ead\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/pages.js\":\"0e86d47cf26d93e6\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/preflight.js\":\"54232f60ac4f9a18\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/reseal.js\":\"438cc3cff7b50352\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/runConversion.js\":\"c52014ba94280ec6\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/runLock.js\":\"c3c3b6b52244aa73\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/sealing.js\":\"a8c8051c5b01cc11\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/sealingStage.js\":\"4a9586a2fb0c7510\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/stage.js\":\"802f37396d393efb\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/verifyReseal.js\":\"4901a7201ce48bf9\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/crypto/aad.js\":\"6a842303e398fd80\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/crypto/aead.js\":\"8a7c1905cfaceba9\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/crypto/base32.js\":\"b85ef384958c9a61\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/crypto/base64url.js\":\"43f4ed76cc19afa0\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/crypto/binaryEnvelope.js\":\"554def3c65138f4b\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/crypto/byteAead.js\":\"f4838f8117dfc6fc\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/crypto/canary.js\":\"24a02ca2bbb5b687\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/crypto/contentHash.js\":\"d4e67061ee6d1815\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/crypto/contentKey.js\":\"033d01c770865a26\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/crypto/derivedIdNamespace.js\":\"2c7b5e379a231ab0\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/crypto/envelope.js\":\"e1dbabdcf6b17c95\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/crypto/hex.js\":\"d5ee3a9c539e7399\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/crypto/sha256Hex.js\":\"8696bdd1552e68b7\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/crypto/workspaceKey.js\":\"0943838d20250bc7\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/keys/conversionState.js\":\"a72d29926faf3bda\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/keys/flows/createEncryptedWorkspace.js\":\"8923cc229216ffcc\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/keys/flows/pastedKey.js\":\"2799224e71535cd2\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"5e78368bbf7f2af9\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/keys/flows/upgradeWorkspacePin.js\":\"7b010bee4b5e38a7\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/keys/keyStore.js\":\"b8765ad9e218db46\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/keys/mintWorkspaceKey.js\":\"a365e69a660f0829\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/keys/modePin.js\":\"42af686cbe1e5c3e\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/keys/openWorkspaceKeys.js\":\"386390d01156f614\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/keys/resolveWorkspaceEntry.js\":\"8033befca3864010\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/keys/resolver.js\":\"7790b781e0ebab8e\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/keys/workspaceAccess.js\":\"5d238050ec8beb50\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/transform.js\":\"fc8dd98a3b95a402\",\"/knowledge-medium/pr-preview/pr-1931/src/themeBootDefaults.js\":\"3e69c1d1e86887f6\",\"/knowledge-medium/pr-preview/pr-1931/src/types.js\":\"a02e27303ddcca4a\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/ClientLocalSettings.js\":\"2a77a9a751ebf51f\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/abortableSleep.js\":\"afb8d477b2a701f0\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/array.js\":\"a869de646923d482\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/backlinkAutocomplete.js\":\"0fe3f59ef176b63e\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/blockCrumbs.js\":\"26d37cef09d85d3f\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/blockrefAutocomplete.js\":\"ff87a67eef8a055a\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/cadencedIdleJob.js\":\"4bde6339283c674d\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/callbackSet.js\":\"505f581b0383e884\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/clientId.js\":\"cd828c5bae691ff0\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/codemirror.js\":\"7ca882d7312ffc5f\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/codemirrorCompletion.js\":\"ef37f9d0a2d09bf3\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/copy.js\":\"5d52373db2d2e584\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/dailyPage.js\":\"2413d445ee955618\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/dbForensics.js\":\"421b605b579046d9\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/dbForensicsHooks.js\":\"845a36e23af51da7\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/deleteBlockThroughUi.js\":\"dc7c0ff50071d372\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/dialogs.js\":\"edad84d9d921bdb4\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/dom.js\":\"b2b8cb443e446e22\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/downloadBlob.js\":\"b8bdf6dc9a7e76cc\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/drawnWalk.js\":\"028e10ae3a232b51\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/exportSqliteDb.js\":\"a20660195c4d02cc\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/fileSystemAccess.js\":\"220030aa4816434a\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/flipSlide.js\":\"728a60861f1d55a3\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/fnv1a.js\":\"0adda6180b13b254\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/formatBytes.js\":\"231e52e91cc6bda2\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/fuzzyRank.js\":\"eca6ab675b27f130\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/idbKeyedStore.js\":\"4db0d5cea73c5815\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/idleCallbackPolyfill.js\":\"4e8c70c292656528\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/keyboardAwareScroll.js\":\"a7b370b9096d02bf\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/keyboardViewport.js\":\"7bdf410a1ac5c0e4\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/lastWorkspace.js\":\"2978a960956821f5\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/layoutColumns.js\":\"443f55fa282d0829\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/layoutSessionDom.js\":\"5c172042f73c7f36\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/layoutSessionId.js\":\"b00445cf51c3fa02\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/linkClickGestures.js\":\"6ca7f9caabcd7391\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/linkTargetAutocomplete.js\":\"19c28f59bc44cf1c\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/localDbCorruption.js\":\"e9fdb44ca4ef8792\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/localDbRecovery.js\":\"335d1513654bba99\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/markdownParser.js\":\"4c17496e3e2e8534\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/memoize.js\":\"af14a7db122053f3\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/nameFieldCommit.js\":\"62d8e56de01f69fe\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/nameList.js\":\"87f5a03002b593a8\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/navigation.js\":\"ec8b3b91b321b79b\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/omnilinerNamespace.js\":\"d2064e875722f91e\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/opfsPageScan.js\":\"f52acdff95c6f680\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/panelClearance.js\":\"59a9e1ae63347b75\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/panelHistory.js\":\"b0dfed306cde1f1a\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/panelLanes.js\":\"5801b9e57b372dbb\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/panelLayoutProjection.js\":\"bdbbd8ddd2ec0680\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/panelScrollAnchor.js\":\"353a4a68b71bf382\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/panelUrlFlags.js\":\"af6369c1ace5defe\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/platform.js\":\"b749e005585a10c1\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/pluralize.js\":\"bbbb82fac650ddde\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/propertyCreation.js\":\"7f25a67efa2734a5\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/propertyNavigation.js\":\"49e8c60a8d187d99\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/propertyValueContext.js\":\"ef0373487e2b32be\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/react.js\":\"ffa090c8e4cc3228\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/relativeDate.js\":\"f602a69707ce9860\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/relativeTime.js\":\"4d4570cccd139ace\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/renderScope.js\":\"7807495c17b5cc70\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/resolvedThenable.js\":\"0210451c6fa4a6f7\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/routing.js\":\"5ec85a100d99de89\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/safeMode.js\":\"1ab120fc659abb0c\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/scheduleIdle.js\":\"5bf516f957801461\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/screenWakeLock.js\":\"2eb7d8b7d22bb3cd\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/selection.js\":\"4aa3889020ab62f8\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/softKeyboardGrab.js\":\"2b1a22bd4f13068f\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/startupTimeline.js\":\"18acf572c38daa2b\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/state.js\":\"08343bbab774d309\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/string.js\":\"08f77b69ae590900\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/surfaceZoom.js\":\"cda01d9b3beb879c\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/time.js\":\"a66b70b7cf235edd\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/toast.js\":\"b86d59d33ce8f64c\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/toggleStore.js\":\"62c5f9c69d96e3e7\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/untilStopped.js\":\"7b75203488b81e21\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/userActivity.js\":\"666b09418e7cf3b1\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/viewTransition.js\":\"3d8c35b29a43a75c\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/viewport.js\":\"aa8265855590664e\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/webLock.js\":\"0bb469674673c140\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/workspaceRecovery.js\":\"bb8b0ef146c67679\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/workspaceSnapshotStore.js\":\"4cbac65f054366eb\",\"/knowledge-medium/pr-preview/pr-1931/src/vendor/react-compiler-runtime.js\":\"9b71df7ca222f8b4\",\"/knowledge-medium/pr-preview/pr-1931/src/vendor/react-dom-client.js\":\"626f66476b629b99\",\"/knowledge-medium/pr-preview/pr-1931/src/vendor/react-dom-server-edge.js\":\"7a879588ddcd2465\",\"/knowledge-medium/pr-preview/pr-1931/src/vendor/react-dom-server.js\":\"d2c2cada9172359c\",\"/knowledge-medium/pr-preview/pr-1931/src/vendor/react-dom-static-edge.js\":\"3fee48e6b282399a\",\"/knowledge-medium/pr-preview/pr-1931/src/vendor/react-dom-static.js\":\"59f591c9115086e9\",\"/knowledge-medium/pr-preview/pr-1931/src/vendor/react-dom-test-utils.js\":\"b45a1463416439be\",\"/knowledge-medium/pr-preview/pr-1931/src/vendor/react-dom.js\":\"856aed036e4b54ca\",\"/knowledge-medium/pr-preview/pr-1931/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1931/src/vendor/react-jsx-runtime.js\":\"8af3f579b79130c3\",\"/knowledge-medium/pr-preview/pr-1931/src/vendor/react.js\":\"b1dfcf3ccb2a35f9\",\"/knowledge-medium/pr-preview/pr-1931/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1931/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1931/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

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
		buildId: "6208dfcc5146-2828950d",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1931/\":\"8bc21aea040b5be1\",\"/knowledge-medium/pr-preview/pr-1931/index.html\":\"8bc21aea040b5be1\",\"/knowledge-medium/pr-preview/pr-1931/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1931/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1931/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1931/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1931/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1931/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1931/app.css\":\"636abd7c6bcf3d23\",\"/knowledge-medium/pr-preview/pr-1931/assets/FacadeVFS-KeIlof-T.js\":\"45e5beb32eaacbb0\",\"/knowledge-medium/pr-preview/pr-1931/assets/OPFSCoopSyncVFS-CRqLb08F.js\":\"45f779b5b6eec735\",\"/knowledge-medium/pr-preview/pr-1931/assets/OPFSWriteAheadVFS-Cpp9rwB4.js\":\"1a3edc87c2839126\",\"/knowledge-medium/pr-preview/pr-1931/assets/wa-sqlite-CcYgJ7IM.js\":\"eafc77a8d84e4ea5\",\"/knowledge-medium/pr-preview/pr-1931/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1931/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1931/assets/wa-sqlite-async-eGEauLYA.js\":\"b8035b13c0ac3ca3\",\"/knowledge-medium/pr-preview/pr-1931/assets/worker-CliHaDIs.js\":\"d44026b61b43476d\",\"/knowledge-medium/pr-preview/pr-1931/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1931/chunks/app-RdNC3QYY.js\":\"7e305b2776265227\",\"/knowledge-medium/pr-preview/pr-1931/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1931/index.js\":\"541a31befaa587ee\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1931/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1931/assets/AccessHandlePoolVFS-BiDntfwJ.js\":\"283d9e0528529f97\",\"/knowledge-medium/pr-preview/pr-1931/assets/IDBBatchAtomicVFS-okgBZy5o.js\":\"1600fb5fc95a104f\",\"/knowledge-medium/pr-preview/pr-1931/assets/MemoryVFS-Bdlfhdt1.js\":\"fef90c904bd6bffc\",\"/knowledge-medium/pr-preview/pr-1931/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1931/assets/mc-wa-sqlite-IcsZpDEH.js\":\"c455ee59b976eb95\",\"/knowledge-medium/pr-preview/pr-1931/assets/mc-wa-sqlite-async-CxC68xQ_.js\":\"2ae3725fb9f93908\",\"/knowledge-medium/pr-preview/pr-1931/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1931/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1931/chunks/AccessHandlePoolVFS-CJGYglyC.js\":\"566076ac284c6dba\",\"/knowledge-medium/pr-preview/pr-1931/chunks/FacadeVFS-C9e3nIcH.js\":\"7b371eb02fb9bf1d\",\"/knowledge-medium/pr-preview/pr-1931/chunks/IDBBatchAtomicVFS-jgEabafh.js\":\"69d82ac0def66aba\",\"/knowledge-medium/pr-preview/pr-1931/chunks/MemoryVFS-D0Cbfeug.js\":\"ba15c053abf65b29\",\"/knowledge-medium/pr-preview/pr-1931/chunks/OPFSCoopSyncVFS-C2gyNm2y.js\":\"92247837de9052cd\",\"/knowledge-medium/pr-preview/pr-1931/chunks/OPFSWriteAheadVFS-CDQa894h.js\":\"f890db5f9645326d\",\"/knowledge-medium/pr-preview/pr-1931/chunks/Preview-pFeEBi93.js\":\"9e52ba51a75bfc9b\",\"/knowledge-medium/pr-preview/pr-1931/chunks/babel-BHJmTJNa.js\":\"e63d95d8ac2f299c\",\"/knowledge-medium/pr-preview/pr-1931/chunks/card-CXVIh8ju.js\":\"48ef6646932524a0\",\"/knowledge-medium/pr-preview/pr-1931/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1931/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1931/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1931/chunks/dist-CKJOr7yB.js\":\"271c7538026eb987\",\"/knowledge-medium/pr-preview/pr-1931/chunks/freezeExtensionImports-Dhzozdti.js\":\"55917c32631d2281\",\"/knowledge-medium/pr-preview/pr-1931/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1931/chunks/lib-sLsWaEIT.js\":\"54ea87940a765649\",\"/knowledge-medium/pr-preview/pr-1931/chunks/mc-wa-sqlite-BPoiHsDk.js\":\"602be4b30a82a281\",\"/knowledge-medium/pr-preview/pr-1931/chunks/mc-wa-sqlite-async-D7MhBkSv.js\":\"c594369f768fcaa9\",\"/knowledge-medium/pr-preview/pr-1931/chunks/react-87gnA7_h.js\":\"fc3416624b78acf2\",\"/knowledge-medium/pr-preview/pr-1931/chunks/react-BRl_hhYD.js\":\"7c19029e6ed554e2\",\"/knowledge-medium/pr-preview/pr-1931/chunks/react-D0L6Ca0V.js\":\"af1ef5639e9e3f08\",\"/knowledge-medium/pr-preview/pr-1931/chunks/react-DA181lle.js\":\"4ce1d77d4329b98a\",\"/knowledge-medium/pr-preview/pr-1931/chunks/react-DXVFt0OP.js\":\"9b9b2b1ac418839e\",\"/knowledge-medium/pr-preview/pr-1931/chunks/react-DtpEpYi2.js\":\"78c9a7e4f6b10895\",\"/knowledge-medium/pr-preview/pr-1931/chunks/react-UxLCtdnz.js\":\"8e80eb025d81d8ac\",\"/knowledge-medium/pr-preview/pr-1931/chunks/react-dom-server-legacy.browser.production-Ci457UaM.js\":\"91d4587c3ed050c2\",\"/knowledge-medium/pr-preview/pr-1931/chunks/react-dom-server.browser.production-BdnqZLmm.js\":\"4bf08e49dc7a49a4\",\"/knowledge-medium/pr-preview/pr-1931/chunks/react-dom-server.edge.production-7MSAPPnq.js\":\"f1663761ea539d48\",\"/knowledge-medium/pr-preview/pr-1931/chunks/react-pR4LrqN0.js\":\"8b8478f5b86fd57e\",\"/knowledge-medium/pr-preview/pr-1931/chunks/server.browser-C69Qlu8g.js\":\"8d4bfe0d165be751\",\"/knowledge-medium/pr-preview/pr-1931/chunks/textarea-CyPX38yD.js\":\"33451f89d2c98f8a\",\"/knowledge-medium/pr-preview/pr-1931/chunks/ui-Cv1IeIT4.js\":\"8c59354c83eb265d\",\"/knowledge-medium/pr-preview/pr-1931/chunks/wa-sqlite-DRe_Xm09.js\":\"e10e1e983f40101a\",\"/knowledge-medium/pr-preview/pr-1931/chunks/wa-sqlite-async-B0ooTFjB.js\":\"a2e1a867ca1776f5\",\"/knowledge-medium/pr-preview/pr-1931/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1931/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1931/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1931/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1931/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1931/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1931/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1931/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1931/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1931/src/App.js\":\"829f00edc0d92670\",\"/knowledge-medium/pr-preview/pr-1931/src/appUpdate.js\":\"740eadfdfe67c74d\",\"/knowledge-medium/pr-preview/pr-1931/src/appVersion.js\":\"56b0cdeb1306f84d\",\"/knowledge-medium/pr-preview/pr-1931/src/bootstrap/initialLayout.js\":\"8a9c16021d3f074c\",\"/knowledge-medium/pr-preview/pr-1931/src/bootstrap/openWorkspaceData.js\":\"a65e033153a32496\",\"/knowledge-medium/pr-preview/pr-1931/src/bootstrap/resolveWorkspace.js\":\"aa9639a2c4d6b914\",\"/knowledge-medium/pr-preview/pr-1931/src/bootstrap/workspaceBootstrap.js\":\"c10e983a1db76cc9\",\"/knowledge-medium/pr-preview/pr-1931/src/components/BlockComponent.js\":\"5dc9333023544c80\",\"/knowledge-medium/pr-preview/pr-1931/src/components/BlockCrumbs.js\":\"74b2959398b186a1\",\"/knowledge-medium/pr-preview/pr-1931/src/components/BlockEditor.js\":\"201d30000929ef61\",\"/knowledge-medium/pr-preview/pr-1931/src/components/BlockLoadingPlaceholder.js\":\"f9f8e7a793e11326\",\"/knowledge-medium/pr-preview/pr-1931/src/components/BlockProperties.js\":\"c9fe3cfedfdd8c0d\",\"/knowledge-medium/pr-preview/pr-1931/src/components/BlockSearchPicker.js\":\"2366917edd368181\",\"/knowledge-medium/pr-preview/pr-1931/src/components/ConfirmBulkDeleteDialog.js\":\"f56f3fa3ed4f9c93\",\"/knowledge-medium/pr-preview/pr-1931/src/components/DividerHandle.js\":\"4bae8ea14aee3994\",\"/knowledge-medium/pr-preview/pr-1931/src/components/DraftEditor.js\":\"135e423e7c7d511d\",\"/knowledge-medium/pr-preview/pr-1931/src/components/GutterPill.js\":\"6cd536f4042907f8\",\"/knowledge-medium/pr-preview/pr-1931/src/components/Header.js\":\"7fd73462725a0304\",\"/knowledge-medium/pr-preview/pr-1931/src/components/LazyBlockComponent.js\":\"9cf54b356fdc902d\",\"/knowledge-medium/pr-preview/pr-1931/src/components/Login.js\":\"8a7f5c8dd1e33406\",\"/knowledge-medium/pr-preview/pr-1931/src/components/ZoomableSurface.js\":\"6d48587efe0a6c57\",\"/knowledge-medium/pr-preview/pr-1931/src/components/editModeKeepalive.js\":\"03b30e4646ca00ac\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyDisplay/PropertyDisplayScope.js\":\"61e986de6105b821\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"d5b5e3d6327aaac2\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyEditors/RefPropertyEditor.js\":\"3c10a2bdb1fbe58d\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyEditors/RefTargetTypePicker.js\":\"30a8a677a178c505\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyEditors/SelectPropertyEditor.js\":\"49d5c65f74f09b18\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyEditors/TypesPropertyEditor.js\":\"d5f33a4529a098d0\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyEditors/defaults.js\":\"d1b52e4ee842169c\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyEditors/kernelValuePresets.js\":\"5bcdcf30b39b53d0\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyEditors/selectablePresets.js\":\"e85361af2600ee32\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyEditors/typesPropertyUi.js\":\"1cccc02d9ba69e4c\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyPanel/AddPropertyForm.js\":\"fbad5c8361946a7d\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyPanel/PropertyPicker.js\":\"6ec99ea328cf1acf\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyPanel/PropertyRow.js\":\"4500d2f07da4408e\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyPanel/Rows.js\":\"8187227143373f4f\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyPanel/actions.js\":\"5fc1e3c7651c5d79\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyPanel/declarationOnly.js\":\"89370023f1c76c71\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyPanel/layout.js\":\"7ea8e5110f96a044\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyPanel/model.js\":\"bb852bbe97cb722b\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyPanel/shapeUi.js\":\"3517506e4070adda\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyPanel/shapes.js\":\"1e4d0514eec691af\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyPanel/usePropertyEditingActivation.js\":\"625421bc7094b16a\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyPanel/visibility.js\":\"14afc156bcd55d0c\",\"/knowledge-medium/pr-preview/pr-1931/src/components/propertyPanelSections.js\":\"6e5b97478aaade36\",\"/knowledge-medium/pr-preview/pr-1931/src/components/references/BlockEmbed.js\":\"2ab46cadf8502a0f\",\"/knowledge-medium/pr-preview/pr-1931/src/components/references/BlockLink.js\":\"f790aa89ecab589c\",\"/knowledge-medium/pr-preview/pr-1931/src/components/references/BlockRef.js\":\"62546edce3a4d088\",\"/knowledge-medium/pr-preview/pr-1931/src/components/references/CompactReferenceLink.js\":\"37ad7a252844adb8\",\"/knowledge-medium/pr-preview/pr-1931/src/components/references/ReferenceLink.js\":\"44f581b774f4d843\",\"/knowledge-medium/pr-preview/pr-1931/src/components/references/cycleGuard.js\":\"16a107c2b463e1b0\",\"/knowledge-medium/pr-preview/pr-1931/src/components/references/cycleGuardContext.js\":\"d567ffa6b6d33d79\",\"/knowledge-medium/pr-preview/pr-1931/src/components/references/linkInteraction.js\":\"5b1a2bf2aeae8f81\",\"/knowledge-medium/pr-preview/pr-1931/src/components/references/referenceLayout.js\":\"84e54341da834316\",\"/knowledge-medium/pr-preview/pr-1931/src/components/references/useBlockRefAncestors.js\":\"1b11a6a9f8afb1ce\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/BlockGutter.js\":\"9dc7d4ffd97c4dc7\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/BlockInfoDialog.js\":\"e4d1c872c6c0bb87\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/BlockReadText.js\":\"34259b05d9e34482\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/BlockTypeBlockRenderer.js\":\"28c3db7c3d988902\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/BulletHoverCard.js\":\"62f1bfa66b9749bc\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/CodeMirrorContentRenderer.js\":\"4f46c205386ffed3\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"7d0ec0aebce1641c\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/ColumnResizeHandles.js\":\"e1d346a9effc9f9e\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"a8ea82eb06bdca73\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/DefaultBlockRenderer.js\":\"c0ed931f2e138542\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/LayoutRenderer.js\":\"9a7ddd17dd836264\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/MarkdownContentRenderer.js\":\"72a8e147a40030bd\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/MissingDataRenderer.js\":\"e77a08094cbaca7d\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/PanelRenderer.js\":\"587c8c534e4d0863\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/PropertySchemaBlockRenderer.js\":\"d63e8cca67b26e25\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/TopLevelRenderer.js\":\"cb1d9903bdb3a2e5\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/blockGutterMode.js\":\"4843fddc67f42c52\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/blockTitleText.js\":\"1db24fd49c1538fb\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/fieldCreationKeydown.js\":\"f685073182d3fa78\",\"/knowledge-medium/pr-preview/pr-1931/src/components/renderer/layoutRootContext.js\":\"12b257ffdc6ca719\",\"/knowledge-medium/pr-preview/pr-1931/src/components/typeChip/TypeChip.js\":\"67d0ad7575f93208\",\"/knowledge-medium/pr-preview/pr-1931/src/components/typeChip/chipStyle.js\":\"025055083da1210e\",\"/knowledge-medium/pr-preview/pr-1931/src/components/ui/anchored-floating.js\":\"1ae4b6714b177713\",\"/knowledge-medium/pr-preview/pr-1931/src/components/ui/button.js\":\"ec8f44155de5b1de\",\"/knowledge-medium/pr-preview/pr-1931/src/components/ui/card.js\":\"6c6d2d264c6ecbce\",\"/knowledge-medium/pr-preview/pr-1931/src/components/ui/checkbox.js\":\"6e9df2efc34ef1e0\",\"/knowledge-medium/pr-preview/pr-1931/src/components/ui/collapsible.js\":\"9faa2e573c21279d\",\"/knowledge-medium/pr-preview/pr-1931/src/components/ui/command.js\":\"f80a2f1f5e65a683\",\"/knowledge-medium/pr-preview/pr-1931/src/components/ui/context-menu.js\":\"1a52138857a10843\",\"/knowledge-medium/pr-preview/pr-1931/src/components/ui/dialog.js\":\"cadfcae522157843\",\"/knowledge-medium/pr-preview/pr-1931/src/components/ui/dropdown-menu.js\":\"554013677970ad2c\",\"/knowledge-medium/pr-preview/pr-1931/src/components/ui/floating-listbox.js\":\"ce03e685d9650e1f\",\"/knowledge-medium/pr-preview/pr-1931/src/components/ui/index.js\":\"b5107890398fb81b\",\"/knowledge-medium/pr-preview/pr-1931/src/components/ui/input.js\":\"cdae1579d4cf4484\",\"/knowledge-medium/pr-preview/pr-1931/src/components/ui/kbd.js\":\"520a3c68530c7d69\",\"/knowledge-medium/pr-preview/pr-1931/src/components/ui/label.js\":\"fe045e3503f7e992\",\"/knowledge-medium/pr-preview/pr-1931/src/components/ui/textarea.js\":\"53ce2b4f58a96a1b\",\"/knowledge-medium/pr-preview/pr-1931/src/components/useEditModeYieldKeepalive.js\":\"0dc8de04b8c4b3d3\",\"/knowledge-medium/pr-preview/pr-1931/src/components/util/BootFallback.js\":\"5664221f7777facb\",\"/knowledge-medium/pr-preview/pr-1931/src/components/util/FocusedRowLazyMount.js\":\"09b4a7503acf7561\",\"/knowledge-medium/pr-preview/pr-1931/src/components/util/LazyViewportMount.js\":\"349813abf64ba529\",\"/knowledge-medium/pr-preview/pr-1931/src/components/util/LocalDbCorruptionFallback.js\":\"73b6c54abe67a665\",\"/knowledge-medium/pr-preview/pr-1931/src/components/util/error.js\":\"c3d90765963a31ed\",\"/knowledge-medium/pr-preview/pr-1931/src/components/util/lazyMountRegistry.js\":\"380115f8e71fc24e\",\"/knowledge-medium/pr-preview/pr-1931/src/components/util/suspense.js\":\"37dc2f619c5c383a\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/CreateWorkspaceDialog.js\":\"265d337a3ec5293c\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/PendingInvitations.js\":\"3ff485f216782307\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/SyncProgress.js\":\"8cbf9475afc2a4dc\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/UnlockProgress.js\":\"f9fd2cbbea1ada59\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/WorkspaceKeyGate.js\":\"66935f0890193b65\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/WorkspaceSettingsDialog.js\":\"53abf37d395ec7b8\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/WorkspaceSwitcher.js\":\"72bad8dc9a84279c\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/WorkspaceSyncGate.js\":\"def566bb930e9304\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/conversion/ConversionFlow.js\":\"83c8c0a724c67685\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/conversion/ConversionFlowHost.js\":\"b39d0964921c8ec0\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/conversion/EncryptionSection.js\":\"9cece44d36cd567e\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/conversion/attachmentPrompts.js\":\"a86b07a94fd5f201\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/conversion/bundleFolderPrompts.js\":\"be6a360b9168ae3c\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/conversion/conversionFlowDeps.js\":\"28de5e48d0bfc394\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/conversion/conversionFlowStore.js\":\"fc6289cf65348698\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/conversion/flowUi.js\":\"fef6ab93030c8ed9\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/conversion/useConversionRun.js\":\"7d7873696cdb7125\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/keyUi.js\":\"29777f655e249099\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/useCloseOnKeyLoss.js\":\"70816959d20e9283\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/useCloseOnServerE2ee.js\":\"f4a8029dab255357\",\"/knowledge-medium/pr-preview/pr-1931/src/components/workspace/workspaceUnlocked.js\":\"c6cb8212e92d2b20\",\"/knowledge-medium/pr-preview/pr-1931/src/context/backgroundSubtree.js\":\"fc094e5b939d15b2\",\"/knowledge-medium/pr-preview/pr-1931/src/context/block.js\":\"0aaa405ca3d25e8d\",\"/knowledge-medium/pr-preview/pr-1931/src/context/layoutWsContext.js\":\"9f5c8a9b221de8de\",\"/knowledge-medium/pr-preview/pr-1931/src/context/propertyDisplay.js\":\"818891276836d740\",\"/knowledge-medium/pr-preview/pr-1931/src/context/repo.js\":\"b79788d7a8b7d7fc\",\"/knowledge-medium/pr-preview/pr-1931/src/data/aliasClaim.js\":\"febfb486bc275b8a\",\"/knowledge-medium/pr-preview/pr-1931/src/data/aliasSeatNamespace.js\":\"6fdf3612d9e6e0a6\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/blockData.js\":\"ef73018b264326a3\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/blockType.js\":\"c2abd94e086ae17b\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/changeScope.js\":\"cf6580da8b62cad4\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/codecs.js\":\"2df06c15d03f06d2\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/derivedData.js\":\"9c6675880822519f\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/errors.js\":\"899494f2044a3f46\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/events.js\":\"cd34af2b68841b62\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/handle.js\":\"8e3e0181e3503d00\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/index.js\":\"d21c2ecbe36794e3\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/mutator.js\":\"0186238a43d7e282\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/processor.js\":\"04567eee025d96c2\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/propertySchema.js\":\"941b9e3ea43660e5\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/query.js\":\"ac2d83543597e85e\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/sameTxProcessor.js\":\"6a95c417e82437f7\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/schema.js\":\"8e3e0181e3503d00\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/tx.js\":\"8e3e0181e3503d00\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/typedBlockQuery.js\":\"9c6c3f7cd3f3a199\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/user.js\":\"7712f5f07aa38802\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/valuePresetCore.js\":\"33c2496135ce8639\",\"/knowledge-medium/pr-preview/pr-1931/src/data/api/valuePresets.js\":\"029aa93d19859867\",\"/knowledge-medium/pr-preview/pr-1931/src/data/attachmentCleanerIOVerb.js\":\"821777a50ab69f61\",\"/knowledge-medium/pr-preview/pr-1931/src/data/block.js\":\"15074579bec93882\",\"/knowledge-medium/pr-preview/pr-1931/src/data/blockCache.js\":\"e3ca7572dec12d48\",\"/knowledge-medium/pr-preview/pr-1931/src/data/blockId.js\":\"2aaf194eeccbfb3f\",\"/knowledge-medium/pr-preview/pr-1931/src/data/blockLiveness.js\":\"4b6e90e62b735fb2\",\"/knowledge-medium/pr-preview/pr-1931/src/data/blockMerge.js\":\"916a90252b9f981a\",\"/knowledge-medium/pr-preview/pr-1931/src/data/blockSchema.js\":\"54169a9b27db2af6\",\"/knowledge-medium/pr-preview/pr-1931/src/data/blockTypeLookup.js\":\"0c60bb25234d4f00\",\"/knowledge-medium/pr-preview/pr-1931/src/data/blockTypes.js\":\"232abc345025a9e6\",\"/knowledge-medium/pr-preview/pr-1931/src/data/childrenView.js\":\"b96a6e069a1c0ec0\",\"/knowledge-medium/pr-preview/pr-1931/src/data/clientContext.js\":\"3c75ff4499d38fe4\",\"/knowledge-medium/pr-preview/pr-1931/src/data/dbFileSiblings.js\":\"c09452c0b428626f\",\"/knowledge-medium/pr-preview/pr-1931/src/data/definitionSeeds.js\":\"9722b70e75950e28\",\"/knowledge-medium/pr-preview/pr-1931/src/data/derivedIds.js\":\"aadb2889b1216143\",\"/knowledge-medium/pr-preview/pr-1931/src/data/drawnSubtree.js\":\"f7b6391be0f99d8a\",\"/knowledge-medium/pr-preview/pr-1931/src/data/facetBridge.js\":\"6366367a533e2764\",\"/knowledge-medium/pr-preview/pr-1931/src/data/facets.js\":\"49154f326dc973a1\",\"/knowledge-medium/pr-preview/pr-1931/src/data/globalState.js\":\"53367c81602ad184\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/aliasClaimRederiveProcessor.js\":\"501e1ccbd48cbf1b\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/ancestorBatch.js\":\"94a26d27daa8379f\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/blockTypeTypeifyProcessor.js\":\"34559e017a2b7a7c\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/clientSchema.js\":\"99904e3942054cf9\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/commitPipeline.js\":\"93835b85148295d4\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/devAssertions.js\":\"74423c01be33771e\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/firstSync.js\":\"ab06d2404739c83d\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/freshInitialLoad.js\":\"1d8dc65bc116e8b1\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/graphBackfillClaim.js\":\"e857f50e85c154a4\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/handleStore.js\":\"0c20ba8af51b6192\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/idleMarkerJobs.js\":\"0cd76ecb1c3089b6\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/initialDownload.js\":\"d03f94f1343e5dc0\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/initializeClientDatabase.js\":\"e107ec9a7f994a46\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/jsonCanonical.js\":\"cdd006b7303f312c\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/kernelInvalidation.js\":\"f43841651138215e\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/kernelProcessors.js\":\"fee21c4d40a0d203\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/kernelQueries.js\":\"2da70c55cd45a404\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/mergeTypeMembershipProcessor.js\":\"e3579bcdc97b34ac\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/normalizeReferencesProcessor.js\":\"da1496f0116540e4\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/poolInstrumentation.js\":\"bd20b4ad2d149614\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/processorRunner.js\":\"bfc23ff56d2e48d7\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/propertyCellBackfill.js\":\"387ba3c9bb456b79\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/propertyChildMint.js\":\"70749fbf8e7d2a24\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/propertyChildrenProcessor.js\":\"067ed16d56d0c397\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/propertyDefinitionChangeProcessor.js\":\"965d63ebb33a3a55\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/propertyDefinitionSynthesis.js\":\"989b8c97b31aa998\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/propertyKeyScan.js\":\"b06b665b97304bcf\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/propertySchemaResolution.js\":\"99d4b94153550d05\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/propertyValueEdits.js\":\"605a2a711dc792f0\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/raiseProtocol.js\":\"3ff0dafcd22a01ad\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/readBatch.js\":\"0a6c739466894d9b\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/refProjection.js\":\"06ac37e3d024c5e0\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/referenceTargetLookups.js\":\"f3f648d86a417b2c\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/referenceTargetProcessor.js\":\"4ed5512da5b7928a\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/replayMerge.js\":\"f55ec4099ff85b27\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/sqlBinds.js\":\"7074942f7fc9ab0f\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"d10819f77099bfcd\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/syncObserver/arrivalProcessors.js\":\"72fc198d9d985710\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/syncObserver/invalidate.js\":\"40039ade856d31e4\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/syncObserver/materialize.js\":\"55f249c4a60c562f\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/syncObserver/observer.js\":\"8deab8130e586ac2\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/syncObserver/reconcile.js\":\"d0ef536a96ee37c6\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/timingMetrics.js\":\"831a427165790602\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/treeQueries.js\":\"860298e00d1ae3f7\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/txEngine.js\":\"56218d45aef17623\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/txSnapshots.js\":\"66fc2d5b46a5ffe5\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/typedBlockQuery.js\":\"14647af048dee2b5\",\"/knowledge-medium/pr-preview/pr-1931/src/data/internals/undoManager.js\":\"5ee321781785dc52\",\"/knowledge-medium/pr-preview/pr-1931/src/data/invalidation.js\":\"7d5230328befd208\",\"/knowledge-medium/pr-preview/pr-1931/src/data/kernelDataExtension.js\":\"4f8a802be3fa54cf\",\"/knowledge-medium/pr-preview/pr-1931/src/data/kernelPage.js\":\"e28738c927761189\",\"/knowledge-medium/pr-preview/pr-1931/src/data/kernelValuePresetCores.js\":\"1bb33810e7e3fe66\",\"/knowledge-medium/pr-preview/pr-1931/src/data/localDbCorruptionSignal.js\":\"39d11bc44767ccdb\",\"/knowledge-medium/pr-preview/pr-1931/src/data/localDbStorage.js\":\"1dc51004ad51df9d\",\"/knowledge-medium/pr-preview/pr-1931/src/data/localDbVfs.js\":\"587fff587a7c25bf\",\"/knowledge-medium/pr-preview/pr-1931/src/data/localSchema.js\":\"60450a8ee07d5b75\",\"/knowledge-medium/pr-preview/pr-1931/src/data/maintenance.js\":\"1cb49b69841195db\",\"/knowledge-medium/pr-preview/pr-1931/src/data/mergeProperties.js\":\"0ff8be8244b132d6\",\"/knowledge-medium/pr-preview/pr-1931/src/data/metricsConsoleHook.js\":\"8c9a781c15f73cf7\",\"/knowledge-medium/pr-preview/pr-1931/src/data/migrationsPage.js\":\"cdb521979ea290f5\",\"/knowledge-medium/pr-preview/pr-1931/src/data/mutators.js\":\"7b6801c5c0646fcb\",\"/knowledge-medium/pr-preview/pr-1931/src/data/orderKey.js\":\"d899ef91b9361d5c\",\"/knowledge-medium/pr-preview/pr-1931/src/data/orderKeyPlacement.js\":\"0ae48463abfa14cd\",\"/knowledge-medium/pr-preview/pr-1931/src/data/outlineSurface.js\":\"8a4fad34fc4bd222\",\"/knowledge-medium/pr-preview/pr-1931/src/data/pendingEditorContent.js\":\"15daf8bb7a94d4b0\",\"/knowledge-medium/pr-preview/pr-1931/src/data/pendingUploadsSql.js\":\"a6cb5a2dca24d6a1\",\"/knowledge-medium/pr-preview/pr-1931/src/data/pluginStateExtensions.js\":\"4a63a47dec76ea6c\",\"/knowledge-medium/pr-preview/pr-1931/src/data/powerSyncLogger.js\":\"6c958d2d51bec7b8\",\"/knowledge-medium/pr-preview/pr-1931/src/data/projectorRuntime.js\":\"547f2fd57d5f9775\",\"/knowledge-medium/pr-preview/pr-1931/src/data/properties.js\":\"ca5d08d600c6cab0\",\"/knowledge-medium/pr-preview/pr-1931/src/data/propertiesPage.js\":\"197ef320bc6f6cf1\",\"/knowledge-medium/pr-preview/pr-1931/src/data/propertyChildren.js\":\"cc61095a92bb879d\",\"/knowledge-medium/pr-preview/pr-1931/src/data/propertyDefinitionFanout.js\":\"3e43be8ee34b9193\",\"/knowledge-medium/pr-preview/pr-1931/src/data/propertyDefinitionMetadata.js\":\"66e7f6cf8780c519\",\"/knowledge-medium/pr-preview/pr-1931/src/data/propertyDefinitionRegistry.js\":\"668caebd2346b4e9\",\"/knowledge-medium/pr-preview/pr-1931/src/data/propertyDisplayMode.js\":\"03c77794e5da1ae5\",\"/knowledge-medium/pr-preview/pr-1931/src/data/propertyRowCreation.js\":\"773cf2bc7af0fe02\",\"/knowledge-medium/pr-preview/pr-1931/src/data/propertySchemaCreation.js\":\"51308ee50b85b6af\",\"/knowledge-medium/pr-preview/pr-1931/src/data/propertySeeds.js\":\"e12fbe50c8c711d9\",\"/knowledge-medium/pr-preview/pr-1931/src/data/recentsPage.js\":\"8626470d57e388a7\",\"/knowledge-medium/pr-preview/pr-1931/src/data/refTargetComparableProperty.js\":\"f5214bfc9f07223a\",\"/knowledge-medium/pr-preview/pr-1931/src/data/referenceBlock.js\":\"7e8a388d4f68242d\",\"/knowledge-medium/pr-preview/pr-1931/src/data/rejectedUploads.js\":\"abbd4aff239c8930\",\"/knowledge-medium/pr-preview/pr-1931/src/data/releasePowerSyncConnection.js\":\"56d015512785b244\",\"/knowledge-medium/pr-preview/pr-1931/src/data/repo.js\":\"c84bf88b1338fb88\",\"/knowledge-medium/pr-preview/pr-1931/src/data/repoProvider.js\":\"5a416acc822aa445\",\"/knowledge-medium/pr-preview/pr-1931/src/data/rowProperty.js\":\"0864256c27a36749\",\"/knowledge-medium/pr-preview/pr-1931/src/data/searchFilter.js\":\"7b4d41f80f51d697\",\"/knowledge-medium/pr-preview/pr-1931/src/data/seedIdentityLedger.js\":\"12a5520f638d039e\",\"/knowledge-medium/pr-preview/pr-1931/src/data/stateBlocks.js\":\"ab8ed5b74b4e6ac8\",\"/knowledge-medium/pr-preview/pr-1931/src/data/structuralEditPolicy.js\":\"c49df34b000f2a78\",\"/knowledge-medium/pr-preview/pr-1931/src/data/structuralInsert.js\":\"f387721dd36ca0ee\",\"/knowledge-medium/pr-preview/pr-1931/src/data/subtreeDelete.js\":\"cb12f84c44cecff4\",\"/knowledge-medium/pr-preview/pr-1931/src/data/syncStreamLock.js\":\"6596a24d9ac321b4\",\"/knowledge-medium/pr-preview/pr-1931/src/data/syncedTableSqlRecognizer.js\":\"123ce2d4ea5f5de8\",\"/knowledge-medium/pr-preview/pr-1931/src/data/syncedTableWriteGuard.js\":\"5d0a6c840f9a3933\",\"/knowledge-medium/pr-preview/pr-1931/src/data/targets.js\":\"be8e036c250220fb\",\"/knowledge-medium/pr-preview/pr-1931/src/data/typeColors.js\":\"0515a69c7892a695\",\"/knowledge-medium/pr-preview/pr-1931/src/data/typeDefinitionMetadata.js\":\"75cb0e5d486a78cb\",\"/knowledge-medium/pr-preview/pr-1931/src/data/typeDefinitionRegistry.js\":\"401571abf7f512b5\",\"/knowledge-medium/pr-preview/pr-1931/src/data/typeExtraction.js\":\"bcd742d1bf40f603\",\"/knowledge-medium/pr-preview/pr-1931/src/data/typeInitialValues.js\":\"a5f6f20ccebbb700\",\"/knowledge-medium/pr-preview/pr-1931/src/data/typePropertyGroups.js\":\"2683177db11a5148\",\"/knowledge-medium/pr-preview/pr-1931/src/data/typeSeeds.js\":\"af288416dc5e5701\",\"/knowledge-medium/pr-preview/pr-1931/src/data/typeTagger.js\":\"1fa762bf46bb79f4\",\"/knowledge-medium/pr-preview/pr-1931/src/data/typedRecords.js\":\"607d955230d76b7c\",\"/knowledge-medium/pr-preview/pr-1931/src/data/typesPage.js\":\"7a1102078fc52f36\",\"/knowledge-medium/pr-preview/pr-1931/src/data/userPrefs.js\":\"f3d1ccc56830d750\",\"/knowledge-medium/pr-preview/pr-1931/src/data/userSchemasService.js\":\"0e19c83a9fa1c9ce\",\"/knowledge-medium/pr-preview/pr-1931/src/data/userTypesService.js\":\"048504a20580de9c\",\"/knowledge-medium/pr-preview/pr-1931/src/data/valuePresetRegistry.js\":\"2a4b96df665990af\",\"/knowledge-medium/pr-preview/pr-1931/src/data/visibleChildren.js\":\"7571720abefeba5d\",\"/knowledge-medium/pr-preview/pr-1931/src/data/workspaceConversion.js\":\"ea615c0d70614d5b\",\"/knowledge-medium/pr-preview/pr-1931/src/data/workspaceFirstSync.js\":\"fee5b113c6b45c3e\",\"/knowledge-medium/pr-preview/pr-1931/src/data/workspaceIdNamespace.js\":\"d7ac1ea6caf29e5f\",\"/knowledge-medium/pr-preview/pr-1931/src/data/workspaceSchema.js\":\"de46b46302b4ab1a\",\"/knowledge-medium/pr-preview/pr-1931/src/data/workspaces.js\":\"e7b29531e7a7f35d\",\"/knowledge-medium/pr-preview/pr-1931/src/data/writeAheadLog.js\":\"85d4b200f89648c9\",\"/knowledge-medium/pr-preview/pr-1931/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1931/src/editor/BlockPasteShellDecorator.js\":\"dfb992690ed3c053\",\"/knowledge-medium/pr-preview/pr-1931/src/editor/atTrigger.js\":\"4371075255f39c6c\",\"/knowledge-medium/pr-preview/pr-1931/src/editor/autocomplete.js\":\"6327fb73847d075a\",\"/knowledge-medium/pr-preview/pr-1931/src/editor/codeMirrorExtensions.js\":\"4db55f1e66c0c268\",\"/knowledge-medium/pr-preview/pr-1931/src/editor/contentFlush.js\":\"1adf01f3710e31e8\",\"/knowledge-medium/pr-preview/pr-1931/src/editor/defaultInteractions.js\":\"159d4a1304d4a177\",\"/knowledge-medium/pr-preview/pr-1931/src/editor/editSettleSignal.js\":\"fb65211958adf96c\",\"/knowledge-medium/pr-preview/pr-1931/src/editor/insertImage.js\":\"a0a01a380d52dcd6\",\"/knowledge-medium/pr-preview/pr-1931/src/editor/referenceCompletionRange.js\":\"809ae766cb6f8b5e\",\"/knowledge-medium/pr-preview/pr-1931/src/editor/referenceTargetTypes.js\":\"a9879d614c014872\",\"/knowledge-medium/pr-preview/pr-1931/src/editor/syntaxContext.js\":\"53fca552b085b6b7\",\"/knowledge-medium/pr-preview/pr-1931/src/editor/triggerMatch.js\":\"60d7612bf1b5fce7\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/AppRuntimeProvider.js\":\"cb1dd34009082ffc\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/BlockFocusShellDecorator.js\":\"7ff83143e84c8847\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/ExtensionRenderBoundary.js\":\"29326747015e3efe\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/PanelContentRecovery.js\":\"a915b64f9fe40551\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/apiCatalog.js\":\"afd48ebcd82cb610\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/appRuntimeController.js\":\"733566f81ee8c523\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/approveExtensionHere.js\":\"1997a59dc410c9e8\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/armedCutAppMount.js\":\"0a90e01b5779d037\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/batchableKeyedStore.js\":\"a7dd668a85627df8\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/blockInteraction.js\":\"3dc4f63ebda3e544\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/blockSelectionAction.js\":\"accdf0cc24993bbb\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/buildApprovalRecord.js\":\"e38a02614ecc1951\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/compileExtensionModule.js\":\"e2d681f3fc07c38d\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/compiledModuleCache.js\":\"1f880a2cfbb15e68\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/continuousGestures.js\":\"27ba3d3728a4f9dd\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/core.js\":\"fbbd7903fb2256ea\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/defaultRenderers.js\":\"b6a84847703c326d\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/definitionFanoutAppMount.js\":\"f726abcd862526c6\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/dialogAppMount.js\":\"62ddea199be06e4d\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/dynamicExtensionSeeds.js\":\"58bff63af9f11ff7\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/dynamicExtensions.js\":\"e12c6bf6fe25ad42\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/exampleExtensions.js\":\"0569da51ac54e69e\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/extensionApprovalStatus.js\":\"02db42fb98e2b25e\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/extensionImportPolicy.js\":\"8d629bee8abe6ab6\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/extensionLoadErrorToast.js\":\"c2086ac924b3c4d1\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/extensionLoadErrors.js\":\"9386112bba0eea2e\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/extensionLookup.js\":\"fff98e6578eb7f6c\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/extensionToggles.js\":\"6b7035e61f6159ff\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/extensionUtilitiesCss.js\":\"f6208468ec9de0b8\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/kernelPageDeletionGuard.js\":\"48f658ddbc176239\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/liveRuntime.js\":\"c7e355f54e938d62\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/normalizeExtensionSource.js\":\"a4e0c17b49bef22f\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/openExtensionsSettings.js\":\"c48c018f0dd4d849\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/overridesCache.js\":\"cbc86ca0fbb272ed\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/pluginIds.js\":\"6dd61706697f38d5\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/processorRejectionToast.js\":\"283cb6b28745f945\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/runtimeActions.js\":\"680b2cde8f598d7f\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/runtimeContext.js\":\"7a74d80448a6cc8c\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/staticAppExtensions.js\":\"5ae71a1adab89d45\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/staticDataExtensions.js\":\"cb5dd82dfc5ef55f\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/toastAppMount.js\":\"b7da57a2371efe5b\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/transpileExtension.js\":\"03570887010a2a9b\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/useOverrides.js\":\"e82b166a109f3a61\",\"/knowledge-medium/pr-preview/pr-1931/src/extensions/useShortcutSurfaceActivations.js\":\"3d1a23d5fa13ad01\",\"/knowledge-medium/pr-preview/pr-1931/src/facets/discoverToggleTree.js\":\"e506fb1c3b08ce3a\",\"/knowledge-medium/pr-preview/pr-1931/src/facets/facet.js\":\"e6c5dc339c1f8905\",\"/knowledge-medium/pr-preview/pr-1931/src/facets/resolveAppRuntime.js\":\"bb4d8df1369e8689\",\"/knowledge-medium/pr-preview/pr-1931/src/facets/runtimeEvents.js\":\"13a994a799cf157a\",\"/knowledge-medium/pr-preview/pr-1931/src/facets/togglable.js\":\"ea7a30137c6caad9\",\"/knowledge-medium/pr-preview/pr-1931/src/facets/variantFacet.js\":\"43bba1b40f312890\",\"/knowledge-medium/pr-preview/pr-1931/src/facets/verbFacet.js\":\"401608ee87731ce5\",\"/knowledge-medium/pr-preview/pr-1931/src/hooks/block.js\":\"d507b4deeba648e2\",\"/knowledge-medium/pr-preview/pr-1931/src/hooks/focusedChild.js\":\"495359f242aabd27\",\"/knowledge-medium/pr-preview/pr-1931/src/hooks/propertySchemas.js\":\"0bb991d0b416e291\",\"/knowledge-medium/pr-preview/pr-1931/src/hooks/typeRegistry.js\":\"14a01b025503b01b\",\"/knowledge-medium/pr-preview/pr-1931/src/hooks/useAncestorCrumbs.js\":\"af5d02235428325e\",\"/knowledge-medium/pr-preview/pr-1931/src/hooks/useAutocompleteListbox.js\":\"abac8f410670c5ed\",\"/knowledge-medium/pr-preview/pr-1931/src/hooks/useDebouncedSearch.js\":\"4be3352bd1676317\",\"/knowledge-medium/pr-preview/pr-1931/src/hooks/useDebouncedValue.js\":\"df0252bb5ec711b9\",\"/knowledge-medium/pr-preview/pr-1931/src/hooks/useFacetValue.js\":\"22451b6775d22b26\",\"/knowledge-medium/pr-preview/pr-1931/src/hooks/useIsFocalRender.js\":\"b158c0e77dc5e5b5\",\"/knowledge-medium/pr-preview/pr-1931/src/hooks/useIsReadOnly.js\":\"dfd7ede118827d3c\",\"/knowledge-medium/pr-preview/pr-1931/src/hooks/useMaterializeBacklog.js\":\"07d2d3977aef0560\",\"/knowledge-medium/pr-preview/pr-1931/src/hooks/useMinuteClock.js\":\"7aca767d25311e18\",\"/knowledge-medium/pr-preview/pr-1931/src/hooks/usePanelLayoutProjection.js\":\"77f349b6dc61e9f0\",\"/knowledge-medium/pr-preview/pr-1931/src/hooks/usePendingInvitations.js\":\"dbf7d9cfd953a308\",\"/knowledge-medium/pr-preview/pr-1931/src/hooks/useRendererRegistry.js\":\"c807585ce243d2a5\",\"/knowledge-medium/pr-preview/pr-1931/src/hooks/useRetainedFieldRows.js\":\"99e6c259c462a0f3\",\"/knowledge-medium/pr-preview/pr-1931/src/hooks/useWorkspaces.js\":\"a529bc119e6176da\",\"/knowledge-medium/pr-preview/pr-1931/src/lib/utils.js\":\"27fe88631a97acf0\",\"/knowledge-medium/pr-preview/pr-1931/src/main.js\":\"37d1b705d6c55212\",\"/knowledge-medium/pr-preview/pr-1931/src/markdown/MarkdownImage.js\":\"ca43e765ff9188ac\",\"/knowledge-medium/pr-preview/pr-1931/src/markdown/blockSeparators.js\":\"a0a3cf282b9eabb5\",\"/knowledge-medium/pr-preview/pr-1931/src/markdown/context.js\":\"f98bb82387a1919d\",\"/knowledge-medium/pr-preview/pr-1931/src/markdown/defaultMarkdownExtension.js\":\"5589abcd23a95927\",\"/knowledge-medium/pr-preview/pr-1931/src/markdown/extensions.js\":\"31e94850b85a108a\",\"/knowledge-medium/pr-preview/pr-1931/src/markdown/renderMarkdownHtml.js\":\"85b283d27e39844f\",\"/knowledge-medium/pr-preview/pr-1931/src/minimal-editor.js\":\"4a30312799ff228d\",\"/knowledge-medium/pr-preview/pr-1931/src/paste/armedCut.js\":\"84730156ad80fc29\",\"/knowledge-medium/pr-preview/pr-1931/src/paste/captureMediaVerb.js\":\"113e5950244ee75e\",\"/knowledge-medium/pr-preview/pr-1931/src/paste/clipboard.js\":\"4a4e88ef5316096e\",\"/knowledge-medium/pr-preview/pr-1931/src/paste/decision.js\":\"6d0097798ab5c3c8\",\"/knowledge-medium/pr-preview/pr-1931/src/paste/operations.js\":\"2f56f9fad5f9b04a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/account-header/AccountHeaderItem.js\":\"ce1b97f379982de9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/account-header/index.js\":\"73bf9cb2491d5067\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"005cc1a322836098\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-dispatch-companion/askAgent.js\":\"a27d1753f6bda851\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-dispatch-companion/askedStore.js\":\"9db25add16e6ee34\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"98867f2bcaa0199f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-dispatch-companion/chipState.js\":\"2483f3483cd17910\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-dispatch-companion/dataExtension.js\":\"67aa9495877dc200\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-dispatch-companion/index.js\":\"9b42506ae8e364c9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"37a243635d318810\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-dispatch-companion/retryAgent.js\":\"639177ec8242da93\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-dispatch-companion/schema.js\":\"f9799e7aff271f96\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/AgentTokensDialog.js\":\"7c04028c85a1868e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/BridgePairingDialog.js\":\"eab8401e96bd3593\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/addMedia.js\":\"dd1d3bec21d9f345\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/agentViews/backlinks.js\":\"7c03ab5fff3468ae\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/agentViews/block.js\":\"bc787e9924249c53\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/agentViews/context.js\":\"aedebd8b8f64b370\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/agentViews/displayIds.js\":\"5c731e67dfb1d8ef\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/agentViews/index.js\":\"231bea2f2dc85ab2\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/agentViews/outline.js\":\"c03272a077f84dcb\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/agentViews/properties.js\":\"7fadf30b5bd157fd\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/agentViews/refs.js\":\"a86a1338c0419a6e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"74864fd750ad1bed\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/agentViews/search.js\":\"09fe3980d8b04ca8\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/agentViews/shared.js\":\"d78b360eaf94a971\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"8809b6b08738fd60\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/agentViews/text.js\":\"82f4123c1fa1c2dd\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/agentWrites.js\":\"5ff07b0d512afe0a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/authoringCatalog.js\":\"a11fa2afe09e6291\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/blockRefTargets.js\":\"9d62ab01daedc5ad\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/bridge.js\":\"09cb42ef7114e71e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/bridgeLoop.js\":\"a28228a8494f5ba4\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/changeHistory.js\":\"33e14c7e9e1e593e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/commands.js\":\"54b7a4994e285d42\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/commentsCommands.js\":\"24aff933e4386cc7\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/dataExtension.js\":\"09d335c82d482093\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/dataModelGuide.js\":\"1f429bfe6b9441b5\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/dayPropertyInputs.js\":\"a958ef1424cea78c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/describeRuntime.js\":\"e2ef6e8ffb5eb2a4\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/extensionLint.js\":\"6079e82ca9e66480\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/grainAudit.js\":\"313aa0d6bf6a87ac\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/healthCommand.js\":\"e1927a5074daad45\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/index.js\":\"b326e673e48b7b81\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/presetIdentity.js\":\"1fec7fc5f44392fd\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"ffb0ba0cd2b61115\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/readMedia.js\":\"9a308d6b95159f8b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/schema.js\":\"e8c4bbd382fa4f83\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/serialization.js\":\"cbafffece2cf409c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/targets.js\":\"6b66364bd263f004\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/tokens.js\":\"04164ff656c68d36\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/watchEvents.js\":\"432c2f894613d04c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/workspaceGuard.js\":\"c514379ad8cfa4f4\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/agent-runtime/writeCommands.js\":\"140c0afe194655a8\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/alias/AliasCollisionToast.js\":\"4f6668e8b17b4ebd\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/alias/DuplicateNameBanner.js\":\"6b8e87594d5f04e9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/alias/collisionMerge.js\":\"71fc315a6de8e2da\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/alias/dataExtension.js\":\"e701a754d088b429\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/alias/index.js\":\"6c7a6b947c1fc95e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/alias/mergeCollisionAction.js\":\"14c6e0268f4e7db8\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/alias/pageStyling.js\":\"d49123246152a36c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/alias/rejectionToast.js\":\"b68f9ac610aa3c8d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/alias/syncProcessor.js\":\"0521cb8e2c611fc5\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/actions.js\":\"563c1eeb114f2b13\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/addComment.js\":\"37388097935c8ba7\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/anchor.js\":\"e9509160957b191a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/anchorState.js\":\"6be5e6fd4bcda149\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/commentLinks.js\":\"3ea585a9733c7e64\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/confirmThreadDeletion.js\":\"bac4611fc3b43421\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/container.js\":\"1ab2061ae80b2543\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/dataExtension.js\":\"3150ff7e28aa2958\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/deleteComment.js\":\"8affc1d189861db4\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/highlights.js\":\"4da66db7b93c8480\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/index.js\":\"cdff762b8aa62f9d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/linkedCommentsPill.js\":\"1e0d25df9c7d5fa6\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/margin.js\":\"05079dd75b9480eb\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/marginAnchorLinks.js\":\"3e3cce719ada787b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/marginSchema.js\":\"eee010ee1bf9bd13\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/newComment.js\":\"764982c74ab958a4\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/ownThreadPicker.js\":\"adddf3935644bda2\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/placement.js\":\"b4c04e616eaafd2a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/queries.js\":\"f77c0e8d7af17166\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/quotePosition.js\":\"0ec887fa4120e68d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/quotedIn.js\":\"9cfbc04c39991fd9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/quotedRange.js\":\"18b0d443fbb43f1f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/rangeRefs.js\":\"1460520aad4f03f8\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/readHighlights.js\":\"f18e0a3351ff0fca\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/readSelection.js\":\"df4c6c6011a92076\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/readSelectionUi.js\":\"5214005943b68504\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/reanchor.js\":\"9741cea29fc2c4ff\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/schema.js\":\"68099c387489f785\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/scope.js\":\"ce6cc6d67ae005ab\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/scopeThreads.js\":\"713272851743a311\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/splitRetarget.js\":\"78d81d1bdb14367a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/suggestionCard.js\":\"6bc798553b6ad8cb\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/suggestions.js\":\"fe80ad7e25463f98\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/summaries.js\":\"ad3556082924d792\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/summaryBatch.js\":\"d61789448fa62a7b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/surface.js\":\"d87e48ea9765d158\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/threadNavigation.js\":\"06a0439b61721c93\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/threads.js\":\"9360584e4524e22c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/ui.js\":\"d94adce851813a8d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/annotations/uiStore.js\":\"f469682c1d8a93af\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/app-intents/appIntents.js\":\"6ef9190ec5b3af4d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/app-intents/index.js\":\"9104470db804c5b5\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/app-update-prompt/index.js\":\"3520226972bde919\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/app-update-prompt/status.js\":\"f3df6af3a55d1518\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"07882862c8d8b919\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/MediaBlockRenderer.js\":\"14ea13fbc551859a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/MediaDownLaneReplicator.js\":\"acce98591103de32\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/MediaUploadReconciler.js\":\"f035d36a50d74a90\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/assetDownLane.js\":\"330e4bce6f3c997b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/assetResolver.js\":\"eb8e572fa1ebb8f8\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/assetUpload.js\":\"09f799ed799ab642\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/attachmentCleanerIO.js\":\"876d243ed04e1b78\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/audit/supabaseAuditIO.js\":\"c5d556b100a5d034\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/blobStore.js\":\"7c2d5518806b625c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/browserMedia.js\":\"f936632223f7cb91\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/byteStore.js\":\"d61f946a20dff6eb\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/cleanerIO.js\":\"60c9229da1694bcd\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/cleanupAttachments.js\":\"96036f62a1dd41d2\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/dataExtension.js\":\"d6ab1a17a5e83b1a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/downLane.js\":\"9c1527f3a2a2e6be\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/index.js\":\"9b7a4c9bdd3a3857\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/insertImageContribution.js\":\"4ab498aca033b2d3\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/laneArming.js\":\"1776acf0a5c95294\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/laneLock.js\":\"fc29d552d23103de\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/mediaBlock.js\":\"0f0ea4f00c629fd2\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/mediaCapture.js\":\"92c7a49bfcf2accc\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/mediaLanes.js\":\"b9c022980e7eaf62\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/mediaViewers.js\":\"8375bb4fdc18ceaf\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/mediaViewersFacet.js\":\"71007c5d0f4909bb\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/pasteCapture.js\":\"69af7321c4a01a56\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/resolver.js\":\"3b5d9c14086991c9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/retryUploadsAction.js\":\"58d8984d61576294\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/storagePaths.js\":\"fdd0e7c3322780b4\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/uploadDrain.js\":\"4e007bd473d864a0\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/uploadLaneStatus.js\":\"b2e4a2368e353a1d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/uploadReconcile.js\":\"b78ccc7e3efdaba3\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/uploadRecovery.js\":\"85c555b8f58ee4c2\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/uploadStore.js\":\"b49a0de8ec966f01\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/attachments/useAssetObjectUrl.js\":\"777f929e9882a1d4\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"352d5f704aeaed2e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks-view/BacklinksViewSection.js\":\"213b808d4dcbc95d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks-view/facet.js\":\"f05675f9923b7abe\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks-view/index.js\":\"9512ed423920953f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks-view/prop.js\":\"369441a8762963af\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/BacklinkFilters.js\":\"2685c3bd38386310\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"c3a720b71c7fea23\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/BlockEntry.js\":\"98b7a718184129d1\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/LinkedReferences.js\":\"5f59a785a3acf088\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"8851b0740529b861\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/dailyNoteDefaults.js\":\"2f603d7c6a0e0705\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/dataExtension.js\":\"dcdde7880cb1ef78\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/edgeExclusions.js\":\"13adcf0431d4233a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/filterProperty.js\":\"2f9e70074fcfce1d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/index.js\":\"768e4425d1d7215e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"efeed7308cfde4b1\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/inline-counts/applies.js\":\"6de16151679383e0\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/inline-counts/countQuery.js\":\"707ca7958c6dbe47\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/inline-counts/expansionStore.js\":\"20e8c4c542177b6e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/inline-counts/index.js\":\"41b2405cb5252bb7\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"afca83ddeba112a7\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/presentationInvalidation.js\":\"7cfb6e60f31ada42\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/propertyEditorOverride.js\":\"0d1969a6d97508fe\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/propertyFilter.js\":\"9e61cc770618ecca\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/query.js\":\"80e43e53c5edd105\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/resolveFilter.js\":\"ea3ea8432624aa98\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/sourceBatch.js\":\"67cd37a62e98b288\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/sources.js\":\"cb3b164ca0e63b4a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/useBacklinks.js\":\"0bfd0dc9e0e12284\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"9f075c20faba4e73\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/birthday/BirthdayCelebration.js\":\"ebdf55ef0016d8ed\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/birthday/BirthdayOverlay.js\":\"59d77d84076d1884\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/birthday/gate.js\":\"e837aa35eda45f96\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/birthday/index.js\":\"f844b5cafe46a57d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/birthday/wolfTheme.js\":\"adb54eb8836c7026\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/block-drag/BlockDragLayer.js\":\"4802b8e975f5203a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/block-drag/dragController.js\":\"ee932eab1dc8093b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/block-drag/dropTarget.js\":\"55872f8ebfe4d7ef\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/block-drag/index.js\":\"1e7740e5e68a854c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/block-drag/projection.js\":\"2f6a2b224716417a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/block-info/BlockMetaCard.js\":\"c10b98ccd59e08cd\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/block-info/index.js\":\"a1065bdb1e4d63b4\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/block-tagging/AddTagDialog.js\":\"de90ee0bff306421\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"63673fdd0605def3\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/block-tagging/TagNameIssueHint.js\":\"2635e7c3d78d6257\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/block-tagging/addTagAction.js\":\"c68174279430e844\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/block-tagging/appendTag.js\":\"063c91cb68f89d46\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/block-tagging/config.js\":\"110bd9ae216613db\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/block-tagging/dataExtension.js\":\"236e9a951b5b54a4\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/block-tagging/index.js\":\"d814237d25ddebb7\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/block-tagging/propertyEditorOverride.js\":\"07b94bc4977cfc38\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/breadcrumbs/BreadcrumbList.js\":\"8b8ec1179e3753ee\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"e1ed4ac6ac86d58a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/breadcrumbs/Breadcrumbs.js\":\"ae410ab51fcf1cbf\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"03880e3c5b6bad1a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"fe515fbe7ab20ebc\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/breadcrumbs/index.js\":\"67bd095eeb0d66af\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"75fc6a99cc9a6225\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/character-counter/CharacterCountItem.js\":\"6d077c8ab25a0606\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/character-counter/ProfilePropertyEditor.js\":\"a1faa3e4a7bb5273\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/character-counter/actions.js\":\"1baeadc267c98677\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/character-counter/blockType.js\":\"3cf8d7e75449ff87\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/character-counter/charCount.js\":\"ba49452adfba1dff\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/character-counter/dataExtension.js\":\"13acb43dbc540fa2\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/character-counter/index.js\":\"1aa6ab2657431de6\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/character-counter/profiles.js\":\"1086c52dc13545f0\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/character-counter/properties.js\":\"db7dcfd62709e44d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/character-counter/subtree.js\":\"488e4b44946a1960\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/character-counter/textCounts.js\":\"8d24666aa55e4f92\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/colemak-keybindings/index.js\":\"b67e236f6301c3c2\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/command-palette/CommandPalette.js\":\"8d63733d2a6df5a1\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/command-palette/HeaderItem.js\":\"c97dd5ac1b42890e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/command-palette/context.js\":\"592e9b48837ee327\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/command-palette/index.js\":\"33fd8a7161332ecc\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/command-palette/selection.js\":\"d59ccf498ff12204\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/command-palette/toggleStore.js\":\"a3c4af9ce14d9a75\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/command-palette/useCommandPaletteActions.js\":\"623a22504f0e6b5c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/contributors/ContributorBadges.js\":\"d1382778f1140e07\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/contributors/ProfilePicture.js\":\"676f6e4623acae43\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/contributors/author.js\":\"265e5836347a8f15\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/contributors/codeMirrorExtensions.js\":\"c1dc48b365751213\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/contributors/dataExtension.js\":\"1b932ac990529ef4\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/contributors/index.js\":\"e9504d63af76cd92\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/contributors/mentionAutocomplete.js\":\"516cef8381579c60\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/contributors/processor.js\":\"0e2a1bd3803f9d6a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/contributors/profiles.js\":\"ae73bc27b90dcdb5\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/contributors/queries.js\":\"73d825681d441d80\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/contributors/schema.js\":\"6be0dfda3fe21fc0\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/contributors/useCommentAuthor.js\":\"a5fa97664d182bd4\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"647883b65d0ed82a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/cursor-follows-scroll/followOrigin.js\":\"8a0f931e5ddbc4d4\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/cursor-follows-scroll/index.js\":\"02b18338c50455c5\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"29066ae26ca23226\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"15bd978777a4f377\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/CalendarGrid.js\":\"e950e57fa729498f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/DailyNotePicker.js\":\"c6b9553c371346f9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"842392db5446f14f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/DateNavDecorator.js\":\"40e89fdfb5456f3a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/DateScrubOverlay.js\":\"6fdd4c4b7e580cb0\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/DayPropertyControl.js\":\"bc16ee52438d221f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/DayValueReferenceControl.js\":\"c58fed3d82876e1f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/HeaderItem.js\":\"c50124fcf29c2107\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/ReschedulePicker.js\":\"9f84a911e92616b5\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/SpreadDatesDialog.js\":\"54af1aceebc10520\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/actions.js\":\"159fb63021786acf\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/blockDateAdapter.js\":\"a1cff7a34bfa7cff\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/calendar.js\":\"99d9a605844a1028\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/dailyNotes.js\":\"f1559a4eac67f0f3\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/dataExtension.js\":\"3bb1f5bc917be2de\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/dateScrubActions.js\":\"866102e2ab26069f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/dateScrubGesture.js\":\"2202e11818a3ee8d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/dateScrubGestureActions.js\":\"6232fbf1a982bf46\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/dateScrubRecognizer.js\":\"20df5dc2440fb0ec\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/dayProperty.js\":\"3c34cac65ba64ea7\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"f31a7155b0dd26ab\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/deletionGuard.js\":\"1022ffcc4d1f6e2e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/dueQuery.js\":\"70207f1cf51968a7\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/index.js\":\"91eba6007c75ebe7\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/landing.js\":\"564e3d497dbe293c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/localSchema.js\":\"6ccc9436ba06662f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/referenceDateAdapter.js\":\"7dee9f16993ae6a5\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/rescheduleAction.js\":\"657d7a496be53742\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/schema.js\":\"bbef9875c27d5565\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/spreadBlockDates.js\":\"3fcdbe0ca48d86c3\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/spreadDatesAction.js\":\"b73b868d7f2d754a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/today.js\":\"dfeabb18837ca775\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"28fc93e1ea0e30bb\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"c35d0363378b1e1d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/data-integrity/audit.js\":\"dff52c2142b61693\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/data-integrity/auditAction.js\":\"3a657019932cadf2\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/data-integrity/auditRanges.js\":\"fdfead84ef65bef6\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/data-integrity/diagnosticsSource.js\":\"50d355c7ef51ec30\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/data-integrity/divergenceScan.js\":\"ced97f99315221ee\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/data-integrity/index.js\":\"643ddc58e2130475\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/data-integrity/propertyChildrenChecks.js\":\"3100cfa5ddf26329\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/data-integrity/referencesMirror.js\":\"5a08cf1ce412d95b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/data-integrity/rowJson.js\":\"7da3569060a8c911\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/data-integrity/schedule.js\":\"96c295521f87fc84\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/data-integrity/store.js\":\"33118a984f0cb01c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/db-maintenance/action.js\":\"f45be42cb104e2dc\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/db-maintenance/index.js\":\"74a59a935930194a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/db-maintenance/plugin.js\":\"5481e1b96afea3ec\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"86aecfdb6d2924ee\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/db-mirror/actions.js\":\"28e69dc52bbd3369\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/db-mirror/changeMarker.js\":\"86933babec6a67e5\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/db-mirror/diagnostics.js\":\"ac239ab93006139c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/db-mirror/fileSystemAccess.js\":\"5e44041a0e9d6b46\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/db-mirror/filenames.js\":\"6552f1f6e837bb55\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/db-mirror/index.js\":\"8fac87252193d97b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/db-mirror/mirror.js\":\"7e8ab5236e42bd1e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/db-mirror/runLock.js\":\"00a12a7c143c6ab8\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/db-mirror/runtimeHealth.js\":\"2d11affe2c4ed4d9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/db-mirror/schedule.js\":\"c07d9cb8d34c2771\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/db-mirror/store.js\":\"7fb0abb68650ebf7\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/default-themes/index.js\":\"2f974fd2fdf1ad2b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/default-themes/themes.js\":\"2d106e0047123679\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/diagnostics/facet.js\":\"e50dadba27d93fa0\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/diagnostics/useDiagnostics.js\":\"a5d2b8fedcebaf25\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/extension-prompts/dismissals.js\":\"a3a9f4f758f743f4\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/extension-prompts/index.js\":\"d8050d002d760dea\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/extension-prompts/status.js\":\"48fedff98f7767b3\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/extension-prompts/store.js\":\"1aec3eceedcd0b0e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"5d4073494635e0a4\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/extensions-settings/ExtensionsSettings.js\":\"748e14f4b07446ac\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/extensions-settings/actions.js\":\"41bd895402914665\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/extensions-settings/config.js\":\"93196653eb88e5da\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/extensions-settings/dataExtension.js\":\"ba0e3681b31420ff\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/extensions-settings/effect.js\":\"336e92dd709e6faf\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/extensions-settings/index.js\":\"b72e6bf7266bbe55\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/extensions-settings/propertyEditorOverride.js\":\"183d3178c79fba2b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/extensions-settings/useToggleTree.js\":\"a22c1780839d4146\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/extract-type/ExtractTypeDialog.js\":\"012ff35c34a6ed24\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"a88d17be6c7b8f0d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/extract-type/PropertyShapePicker.js\":\"676c59a90604963c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/extract-type/action.js\":\"ad995b1d96f78e9f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/extract-type/index.js\":\"15bc638b366a4fec\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/find-replace/FindReplaceDialog.js\":\"16acd76416274415\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/find-replace/HeaderItem.js\":\"bccc230337a853e6\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/find-replace/dataExtension.js\":\"d68879492c830e5d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/find-replace/index.js\":\"3d793daa8f6499e9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/find-replace/search.js\":\"ee1c4d48e4d5667b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/find-replace/toggleStore.js\":\"bda2c255f1c1189f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/LocationPropertyEditor.js\":\"247def5bb2d7a754\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/MapView.js\":\"5f207e9a0d401186\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/blockTypes.js\":\"3430fdba5e86d23e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/codeMirrorExtensions.js\":\"256393701644771f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/createOrFindPlace.js\":\"bfb6020100863219\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/currentLocation.js\":\"85f6f82d522feef0\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/dataExtension.js\":\"38c389626eca68f4\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/geoContentDecorator.js\":\"a8256d47ecfcfa94\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/googlePlacesClient.js\":\"795bd56566fd7891\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/index.js\":\"56c7b83516c69256\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/locationsPage.js\":\"11a9613271ef84e7\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/mapViewport.js\":\"7ccfa325ebece2c9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/pickCurrentLocation.js\":\"4353fc3bb8a96d8c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/placeAutocomplete.js\":\"f78a2b36335619de\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/placeNameCollision.js\":\"395150dd05a766fb\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/properties.js\":\"4980da3282890551\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/propertyEditorOverrides.js\":\"e171d126c0e2880c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/query.js\":\"eeb018f2bfd2276c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/geo/usePlaceSearch.js\":\"e254703ac0a34496\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"487264cdb058d03f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"b8f1232d977aa471\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"2c0f31fd1634039e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/grouped-backlinks/config.js\":\"1d62fa5a378158ec\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/grouped-backlinks/dataExtension.js\":\"0f599d8d6c490609\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/grouped-backlinks/facet.js\":\"13a99f630f3cf54f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/grouped-backlinks/grouping.js\":\"5d5bd4fed0c0ba00\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/grouped-backlinks/index.js\":\"9fd81e9c8af34f02\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"527bb8368508aa83\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/grouped-backlinks/query.js\":\"5e62848eef8e5ae4\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/grouped-backlinks/resolveConfig.js\":\"d955caa29fd008ac\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"ead4903822025cea\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"dd8abcefa117b25c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/html-document/HtmlDocumentContent.js\":\"1f9d65dd84132f85\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/html-document/HtmlFrame.js\":\"5852bc4486fdcad4\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/html-document/actions.js\":\"542baf9db6a2718d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/html-document/blockType.js\":\"21e6c2e1cd026103\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/html-document/confirmRunScripts.js\":\"410b6930e6bc7002\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/html-document/dataExtension.js\":\"5591156f05fc0df9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/html-document/frameAnnotations.js\":\"9c3b397f41a9b645\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/html-document/frameDocument.js\":\"6e7c7e3a631af669\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/html-document/frameTheme.js\":\"b316ae5f16def096\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/html-document/index.js\":\"e841d30ad6bf85fe\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/html-document/scriptConsent.js\":\"2b78b4fd6abf8efc\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/html-document/sourceMap.js\":\"ff925aa2d3adc7fc\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/html-document/useDocumentScripts.js\":\"bea9551926b039e2\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/interaction-metrics/index.js\":\"d2a57710d3233803\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/interaction-metrics/record.js\":\"128af4cbc8cb5934\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/interaction-metrics/recordStore.js\":\"7718a9f196cbc54c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/interaction-metrics/responsiveness.js\":\"73984b279787b117\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/interaction-metrics/schedule.js\":\"2fa390daa2d8dc8e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/interaction-metrics/sessionContext.js\":\"aa7122f450c81374\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"84b171b32a8073c6\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"5f4b23b419d3f823\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/keybindings-settings/actions.js\":\"ca303412a89a0d1c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/keybindings-settings/config.js\":\"8f5404469424e20b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/keybindings-settings/dataExtension.js\":\"17342add4e087b7c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/keybindings-settings/effect.js\":\"b9bd0df738e31906\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/keybindings-settings/index.js\":\"2f41e29f1610e7b5\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/keybindings-settings/keyCapture.js\":\"4a4750c34352ed33\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/keybindings-settings/overrideStore.js\":\"cc0d1539539dab83\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"7c79ac9239c5cb2a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/left-sidebar/HeaderItem.js\":\"0370c2feeb149bc6\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/left-sidebar/LeftSidebar.js\":\"e375787fff9d9244\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/left-sidebar/actions.js\":\"1e0e5f6476855458\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/left-sidebar/facet.js\":\"c7cb6db41be12582\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/left-sidebar/index.js\":\"8e85378d533eae3a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/left-sidebar/shortcuts.js\":\"fc6c42fd2e4b8e1a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/left-sidebar/toggleStore.js\":\"ca92c7a6b6ffa4ce\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/merge-blocks/MergePicker.js\":\"3923bb97e20196ab\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/merge-blocks/index.js\":\"ac85cd6ec8d60e94\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/merge-blocks/mergeAction.js\":\"cf28384b144b8adc\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/merge-blocks/strategy.js\":\"7e3dc33d4f367ee5\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/mobile-bottom-nav/Button.js\":\"8c3c4127bd1f9be6\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"878221f0ffd4e912\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/mobile-bottom-nav/defaultItems.js\":\"d9ddf2c145d4235a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/mobile-bottom-nav/facet.js\":\"d9fc7ecb8f5dbd4b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/mobile-bottom-nav/index.js\":\"c6e18a68431b6a13\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"7091336389c7b46b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/mobile-keyboard-toolbar/actions.js\":\"1f1ae9f18dea7167\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"8c75ca87ddaf0fac\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/mobile-keyboard-toolbar/facet.js\":\"936efb84e811a24f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/mobile-keyboard-toolbar/index.js\":\"f031ee9ec61611bb\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/move-blocks/MoveDestinationPicker.js\":\"6e2077c58a1cbd6e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/move-blocks/blockSubtreeMembership.js\":\"009dc09c256980ee\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/move-blocks/contextMenuItem.js\":\"d092bef9359598c6\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/move-blocks/index.js\":\"31a5be62f7721248\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/move-blocks/moveAction.js\":\"e40ff2025b916899\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/move-blocks/moveBlocks.js\":\"82b06514b278749d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/move-blocks/selectionAfterMove.js\":\"d2e24b6ba7a52513\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/onboarding/TutorialBanner.js\":\"f80c9ebff905df0c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/onboarding/action.js\":\"7d081df925c1c494\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/onboarding/bannerDismissal.js\":\"5838be615002d147\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/onboarding/documents/cheatSheet.js\":\"5b0072402ef3bc26\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/onboarding/index.js\":\"4e652f617695427f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/onboarding/keys.js\":\"b75b75fb46d0c432\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/onboarding/landing.js\":\"eeada3b4cc31fae2\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/onboarding/outline.js\":\"ab401133dafbbd7a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/onboarding/seed.js\":\"4250738341703b92\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/perf-monitor/PerfTrendDialog.js\":\"2103fd3e2a37763e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/perf-monitor/analyze.js\":\"b9c4e9a86d8b6c11\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/perf-monitor/diagnosticsSource.js\":\"4f50e8bbdd892519\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/perf-monitor/index.js\":\"a887dc1ed63c254b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/perf-monitor/load.js\":\"68e5882fe2bf92d9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/perf-monitor/monitorRun.js\":\"3097b57db604569b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/perf-monitor/schedule.js\":\"f7a5a43e2f683867\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/perf-monitor/series.js\":\"38fb47f9257ea405\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/perf-monitor/store.js\":\"aeab7b5856cfad8e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/perf-monitor/trendAction.js\":\"c189e671e561a5a0\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/perf-monitor/verdict.js\":\"dee6f9a7e256e323\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/plain-outliner/clickToEditAction.js\":\"c3ac4f3400020f01\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/plain-outliner/index.js\":\"5b6cc3cc77b0084e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/plain-outliner/interactions.js\":\"a7c4052cbeaaf7a8\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"e510ae20a4445217\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/properties-migration/MigrationGate.js\":\"31cf183615e53c10\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/properties-migration/MigrationGateDialog.js\":\"6e9d2adc54823556\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/properties-migration/action.js\":\"b91b51218e14b5b4\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/properties-migration/index.js\":\"69b40692729438b1\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/properties-migration/localRunMessage.js\":\"eca9d4e2c196deae\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/properties-migration/plugin.js\":\"f207894d49c1ec62\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/properties-migration/progressReport.js\":\"caf06ca93a83c96b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/properties-migration/sweepProgress.js\":\"e6c20a43d495a03d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/property-rows/FieldRowRenderer.js\":\"489799fa6e8ecc6f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/property-rows/ValueRowRenderer.js\":\"77b5a1b5bde35de4\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/property-rows/actions.js\":\"d0820dd001c6592e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/property-rows/autocomplete.js\":\"ad34d5db2cd9978c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/property-rows/fieldRow.js\":\"f49fe560da383261\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/property-rows/index.js\":\"c5d6e0464ab1832d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/property-rows/referenceWarning.js\":\"8aae59fedf9cde2b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/property-rows/valueAutocomplete.js\":\"145c97fe26ab3ef3\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/property-rows/valueSchema.js\":\"80fec52160c729bc\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/quick-find/HeaderItem.js\":\"4855282726539bf7\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/quick-find/QuickFind.js\":\"9b842974cdffcd79\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/quick-find/index.js\":\"c8fefc1acbea2f3f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/quick-find/recents.js\":\"b44af3e90e0485f0\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/quick-find/resultItems.js\":\"ee47cb99b0867c27\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/quick-find/selection.js\":\"c30fa9c9fd21e935\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/quick-find/toggleStore.js\":\"8ebd8b15969647fa\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/recents/HeaderItem.js\":\"0e71a64387835057\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/recents/RecentsPageBlockRenderer.js\":\"380fce3ebb9174a5\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/recents/grouping.js\":\"22cd2627403158c0\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/recents/index.js\":\"02eff955fcf02251\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/recents/target.js\":\"a876cae5c0f37725\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/codeMirrorExtensions.js\":\"8586d61a722d3a4f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/contentPrefill.js\":\"5954b2fbb2c2ca26\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/dataExtension.js\":\"392ff8b61f58f5a3\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/index.js\":\"892ee6aff5541a51\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"654fc751b3bcb5bc\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/invalidation.js\":\"1072f1619c1095c8\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/localSchema.js\":\"712fc5440d9cfbcd\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/markdown/blockrefs/index.js\":\"50babc74a51b134d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"0a758e3ba9242a5a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/markdown/index.js\":\"7795d68e3cfc272e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/markdown/referenceNode.js\":\"15de86d829b48b96\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/markdown/remark-reference-occurrences.js\":\"ddfbe4039eb4fea4\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"345f2b78accacae9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/markdown/wikilinks/index.js\":\"2ae55a99cc8e70af\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"932e106e6c9264bc\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"31adb7e452c254ab\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/mergeRetargetProcessor.js\":\"a0e3668b37ea5861\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/parseFence.js\":\"47a6b4da3e7fd6ab\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/referenceParser.js\":\"15637feecf7d3d46\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/referenceProjection.js\":\"328cca15a11e2b8a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/referencesProcessor.js\":\"b7a9903dc2f75f9d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/renameProcessor.js\":\"f3f94ae52554fbb7\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/references/spanReplacement.js\":\"5db197548f9f18f5\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/rich-paste/htmlToOutline.js\":\"0dbff3293642a04b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/rich-paste/index.js\":\"278aaa7e4351536c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/rich-paste/normalizeClipboardDom.js\":\"01f227cc4fbfcb97\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/rich-paste/pasteDecision.js\":\"eed3ca4e6f0bb098\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/action.js\":\"eadebf2042bcc9f4\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/blockIds.js\":\"9a987ce4e44ae618\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/content.js\":\"4189296e59fabc9d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/effect.js\":\"2beb6a271c55eb0c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/ids.js\":\"3ca7de7082b74ad7\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/import.js\":\"a90221c8e2040f71\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/index.js\":\"c3d06ccf52a2f071\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/plan.js\":\"97616786af47a282\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/plugin.js\":\"23130db8272e25d2\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/promotion.js\":\"adb7949bdc36247c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/properties.js\":\"a7f4b5c8857fafd6\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/references.js\":\"e373ea648ff07461\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/report.js\":\"9a5105fd80a06bf7\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/roamMemo.js\":\"6d8e6fe665d0cecb\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/runtime.js\":\"689286f69223d948\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/schemaReconciliation.js\":\"ec2a779d009a2e4e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/srsMarkers.js\":\"0a7d994380aac475\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/todo.js\":\"bcc7f6a815a879ab\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/typeCandidates.js\":\"ace063b52dd34d83\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/roam-import/types.js\":\"f562712dc8311c7b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/search-health/index.js\":\"8c8f9f4930d06b45\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/search-health/store.js\":\"fec1df241b95fead\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/shortcut-help/HeaderItem.js\":\"94f16685454307a0\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"51bf8499628fea81\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/shortcut-help/index.js\":\"78d274e0050bd4ee\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/shortcut-help/model.js\":\"e312ecfde2070ef0\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/shortcut-help/toggleStore.js\":\"2942a71f53ce55f1\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/shortcut-help/useKeyInspector.js\":\"b86d299db3bb1aca\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"78e4642309b0b248\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/spatial-navigation/ShellDecorator.js\":\"2794167856a6a496\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/spatial-navigation/actions.js\":\"209ef6832e2f9967\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/spatial-navigation/exclusionsFacet.js\":\"f2dd229648806e15\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/spatial-navigation/index.js\":\"c918ad906451fc15\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/spatial-navigation/shell.js\":\"c8a3046eebaa2734\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/spatial-navigation/surface.js\":\"0d3ec73614e6dc13\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/spatial-navigation/walker.js\":\"fb53f93de8db6e64\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-rescheduling/RescheduleToast.js\":\"0454e6dc94ea3718\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-rescheduling/dataExtension.js\":\"6377e9e60b4c17cc\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-rescheduling/index.js\":\"4d54c52e7ae3048a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-rescheduling/indicator.js\":\"393e55016bd33694\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-rescheduling/moveSrsState.js\":\"dfdb636cfdef46b5\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"d89523771c9b7add\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-rescheduling/scheduler.js\":\"08405e1a693c84fa\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-rescheduling/schema.js\":\"5380c6886b76c44d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"02d38bfbf6c22ad6\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-rescheduling/srsClipboard.js\":\"4bb07a73ce8e9a2e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"f65ce414f1bd6bfb\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-review/DailyNoteReviewHint.js\":\"9198576c4f2c29a6\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-review/DeckPicker.js\":\"f28fb99203d9359c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-review/ReviewControls.js\":\"9e93fe5996e22d01\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-review/ReviewDeckRenderer.js\":\"18960797b70eebaa\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-review/ReviewSession.js\":\"f5663a132e82f6e9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-review/actions.js\":\"8d1aff542c727de0\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-review/archive.js\":\"4b1f39c59d33e0b9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-review/dataExtension.js\":\"599ef59152ba0019\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-review/deck.js\":\"b851e817f5ad06dc\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-review/dueQuery.js\":\"c47e1421e725ed32\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-review/gradeDecision.js\":\"905a9774717bae4e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-review/index.js\":\"61bed3c3596102f6\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-review/keyHints.js\":\"b97d54103ec915b1\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-review/reviewCardLayout.js\":\"9ff6d9bc9b42c180\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-review/reviewProgress.js\":\"3970fa3686bbcad8\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-review/schema.js\":\"7582dd553e79ba30\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/srs-review/useDueCards.js\":\"d688de88aea2d72e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/startup-metrics/index.js\":\"e8c84d6b7281e4ed\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/startup-metrics/record.js\":\"c28ec5c5904de9f1\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/storage-persistence/index.js\":\"0d06c75c884169fa\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/storage-persistence/persistenceStatus.js\":\"ad3fd822649a8043\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/storage-persistence/requestAction.js\":\"903fe498854fb69b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/supertags/TypeChipsDecorator.js\":\"7eead03a36007795\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/supertags/codeMirrorExtensions.js\":\"7c973c8576410694\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/supertags/index.js\":\"4d6589b82fb9b638\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/supertags/typeAutocomplete.js\":\"3ae8972ad28fa0b4\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"0ec3b2bbb70991ac\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/swipe-quick-actions/actions.js\":\"9f6298414a6bea1b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/swipe-quick-actions/anchor.js\":\"e952fba18b89dbf6\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/swipe-quick-actions/events.js\":\"07dd79e5735ccf72\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/swipe-quick-actions/gestureActions.js\":\"df564f7b7f5186fc\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/swipe-quick-actions/index.js\":\"cdcf9e46fbbfb7fd\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"d25201abc8a13f72\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/sync-metrics/collect.js\":\"d75909ae96799b71\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/sync-metrics/index.js\":\"1672d39d5ca3de00\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/sync-metrics/record.js\":\"0669a0135664ded6\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/system-status/RejectionDialog.js\":\"c7833ac7e31f8c57\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/system-status/SystemStatusHeaderItem.js\":\"2a74810a3770bda3\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/system-status/index.js\":\"2a80a17a024fb6a2\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/system-status/model.js\":\"780691cdaf2cb073\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/system-status/queueCounts.js\":\"8e2660648348e005\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/system-status/rejectedHelpers.js\":\"7ef48bfadd90f6b2\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/system-status/rematerializeAction.js\":\"34cfc8d2d400c777\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/system-status/useHysteresis.js\":\"396384f17011d017\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/ColumnHeaders.js\":\"fb24be32b0d644c6\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/QueryUi.js\":\"ee1ebb241228eb34\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/TableLayout.js\":\"8560145e8dcb921e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/actions.js\":\"0734f5cf002c72f4\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/cellEdits.js\":\"54df952a3dbfd16c\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/childrenViews.js\":\"70e360a34bc59602\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/columns.js\":\"1a7538d350768645\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/controller.js\":\"b235269f0fdca80f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/convert.js\":\"aea82141d0721ffc\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/dataExtension.js\":\"6c06de43ac1dd750\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/index.js\":\"dd77bc5971a2e614\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/keys.js\":\"d59114cae32f92ca\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/model.js\":\"f0bb65fd60dac92d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/query/QueryText.js\":\"ca4dc09ae810dba1\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/query/backfill.js\":\"ed20e7d37b227a29\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/query/completion.js\":\"378212e3107f6a20\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/query/format.js\":\"88b4b4d7f58aeeb9\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/query/parse.js\":\"9454887796b4203b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/query/queryValue.js\":\"8c6b346c7f610fe5\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/query/registrations.js\":\"28bc9836526b0ae6\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/query/source.js\":\"209db28615a66983\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/registry.js\":\"11841d46ddf83ce0\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/rowGutter.js\":\"6bddc7cd5888e4f4\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/rowVerbs.js\":\"552c2002dca4181d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/schema.js\":\"869b137f1c04d420\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/tables/sort.js\":\"f847f99297149d03\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/theme-toggle/effect.js\":\"876fd8c7f8a1fadf\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/theme-toggle/index.js\":\"954a3e4acc3b3a47\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/theme-toggle/theme.js\":\"e210cc82ea56d178\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/todo/actions.js\":\"a0e640b4b689cc4a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/todo/dataExtension.js\":\"173a834da877634b\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/todo/index.js\":\"acb417bed2d24cf6\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/todo/schema.js\":\"258e3fa9ed082605\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/touch-selection/TouchSelectionLayer.js\":\"630af48b6aa5b898\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/touch-selection/actions.js\":\"f8a0c6b946ccc344\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/touch-selection/defaultItems.js\":\"fc5c5bb85b9cfd57\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/touch-selection/facet.js\":\"5ee35ec055e32d34\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/touch-selection/holdRecognizer.js\":\"716dd5dcd9f92ede\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/touch-selection/index.js\":\"0aabb14742155698\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/update-indicator/UpdateIndicator.js\":\"eb4a3a18543b55cf\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/update-indicator/index.js\":\"0a808cd054edee0e\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/update-indicator/loadTimes.js\":\"a96dc0fd473d9ef7\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/video-player/VideoNotesRenderer.js\":\"b9ccf1dd76941196\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/video-player/VideoPlayerRenderer.js\":\"fa4acff41e49c37d\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/video-player/VideoTimeStamp.js\":\"9dd1a10a75c3ccad\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/video-player/actions.js\":\"33817f6c3d6e07c6\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/video-player/index.js\":\"d0aa2cf15798a9c0\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/video-player/markdown.js\":\"2f773cfe6eb6cfcf\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/video-player/notes.js\":\"4677aad6f9d167f8\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/video-player/registry.js\":\"6d218924a1cca0e1\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/video-player/remark-timestamps.js\":\"709dea437d704e01\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/video-player/view.js\":\"01c99337eb86f823\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/vim-link-hints/LinkHints.js\":\"5ff3cdf11ca461ca\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/vim-link-hints/index.js\":\"ade9c35006fff54a\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/vim-link-hints/model.js\":\"505fbd7081bba42f\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/vim-link-hints/settings.js\":\"70666a134ca049df\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/vim-normal-mode/actions.js\":\"59224616d8658192\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/vim-normal-mode/index.js\":\"1acad3e185fa7b27\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/vim-normal-mode/interactions.js\":\"078ba69bf98a01e4\",\"/knowledge-medium/pr-preview/pr-1931/src/plugins/workspace-header/index.js\":\"10b394aa092f5590\",\"/knowledge-medium/pr-preview/pr-1931/src/registerServiceWorker.js\":\"3456bccc5fbbe2a6\",\"/knowledge-medium/pr-preview/pr-1931/src/requestPersistentStorage.js\":\"9e45c96648f4bbc8\",\"/knowledge-medium/pr-preview/pr-1931/src/services/authRequestDeadline.js\":\"66824a2b594c9052\",\"/knowledge-medium/pr-preview/pr-1931/src/services/authStorage.js\":\"e9acfd010673614b\",\"/knowledge-medium/pr-preview/pr-1931/src/services/powersync.js\":\"3f00b54e29bed19a\",\"/knowledge-medium/pr-preview/pr-1931/src/services/supabase.js\":\"3d1820ddb8712532\",\"/knowledge-medium/pr-preview/pr-1931/src/services/uploadErrorClassifier.js\":\"51c90fdb4afe4748\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/ActiveContexts.js\":\"0e0d55ee33db8382\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/HotkeyReconciler.js\":\"1a5200b332737e71\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/WipeLocalDataDialog.js\":\"4f7ff8ce3367a595\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/actionDispatch.js\":\"977089a3c3a96ffd\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/actionKeyHints.js\":\"d31cd9841a00b195\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/actionRefItems.js\":\"aedd3e962334df8b\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/applyKeybindingOverrides.js\":\"fc6216d7f853e988\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/blockActions.js\":\"02a3126f5fdde3bb\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/blockMergeGesture.js\":\"6e2717505643379d\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/canonicalizeChord.js\":\"fd1b001c6ca16d12\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/defaultContexts.js\":\"dc1d9d2203e47dce\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/defaultShortcuts.js\":\"306038f132652d16\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/effectiveActions.js\":\"d8c2774d55e46d27\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/formatChord.js\":\"57767a79d362f5b2\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/gestureAction.js\":\"abd0333519061964\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/gestureBinding.js\":\"7d00db9eacf9c357\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/holdRegistry.js\":\"26e487c5c0fd7887\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/keybindingConflicts.js\":\"3150da33bff07d4f\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/keybindingOverrides.js\":\"d4559b1e6f823a38\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/pointerAction.js\":\"1500f70fad11726d\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/resolve.js\":\"6292d0a3698ccd18\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/runAction.js\":\"93f27e4c1c0529cf\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/sequenceMatcher.js\":\"cbc95550fdd4079a\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/types.js\":\"b113c0fee9d52916\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/useActionContext.js\":\"a685eb0a8661ca19\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/useActionDiscovery.js\":\"e9dde786bd3e4f60\",\"/knowledge-medium/pr-preview/pr-1931/src/shortcuts/utils.js\":\"b7e26e385d9eae96\",\"/knowledge-medium/pr-preview/pr-1931/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1931/src/sw/bootStore.js\":\"074ddd2af1ea5cd8\",\"/knowledge-medium/pr-preview/pr-1931/src/sw/previewDatabases.js\":\"1f0b54c9fd032e35\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/byteTransform.js\":\"91d90bc0584f5e78\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/attachmentCleaner.js\":\"e9824fb949e1e492\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/bundle/attachmentParts.js\":\"a289451be1d7aaba\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/bundle/bundleParts.js\":\"6b943c1b9fcd976d\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/bundle/bundleRecord.js\":\"78444b9a3e1ee415\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/bundle/manifest.js\":\"4c5e3aa63a548b5c\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/bundle/takeBundle.js\":\"451d112a4b5300e4\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/bundle/verifyBundle.js\":\"9b42c6b834a5afa3\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/cleaningStage.js\":\"20830e759bb8124c\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/conversionKey.js\":\"f05ce66d117b8d3b\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/conversionServer.js\":\"e48d0ada2ded9633\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/flip.js\":\"17a96916c11f7a0f\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/flipAttempts.js\":\"82988412de6806e5\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/pages.js\":\"b101de9a5de83f11\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/preflight.js\":\"27aed865be04d756\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/reseal.js\":\"e30cc22855df1f2e\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/runConversion.js\":\"970c1f9cf3061868\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/runLock.js\":\"829debd1227a1d90\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/sealing.js\":\"65f83a11d9249d5a\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/sealingStage.js\":\"a6a71eb05a73d5eb\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/stage.js\":\"f7f9baf4b234dfff\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/conversion/verifyReseal.js\":\"4ab3977beb0f6759\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/crypto/aad.js\":\"bd45d93d91890c34\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/crypto/aead.js\":\"79437f700e5ba385\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/crypto/base32.js\":\"744a28c13c0875a1\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/crypto/base64url.js\":\"a5ed78cb394a16a9\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/crypto/binaryEnvelope.js\":\"e33459db947a087a\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/crypto/byteAead.js\":\"e9dfa1062ee3ab20\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/crypto/canary.js\":\"83576375d09b73cb\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/crypto/contentHash.js\":\"5b000fe3ae99a917\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/crypto/contentKey.js\":\"6ffd0cfba658ae0a\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/crypto/derivedIdNamespace.js\":\"b286e738f1f06a7a\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/crypto/envelope.js\":\"cebc69bb60e8f6f5\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/crypto/hex.js\":\"21254ca0aa0ce0c7\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/crypto/sha256Hex.js\":\"712026ac94eb0df5\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/crypto/workspaceKey.js\":\"4011b113e18b155b\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/keys/conversionState.js\":\"412749781b0f241f\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/keys/flows/createEncryptedWorkspace.js\":\"3d5e0eedccce97b8\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/keys/flows/pastedKey.js\":\"28ab9508b94247a9\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"8b9ed427cb84c3cb\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/keys/flows/upgradeWorkspacePin.js\":\"b5a0f906f339ffb1\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/keys/keyStore.js\":\"62f8917bb135114d\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/keys/mintWorkspaceKey.js\":\"b3a77d4f4fd4f42e\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/keys/modePin.js\":\"7905ee8381c01e9c\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/keys/openWorkspaceKeys.js\":\"849e6c4ff2c97bcd\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/keys/resolveWorkspaceEntry.js\":\"cb4058a3146b57db\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/keys/resolver.js\":\"f93f65232df25810\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/keys/workspaceAccess.js\":\"49ff9c267e340896\",\"/knowledge-medium/pr-preview/pr-1931/src/sync/transform.js\":\"c08737a679e22a33\",\"/knowledge-medium/pr-preview/pr-1931/src/themeBootDefaults.js\":\"c52212b8d7528aed\",\"/knowledge-medium/pr-preview/pr-1931/src/types.js\":\"01aad0775db1afa0\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/ClientLocalSettings.js\":\"c71b020783bc2ed1\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/abortableSleep.js\":\"81c2532e9d268499\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/array.js\":\"0873b080a0ad20ec\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/backlinkAutocomplete.js\":\"5f661024099d838a\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/blockCrumbs.js\":\"e1a0a283b0380cb2\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/blockrefAutocomplete.js\":\"ea494e2416e02527\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/cadencedIdleJob.js\":\"29a35e41eb661734\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/callbackSet.js\":\"94b9449daf26e1a8\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/clientId.js\":\"c573e48058f6b539\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/codemirror.js\":\"4314f38f01196867\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/codemirrorCompletion.js\":\"a837423e4de8bed3\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/copy.js\":\"19ab7d8529a48c0f\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/dailyPage.js\":\"b70ef66d96ca30aa\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/dbForensics.js\":\"504ca6351f4e9bad\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/dbForensicsHooks.js\":\"2b7484149ea660fe\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/deleteBlockThroughUi.js\":\"e4846778626f98f3\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/dialogs.js\":\"b35dc576586d92e4\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/dom.js\":\"c8a64cd44a86776f\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/downloadBlob.js\":\"8273fa6ff9b4ee80\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/drawnWalk.js\":\"027eadf10549f94d\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/exportSqliteDb.js\":\"2e8e4b19ae396d44\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/fileSystemAccess.js\":\"c389977ed431677f\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/flipSlide.js\":\"ae941aa16304c9e9\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/fnv1a.js\":\"8f3a3e71667f619b\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/formatBytes.js\":\"0c8502b84f26d46f\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/fuzzyRank.js\":\"9ea656b18babe947\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/idbKeyedStore.js\":\"f0010a0b453ae62e\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/idleCallbackPolyfill.js\":\"6056d2278e6a0888\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/keyboardAwareScroll.js\":\"1e676d8bf6768b31\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/keyboardViewport.js\":\"dfd7062f2fba868f\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/lastWorkspace.js\":\"271a3d7d54f194c9\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/layoutColumns.js\":\"c3ead0dcf7676585\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/layoutSessionDom.js\":\"e2f0c50041ae7dda\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/layoutSessionId.js\":\"a3263562444ddb9e\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/linkClickGestures.js\":\"52122e992b487d81\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/linkTargetAutocomplete.js\":\"1ec05762f94e5713\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/localDbCorruption.js\":\"8624e8506109d9fc\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/localDbRecovery.js\":\"0c45fd9047e65d29\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/markdownParser.js\":\"cec441995009917a\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/memoize.js\":\"5db602de65aede68\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/nameFieldCommit.js\":\"510e5cc840b18e49\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/nameList.js\":\"64cab15c6df8adf9\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/navigation.js\":\"4750aed1331680c2\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/omnilinerNamespace.js\":\"719607f3dee368e0\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/opfsPageScan.js\":\"186f10e9bd3198a3\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/panelClearance.js\":\"4476d96309af9c52\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/panelHistory.js\":\"c43125e9c7ddb871\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/panelLanes.js\":\"d867735cb2a00deb\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/panelLayoutProjection.js\":\"15d30c1cdd0b9762\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/panelScrollAnchor.js\":\"170470da137a405e\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/panelUrlFlags.js\":\"4156102f9d196df2\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/platform.js\":\"075a2f6014b317e6\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/pluralize.js\":\"9bdcff5465643047\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/propertyCreation.js\":\"6bb14b98caab9ab1\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/propertyNavigation.js\":\"664c92cb4dc81bab\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/propertyValueContext.js\":\"cf4ad05816fff224\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/react.js\":\"8a9f16b7c1b0703d\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/relativeDate.js\":\"a22c4ea484aece0a\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/relativeTime.js\":\"1edbf5095700e957\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/renderScope.js\":\"0c2f3d4f8c264a5e\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/resolvedThenable.js\":\"373ff05e5c63fac1\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/routing.js\":\"8e6a7c964ad413e0\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/safeMode.js\":\"64f5065a740c5411\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/scheduleIdle.js\":\"6df0a3ea31bbd17c\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/screenWakeLock.js\":\"ef14d44b6f93cb1a\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/selection.js\":\"5b28c475cde51fbd\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/softKeyboardGrab.js\":\"dcf5f96bb69f6563\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/startupTimeline.js\":\"9ec9220742ffc98f\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/state.js\":\"66389ee272b08a3f\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/string.js\":\"7de1643eaca6e806\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/surfaceZoom.js\":\"3217339a2eb1b50a\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/time.js\":\"e6dadc8ae8546382\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/toast.js\":\"dfbae1561c6c2711\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/toggleStore.js\":\"de21c966a1d994df\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/untilStopped.js\":\"d52855c99b18e96c\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/userActivity.js\":\"2b8232426f274d38\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/viewTransition.js\":\"60fc336bc9765592\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/viewport.js\":\"cf3e81abbe9dbe4a\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/webLock.js\":\"e452e555ab4e0b19\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/workspaceRecovery.js\":\"1234c21031793998\",\"/knowledge-medium/pr-preview/pr-1931/src/utils/workspaceSnapshotStore.js\":\"cafbf2e1ad1a23e5\",\"/knowledge-medium/pr-preview/pr-1931/src/vendor/react-compiler-runtime.js\":\"c953877ad99d539e\",\"/knowledge-medium/pr-preview/pr-1931/src/vendor/react-dom-client.js\":\"7040cfbd43244e1d\",\"/knowledge-medium/pr-preview/pr-1931/src/vendor/react-dom-server-edge.js\":\"56148ba631843510\",\"/knowledge-medium/pr-preview/pr-1931/src/vendor/react-dom-server.js\":\"a04acdab161db2ac\",\"/knowledge-medium/pr-preview/pr-1931/src/vendor/react-dom-static-edge.js\":\"c2eab827da12bc6c\",\"/knowledge-medium/pr-preview/pr-1931/src/vendor/react-dom-static.js\":\"5b84592b0a7b97ec\",\"/knowledge-medium/pr-preview/pr-1931/src/vendor/react-dom-test-utils.js\":\"2f649c31fc847c3d\",\"/knowledge-medium/pr-preview/pr-1931/src/vendor/react-dom.js\":\"d66d993adaeefa2d\",\"/knowledge-medium/pr-preview/pr-1931/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1931/src/vendor/react-jsx-runtime.js\":\"d41fdeeca57db6e6\",\"/knowledge-medium/pr-preview/pr-1931/src/vendor/react.js\":\"cab37d356d83d935\",\"/knowledge-medium/pr-preview/pr-1931/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1931/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1931/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

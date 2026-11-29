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
		buildId: "fd2a63a0c419-5883e9af",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1932/\":\"afeac30933c363f4\",\"/knowledge-medium/pr-preview/pr-1932/index.html\":\"afeac30933c363f4\",\"/knowledge-medium/pr-preview/pr-1932/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1932/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1932/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1932/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1932/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1932/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1932/app.css\":\"636abd7c6bcf3d23\",\"/knowledge-medium/pr-preview/pr-1932/assets/FacadeVFS-lQ1GsgHb.js\":\"806c62be48aae8c5\",\"/knowledge-medium/pr-preview/pr-1932/assets/OPFSCoopSyncVFS-DPu-vKVS.js\":\"3b08b4b1316ccee4\",\"/knowledge-medium/pr-preview/pr-1932/assets/OPFSWriteAheadVFS-BUfJeK1W.js\":\"f890da18642aec4a\",\"/knowledge-medium/pr-preview/pr-1932/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1932/assets/wa-sqlite-Cy0A27NY.js\":\"25c30a0de7d1f189\",\"/knowledge-medium/pr-preview/pr-1932/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1932/assets/wa-sqlite-async-Db4KF7-v.js\":\"33f43a4a1e290567\",\"/knowledge-medium/pr-preview/pr-1932/assets/worker-QIWha2Ss.js\":\"28545c0976dd2a13\",\"/knowledge-medium/pr-preview/pr-1932/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1932/chunks/app-YB_2B5I-.js\":\"7bc5169a9a0f33cd\",\"/knowledge-medium/pr-preview/pr-1932/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1932/index.js\":\"cb38a451a43ee535\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1932/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1932/assets/AccessHandlePoolVFS-o6aZU4Lu.js\":\"fb3517c1178eb592\",\"/knowledge-medium/pr-preview/pr-1932/assets/IDBBatchAtomicVFS-DM5fkXBI.js\":\"6a8567b3e1297e23\",\"/knowledge-medium/pr-preview/pr-1932/assets/MemoryVFS-B2U_-x4J.js\":\"8314715cc2afcb6f\",\"/knowledge-medium/pr-preview/pr-1932/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1932/assets/mc-wa-sqlite-DcOmIqp4.js\":\"3cdbaa77068e4be8\",\"/knowledge-medium/pr-preview/pr-1932/assets/mc-wa-sqlite-async-0WBsQeYt.js\":\"68818e8e1f51d97b\",\"/knowledge-medium/pr-preview/pr-1932/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1932/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1932/chunks/AccessHandlePoolVFS-CbOD4SeJ.js\":\"90619c22cc2964b5\",\"/knowledge-medium/pr-preview/pr-1932/chunks/FacadeVFS-63V8xfww.js\":\"7c6e001e5edffaaa\",\"/knowledge-medium/pr-preview/pr-1932/chunks/IDBBatchAtomicVFS-CbBshPSK.js\":\"684a376ab9bd0350\",\"/knowledge-medium/pr-preview/pr-1932/chunks/MemoryVFS-BYtL5h4N.js\":\"3ce1bc39c643b15e\",\"/knowledge-medium/pr-preview/pr-1932/chunks/OPFSCoopSyncVFS-DuWU_j6a.js\":\"21d951378123502c\",\"/knowledge-medium/pr-preview/pr-1932/chunks/OPFSWriteAheadVFS-C2p386Gm.js\":\"8cf386a2c6685a02\",\"/knowledge-medium/pr-preview/pr-1932/chunks/Preview-8iARx0BT.js\":\"909f432c2f0af540\",\"/knowledge-medium/pr-preview/pr-1932/chunks/babel-BHJmTJNa.js\":\"e63d95d8ac2f299c\",\"/knowledge-medium/pr-preview/pr-1932/chunks/card-CenDJq8L.js\":\"858a110639a4b704\",\"/knowledge-medium/pr-preview/pr-1932/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1932/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1932/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1932/chunks/dist-Dfbv_wJl.js\":\"758c0bbbb9fcc468\",\"/knowledge-medium/pr-preview/pr-1932/chunks/freezeExtensionImports-B04V93BM.js\":\"aafa53ba7f01bdcf\",\"/knowledge-medium/pr-preview/pr-1932/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1932/chunks/lib-sLsWaEIT.js\":\"54ea87940a765649\",\"/knowledge-medium/pr-preview/pr-1932/chunks/mc-wa-sqlite-Bnu9ZGhq.js\":\"c2812c8141376ec6\",\"/knowledge-medium/pr-preview/pr-1932/chunks/mc-wa-sqlite-async-BoxRkgjx.js\":\"045a41085220ace9\",\"/knowledge-medium/pr-preview/pr-1932/chunks/react-9-GnISTN.js\":\"bac6652fa331dacf\",\"/knowledge-medium/pr-preview/pr-1932/chunks/react-AFUc7p0A.js\":\"c1009c07e9cbac0c\",\"/knowledge-medium/pr-preview/pr-1932/chunks/react-Bj6_Samx.js\":\"b46aeb4f4969e8fd\",\"/knowledge-medium/pr-preview/pr-1932/chunks/react-C2KOTGqO.js\":\"515add05f33d92bd\",\"/knowledge-medium/pr-preview/pr-1932/chunks/react-CLzxB1n9.js\":\"29d9d65ee30300fe\",\"/knowledge-medium/pr-preview/pr-1932/chunks/react-DjM6MwB_.js\":\"4f90a30f7d2dab08\",\"/knowledge-medium/pr-preview/pr-1932/chunks/react-Drw4HY0-.js\":\"3161d846273cd009\",\"/knowledge-medium/pr-preview/pr-1932/chunks/react-dom-server-legacy.browser.production-CHQ-Jrbf.js\":\"aa43232d17b02d93\",\"/knowledge-medium/pr-preview/pr-1932/chunks/react-dom-server.browser.production-ynj8URVt.js\":\"cedc55f8cbd0b960\",\"/knowledge-medium/pr-preview/pr-1932/chunks/react-dom-server.edge.production-DP6Aghhx.js\":\"11846e08b68d216a\",\"/knowledge-medium/pr-preview/pr-1932/chunks/react-jpx_l6Bk.js\":\"2291efe38cf6ecf0\",\"/knowledge-medium/pr-preview/pr-1932/chunks/server.browser-c_k6qGqJ.js\":\"ed3b6ac2b7cf2e6f\",\"/knowledge-medium/pr-preview/pr-1932/chunks/textarea-EoOyOCtj.js\":\"19983530c99f0f33\",\"/knowledge-medium/pr-preview/pr-1932/chunks/ui-CSKm1v6E.js\":\"8885540421153191\",\"/knowledge-medium/pr-preview/pr-1932/chunks/wa-sqlite-BQiJ4igk.js\":\"ec691d0a6dcf26bf\",\"/knowledge-medium/pr-preview/pr-1932/chunks/wa-sqlite-async-yCVdQz1X.js\":\"c60c9302fec0c887\",\"/knowledge-medium/pr-preview/pr-1932/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1932/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1932/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1932/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1932/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1932/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1932/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1932/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1932/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1932/src/App.js\":\"fa99e2d89eca0386\",\"/knowledge-medium/pr-preview/pr-1932/src/appUpdate.js\":\"32eaaab7f85ceb4d\",\"/knowledge-medium/pr-preview/pr-1932/src/appVersion.js\":\"66ee15237f359241\",\"/knowledge-medium/pr-preview/pr-1932/src/bootstrap/initialLayout.js\":\"b08024e78ca74373\",\"/knowledge-medium/pr-preview/pr-1932/src/bootstrap/openWorkspaceData.js\":\"c594c476cd65ee6c\",\"/knowledge-medium/pr-preview/pr-1932/src/bootstrap/resolveWorkspace.js\":\"6c0d58e7fd676c6d\",\"/knowledge-medium/pr-preview/pr-1932/src/bootstrap/workspaceBootstrap.js\":\"b4def46fb558f0c8\",\"/knowledge-medium/pr-preview/pr-1932/src/components/BlockComponent.js\":\"07c34330d71fcdec\",\"/knowledge-medium/pr-preview/pr-1932/src/components/BlockCrumbs.js\":\"9c06efb010d18623\",\"/knowledge-medium/pr-preview/pr-1932/src/components/BlockEditor.js\":\"117bfd26f588ae32\",\"/knowledge-medium/pr-preview/pr-1932/src/components/BlockLoadingPlaceholder.js\":\"e13ea0476851adaa\",\"/knowledge-medium/pr-preview/pr-1932/src/components/BlockProperties.js\":\"98fc448df163d24c\",\"/knowledge-medium/pr-preview/pr-1932/src/components/BlockSearchPicker.js\":\"703c32c4dee97780\",\"/knowledge-medium/pr-preview/pr-1932/src/components/ConfirmBulkDeleteDialog.js\":\"e87abee868592415\",\"/knowledge-medium/pr-preview/pr-1932/src/components/DividerHandle.js\":\"5dc6f5fc898ac211\",\"/knowledge-medium/pr-preview/pr-1932/src/components/DraftEditor.js\":\"db410687e29f6b63\",\"/knowledge-medium/pr-preview/pr-1932/src/components/GutterPill.js\":\"8227782ed3226980\",\"/knowledge-medium/pr-preview/pr-1932/src/components/Header.js\":\"aed2d01c2345584c\",\"/knowledge-medium/pr-preview/pr-1932/src/components/LazyBlockComponent.js\":\"ad2ac8848a063baa\",\"/knowledge-medium/pr-preview/pr-1932/src/components/Login.js\":\"4bb1f1ebd1b1f57a\",\"/knowledge-medium/pr-preview/pr-1932/src/components/ZoomableSurface.js\":\"3bc97b19c1201121\",\"/knowledge-medium/pr-preview/pr-1932/src/components/editModeKeepalive.js\":\"c078145a2e8dc886\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyDisplay/PropertyDisplayScope.js\":\"be91ebd32c9a2acb\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"c004fd065f108a5c\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyEditors/RefPropertyEditor.js\":\"12e670fb6d1f7a22\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyEditors/RefTargetTypePicker.js\":\"23539f993fe69299\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyEditors/SelectPropertyEditor.js\":\"ea79adf876fe742f\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyEditors/TypesPropertyEditor.js\":\"1aaaaf06eb7c193b\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyEditors/defaults.js\":\"fe3bb710ee518f7e\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyEditors/kernelValuePresets.js\":\"511a2fcf26fea6dd\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyEditors/selectablePresets.js\":\"7ff43e77c5034aa0\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyEditors/typesPropertyUi.js\":\"9829a3ff57cc6d83\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyPanel/AddPropertyForm.js\":\"1517c98be5dfc27e\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyPanel/PropertyPicker.js\":\"501ff0797956a265\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyPanel/PropertyRow.js\":\"3a2c8965d41428a8\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyPanel/Rows.js\":\"1475e8ef9b23cad7\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyPanel/actions.js\":\"081a7e85f3d49069\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyPanel/declarationOnly.js\":\"4da951b6e7d1ae47\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyPanel/layout.js\":\"ff974a4778713ff4\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyPanel/model.js\":\"71b0383776b73562\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyPanel/shapeUi.js\":\"21d3248500747f28\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyPanel/shapes.js\":\"823df549f7084998\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyPanel/usePropertyEditingActivation.js\":\"752b16c43f2a4e91\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyPanel/visibility.js\":\"3bf3094b04893505\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyPanelSections.js\":\"ac53ea14d5c5c750\",\"/knowledge-medium/pr-preview/pr-1932/src/components/references/BlockEmbed.js\":\"6442942bbbacda83\",\"/knowledge-medium/pr-preview/pr-1932/src/components/references/BlockLink.js\":\"bdec2ac914c081a3\",\"/knowledge-medium/pr-preview/pr-1932/src/components/references/BlockRef.js\":\"2ccc2136db41710e\",\"/knowledge-medium/pr-preview/pr-1932/src/components/references/CompactReferenceLink.js\":\"d34de4805dee9ac6\",\"/knowledge-medium/pr-preview/pr-1932/src/components/references/ReferenceLink.js\":\"f2035b3203ffd3b6\",\"/knowledge-medium/pr-preview/pr-1932/src/components/references/cycleGuard.js\":\"e2d052e2e2bea1ab\",\"/knowledge-medium/pr-preview/pr-1932/src/components/references/cycleGuardContext.js\":\"087653fdca021613\",\"/knowledge-medium/pr-preview/pr-1932/src/components/references/linkInteraction.js\":\"14253ef7e905b2a7\",\"/knowledge-medium/pr-preview/pr-1932/src/components/references/referenceLayout.js\":\"21bffdff7d0ee179\",\"/knowledge-medium/pr-preview/pr-1932/src/components/references/useBlockRefAncestors.js\":\"88d4c836b62b5522\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/BlockGutter.js\":\"a3e8a02d56259a91\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/BlockInfoDialog.js\":\"07c54432275ad1dd\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/BlockReadText.js\":\"adc1f3169303d0e5\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/BlockTypeBlockRenderer.js\":\"114f39699cdeade9\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/BulletHoverCard.js\":\"ae853467736c0416\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/CodeMirrorContentRenderer.js\":\"d92b7d290ce2e1c6\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"5995809027f4de96\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/ColumnResizeHandles.js\":\"8dadd5b58dd4da92\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"22624f748205a15e\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/DefaultBlockRenderer.js\":\"f5f87dba39002a07\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/LayoutRenderer.js\":\"09ec482a27e07ee0\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/MarkdownContentRenderer.js\":\"590ec3a6dc8b6aae\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/MissingDataRenderer.js\":\"15c05b2cae4b6dec\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/PanelRenderer.js\":\"a77cc0c0cbb98eaa\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/PropertySchemaBlockRenderer.js\":\"7d459ea685c6faa6\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/TopLevelRenderer.js\":\"03f77105ab483536\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/blockGutterMode.js\":\"91f145713efccc23\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/blockTitleText.js\":\"4b1754d08d66a748\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/fieldCreationKeydown.js\":\"863b85bc09a11fa2\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/layoutRootContext.js\":\"646401f3083162a2\",\"/knowledge-medium/pr-preview/pr-1932/src/components/typeChip/TypeChip.js\":\"6fe88f7891149e92\",\"/knowledge-medium/pr-preview/pr-1932/src/components/typeChip/chipStyle.js\":\"f965ea4b19c81f24\",\"/knowledge-medium/pr-preview/pr-1932/src/components/ui/anchored-floating.js\":\"e4bdc6279687da4f\",\"/knowledge-medium/pr-preview/pr-1932/src/components/ui/button.js\":\"e18e150377da7012\",\"/knowledge-medium/pr-preview/pr-1932/src/components/ui/card.js\":\"8dea7c9c454b46aa\",\"/knowledge-medium/pr-preview/pr-1932/src/components/ui/checkbox.js\":\"ebb95ab3a0a27de4\",\"/knowledge-medium/pr-preview/pr-1932/src/components/ui/collapsible.js\":\"ab62c5de3df838c6\",\"/knowledge-medium/pr-preview/pr-1932/src/components/ui/command.js\":\"d312458cc1eb5862\",\"/knowledge-medium/pr-preview/pr-1932/src/components/ui/context-menu.js\":\"8a21d0d6073fac9f\",\"/knowledge-medium/pr-preview/pr-1932/src/components/ui/dialog.js\":\"6554d6e1da43ef37\",\"/knowledge-medium/pr-preview/pr-1932/src/components/ui/dropdown-menu.js\":\"509edaaa194cba81\",\"/knowledge-medium/pr-preview/pr-1932/src/components/ui/floating-listbox.js\":\"d48febbd2c87c4e8\",\"/knowledge-medium/pr-preview/pr-1932/src/components/ui/index.js\":\"9c0d66eae2914a46\",\"/knowledge-medium/pr-preview/pr-1932/src/components/ui/input.js\":\"31b2e60e2e80e261\",\"/knowledge-medium/pr-preview/pr-1932/src/components/ui/kbd.js\":\"e6803653e5369d30\",\"/knowledge-medium/pr-preview/pr-1932/src/components/ui/label.js\":\"c1bf1a21cad856d5\",\"/knowledge-medium/pr-preview/pr-1932/src/components/ui/textarea.js\":\"b58db34199ba24a9\",\"/knowledge-medium/pr-preview/pr-1932/src/components/useEditModeYieldKeepalive.js\":\"4b54f26803d691d2\",\"/knowledge-medium/pr-preview/pr-1932/src/components/util/BootFallback.js\":\"dd0503a379601ced\",\"/knowledge-medium/pr-preview/pr-1932/src/components/util/FocusedRowLazyMount.js\":\"e754dba7fd7631fb\",\"/knowledge-medium/pr-preview/pr-1932/src/components/util/LazyViewportMount.js\":\"67bcd98789b0dd98\",\"/knowledge-medium/pr-preview/pr-1932/src/components/util/LocalDbCorruptionFallback.js\":\"2085fa4724499b09\",\"/knowledge-medium/pr-preview/pr-1932/src/components/util/error.js\":\"5bb3f16a0d9b6083\",\"/knowledge-medium/pr-preview/pr-1932/src/components/util/lazyMountRegistry.js\":\"caf838c3c03629eb\",\"/knowledge-medium/pr-preview/pr-1932/src/components/util/suspense.js\":\"a4cff26e4b60f85c\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/CreateWorkspaceDialog.js\":\"505e76e53dcad4cc\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/PendingInvitations.js\":\"6ad2cf2ad7fc54e9\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/SyncProgress.js\":\"0e70f564179af0f1\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/UnlockProgress.js\":\"54e3bc83f5a92094\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/WorkspaceKeyGate.js\":\"b07e932ac57b5366\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/WorkspaceSettingsDialog.js\":\"0309a30f032e7a8e\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/WorkspaceSwitcher.js\":\"aa8cd9516d5291f3\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/WorkspaceSyncGate.js\":\"75fab6e87cc065ff\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/conversion/ConversionFlow.js\":\"fc091e68ca186a20\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/conversion/ConversionFlowHost.js\":\"b61f21c7fb654677\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/conversion/EncryptionSection.js\":\"15faf69aeb33fc83\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/conversion/attachmentPrompts.js\":\"235caf922a1578fd\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/conversion/bundleFolderPrompts.js\":\"28fd3f12035147b8\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/conversion/conversionFlowDeps.js\":\"af49b8acf3d74de5\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/conversion/conversionFlowStore.js\":\"f309672807273812\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/conversion/flowUi.js\":\"0c80cee086af84b8\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/conversion/useConversionRun.js\":\"f70c54a83c7eafca\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/keyUi.js\":\"abcccb9a3c6b35ad\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/useCloseOnKeyLoss.js\":\"aa25a230e795043e\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/useCloseOnServerE2ee.js\":\"8fcd23fd77381449\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/workspaceUnlocked.js\":\"37306fa6bb3aa1c7\",\"/knowledge-medium/pr-preview/pr-1932/src/context/backgroundSubtree.js\":\"018d463d711cea5a\",\"/knowledge-medium/pr-preview/pr-1932/src/context/block.js\":\"9522fcd6013b8ba9\",\"/knowledge-medium/pr-preview/pr-1932/src/context/layoutWsContext.js\":\"72c451a2e8d5343a\",\"/knowledge-medium/pr-preview/pr-1932/src/context/propertyDisplay.js\":\"b0f25f2f94791240\",\"/knowledge-medium/pr-preview/pr-1932/src/context/repo.js\":\"25898921cb7c9763\",\"/knowledge-medium/pr-preview/pr-1932/src/data/aliasClaim.js\":\"3e42e80f98a7a397\",\"/knowledge-medium/pr-preview/pr-1932/src/data/aliasSeatNamespace.js\":\"bea568e111cb9192\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/blockData.js\":\"1411fb3c58293e6e\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/blockType.js\":\"4b8a87aa4e0d39b8\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/changeScope.js\":\"855095512a70f86c\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/codecs.js\":\"6007d4220275f6e0\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/derivedData.js\":\"65299384552dc5d3\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/errors.js\":\"51c55724a463df0c\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/events.js\":\"a80b96a3b068f49a\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/handle.js\":\"5b0a392ae56b2dec\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/index.js\":\"e380774384421bd6\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/mutator.js\":\"8b8d15da01c62bbe\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/processor.js\":\"ef43b2db2011402f\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/propertySchema.js\":\"444e7527bddf6041\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/query.js\":\"223d9be192518d7d\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/sameTxProcessor.js\":\"6f395a407fd4c35e\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/schema.js\":\"5b0a392ae56b2dec\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/tx.js\":\"5b0a392ae56b2dec\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/typedBlockQuery.js\":\"5bc4bca30011d508\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/user.js\":\"4a4f325d5d4e3c61\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/valuePresetCore.js\":\"a94c1999bc273043\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/valuePresets.js\":\"be0f2e6940934e62\",\"/knowledge-medium/pr-preview/pr-1932/src/data/attachmentCleanerIOVerb.js\":\"eeed453d88d8bc5a\",\"/knowledge-medium/pr-preview/pr-1932/src/data/block.js\":\"090d26ea3a215722\",\"/knowledge-medium/pr-preview/pr-1932/src/data/blockCache.js\":\"a913835510ce1502\",\"/knowledge-medium/pr-preview/pr-1932/src/data/blockId.js\":\"575979d595333306\",\"/knowledge-medium/pr-preview/pr-1932/src/data/blockLiveness.js\":\"1a29e778750e01c3\",\"/knowledge-medium/pr-preview/pr-1932/src/data/blockMerge.js\":\"084c5af334079700\",\"/knowledge-medium/pr-preview/pr-1932/src/data/blockSchema.js\":\"9d68bf9bb1ed77c1\",\"/knowledge-medium/pr-preview/pr-1932/src/data/blockTypeLookup.js\":\"eea71bf2a94d522a\",\"/knowledge-medium/pr-preview/pr-1932/src/data/blockTypes.js\":\"55ce421f8477f3f1\",\"/knowledge-medium/pr-preview/pr-1932/src/data/childrenView.js\":\"d68884800bd98231\",\"/knowledge-medium/pr-preview/pr-1932/src/data/clientContext.js\":\"5f527175e77824f7\",\"/knowledge-medium/pr-preview/pr-1932/src/data/dbFileSiblings.js\":\"d707853a41674dc4\",\"/knowledge-medium/pr-preview/pr-1932/src/data/definitionSeeds.js\":\"b27a3fc0e9fc58cd\",\"/knowledge-medium/pr-preview/pr-1932/src/data/derivedIds.js\":\"6d3ae2093fd910de\",\"/knowledge-medium/pr-preview/pr-1932/src/data/drawnSubtree.js\":\"675df6bdcc96db79\",\"/knowledge-medium/pr-preview/pr-1932/src/data/facetBridge.js\":\"b41b0c1e9db42a92\",\"/knowledge-medium/pr-preview/pr-1932/src/data/facets.js\":\"75c700556d074e4d\",\"/knowledge-medium/pr-preview/pr-1932/src/data/globalState.js\":\"7c63b7dc825e13f8\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/aliasClaimRederiveProcessor.js\":\"d4395de58e302453\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/ancestorBatch.js\":\"f6bddc8ae891b12e\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/blockTypeTypeifyProcessor.js\":\"0a57e340bf2cc008\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/clientSchema.js\":\"a10855a9cdcbbb23\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/commitPipeline.js\":\"180c5dcc4a883757\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/devAssertions.js\":\"15b48354e9adba4a\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/firstSync.js\":\"80a01b5646c0ae46\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/freshInitialLoad.js\":\"66c42861e2ae5bc4\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/graphBackfillClaim.js\":\"c80147d3cbce865c\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/handleStore.js\":\"15e5d8f09ee51e90\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/idleMarkerJobs.js\":\"77ae12eaf145757f\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/initialDownload.js\":\"336e3feed2d44a48\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/initializeClientDatabase.js\":\"777f5c4785f4fc5a\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/jsonCanonical.js\":\"b262ee236c2f50cc\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/kernelInvalidation.js\":\"fbbe2eef6cb912d3\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/kernelProcessors.js\":\"5d2cdec1cf4fc4ae\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/kernelQueries.js\":\"99fab96afc55e812\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/mergeTypeMembershipProcessor.js\":\"293bcd5f827c6c0d\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/normalizeReferencesProcessor.js\":\"a188bce5cc7cbe7e\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/poolInstrumentation.js\":\"f74e9e5a221607d5\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/processorRunner.js\":\"bc5d2c1ef12fa186\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/propertyCellBackfill.js\":\"4ec0e318b9de2045\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/propertyChildMint.js\":\"a0cd48225f3a3284\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/propertyChildrenProcessor.js\":\"ef5309af3676904c\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/propertyDefinitionChangeProcessor.js\":\"340443bf3e2b0765\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/propertyDefinitionSynthesis.js\":\"c91365781d222abc\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/propertyKeyScan.js\":\"0b4a14543f0bb4d5\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/propertySchemaResolution.js\":\"d78391148286b5e3\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/propertyValueEdits.js\":\"8b2b434dd74a0a67\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/raiseProtocol.js\":\"07d165c640fcc36d\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/readBatch.js\":\"aefe431e15973848\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/refProjection.js\":\"89f3b21e44684a5e\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/referenceTargetLookups.js\":\"d369826baf0ce6fd\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/referenceTargetProcessor.js\":\"7dc7f7adbcdcb723\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/replayMerge.js\":\"5a81241c786a48bf\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/sqlBinds.js\":\"6513080d128de28c\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"f5450ab7166a99cb\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/syncObserver/arrivalProcessors.js\":\"7b535227966e0dd4\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/syncObserver/invalidate.js\":\"b35e472d39cb2eb7\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/syncObserver/materialize.js\":\"1a8494c048dc6a11\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/syncObserver/observer.js\":\"efa2c00fbb5dedb9\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/syncObserver/reconcile.js\":\"d449b2bcdcb9de84\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/timingMetrics.js\":\"ee549641af037c79\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/treeQueries.js\":\"a9ab7af33176b0d5\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/txEngine.js\":\"2a249b364da1db87\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/txSnapshots.js\":\"63ebe92cc34aabf6\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/typedBlockQuery.js\":\"a56e4e44d5f40774\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/undoManager.js\":\"76639041ae72a44f\",\"/knowledge-medium/pr-preview/pr-1932/src/data/invalidation.js\":\"c365e2b40ad5b19e\",\"/knowledge-medium/pr-preview/pr-1932/src/data/kernelDataExtension.js\":\"7111e8aa6220e4cf\",\"/knowledge-medium/pr-preview/pr-1932/src/data/kernelPage.js\":\"8769a8b45f27a07b\",\"/knowledge-medium/pr-preview/pr-1932/src/data/kernelValuePresetCores.js\":\"3ad00c59b17af105\",\"/knowledge-medium/pr-preview/pr-1932/src/data/localDbCorruptionSignal.js\":\"520bd4b6470b31cd\",\"/knowledge-medium/pr-preview/pr-1932/src/data/localDbStorage.js\":\"af427ac50affa4d0\",\"/knowledge-medium/pr-preview/pr-1932/src/data/localDbVfs.js\":\"d7fb75495b878c00\",\"/knowledge-medium/pr-preview/pr-1932/src/data/localSchema.js\":\"74dc0694a58b839b\",\"/knowledge-medium/pr-preview/pr-1932/src/data/maintenance.js\":\"7e7f55a08b148250\",\"/knowledge-medium/pr-preview/pr-1932/src/data/mergeProperties.js\":\"4e7b37bc7205e5c6\",\"/knowledge-medium/pr-preview/pr-1932/src/data/metricsConsoleHook.js\":\"572d4446cb888021\",\"/knowledge-medium/pr-preview/pr-1932/src/data/migrationsPage.js\":\"1830c3c765d2f25b\",\"/knowledge-medium/pr-preview/pr-1932/src/data/mutators.js\":\"a6b70ef3e128a908\",\"/knowledge-medium/pr-preview/pr-1932/src/data/orderKey.js\":\"9cb7e4d5bb6351ba\",\"/knowledge-medium/pr-preview/pr-1932/src/data/orderKeyPlacement.js\":\"a96c45cb43966798\",\"/knowledge-medium/pr-preview/pr-1932/src/data/outlineSurface.js\":\"9ee98e2a48bea96e\",\"/knowledge-medium/pr-preview/pr-1932/src/data/pendingEditorContent.js\":\"2f252083d0a01066\",\"/knowledge-medium/pr-preview/pr-1932/src/data/pendingUploadsSql.js\":\"ddb48906972f6781\",\"/knowledge-medium/pr-preview/pr-1932/src/data/pluginStateExtensions.js\":\"aecad6147646c06e\",\"/knowledge-medium/pr-preview/pr-1932/src/data/powerSyncLogger.js\":\"d6d8666938fd1624\",\"/knowledge-medium/pr-preview/pr-1932/src/data/projectorRuntime.js\":\"3f9471edc98b0f88\",\"/knowledge-medium/pr-preview/pr-1932/src/data/properties.js\":\"22eb7b80b036a030\",\"/knowledge-medium/pr-preview/pr-1932/src/data/propertiesPage.js\":\"e1cbcb3e59e8e727\",\"/knowledge-medium/pr-preview/pr-1932/src/data/propertyChildren.js\":\"e0ba19e100ccd59f\",\"/knowledge-medium/pr-preview/pr-1932/src/data/propertyDefinitionFanout.js\":\"bc73f377f759c7a6\",\"/knowledge-medium/pr-preview/pr-1932/src/data/propertyDefinitionMetadata.js\":\"f0b3f673a57b1a7e\",\"/knowledge-medium/pr-preview/pr-1932/src/data/propertyDefinitionRegistry.js\":\"42c7c6a66ccf16d0\",\"/knowledge-medium/pr-preview/pr-1932/src/data/propertyDisplayMode.js\":\"662a1a0e10c78ce9\",\"/knowledge-medium/pr-preview/pr-1932/src/data/propertyRowCreation.js\":\"8c02175567990e7a\",\"/knowledge-medium/pr-preview/pr-1932/src/data/propertySchemaCreation.js\":\"9165dbeadc7e1ba7\",\"/knowledge-medium/pr-preview/pr-1932/src/data/propertySeeds.js\":\"c11145e10b5860bd\",\"/knowledge-medium/pr-preview/pr-1932/src/data/recentsPage.js\":\"80787d612441d080\",\"/knowledge-medium/pr-preview/pr-1932/src/data/refTargetComparableProperty.js\":\"b2f43c5b8c8123bf\",\"/knowledge-medium/pr-preview/pr-1932/src/data/referenceBlock.js\":\"5375d46616916e70\",\"/knowledge-medium/pr-preview/pr-1932/src/data/rejectedUploads.js\":\"8243f4c79f31d2d6\",\"/knowledge-medium/pr-preview/pr-1932/src/data/releasePowerSyncConnection.js\":\"81743a084dfa458e\",\"/knowledge-medium/pr-preview/pr-1932/src/data/repo.js\":\"40d73555f8dc7205\",\"/knowledge-medium/pr-preview/pr-1932/src/data/repoProvider.js\":\"476aa8d79785e52b\",\"/knowledge-medium/pr-preview/pr-1932/src/data/rowProperty.js\":\"ba05d79947674a33\",\"/knowledge-medium/pr-preview/pr-1932/src/data/searchFilter.js\":\"34fbe11505c91989\",\"/knowledge-medium/pr-preview/pr-1932/src/data/seedIdentityLedger.js\":\"a192a18e77f3aed8\",\"/knowledge-medium/pr-preview/pr-1932/src/data/stateBlocks.js\":\"d04875478fcb851c\",\"/knowledge-medium/pr-preview/pr-1932/src/data/structuralEditPolicy.js\":\"083b254f5f90d1bc\",\"/knowledge-medium/pr-preview/pr-1932/src/data/structuralInsert.js\":\"5819e710ffa3c48b\",\"/knowledge-medium/pr-preview/pr-1932/src/data/subtreeDelete.js\":\"ee721ca62c5c0b0c\",\"/knowledge-medium/pr-preview/pr-1932/src/data/syncStreamLock.js\":\"ad6212867525c3a0\",\"/knowledge-medium/pr-preview/pr-1932/src/data/syncedTableSqlRecognizer.js\":\"efd6655359a8e4b1\",\"/knowledge-medium/pr-preview/pr-1932/src/data/syncedTableWriteGuard.js\":\"5a52a82e3a2fc7fc\",\"/knowledge-medium/pr-preview/pr-1932/src/data/targets.js\":\"df861442820e82b3\",\"/knowledge-medium/pr-preview/pr-1932/src/data/typeColors.js\":\"44d6e411647b3010\",\"/knowledge-medium/pr-preview/pr-1932/src/data/typeDefinitionMetadata.js\":\"d5bc6720bfd15440\",\"/knowledge-medium/pr-preview/pr-1932/src/data/typeDefinitionRegistry.js\":\"0c65ba26a95fd78f\",\"/knowledge-medium/pr-preview/pr-1932/src/data/typeExtraction.js\":\"650ed3befb5a6a7b\",\"/knowledge-medium/pr-preview/pr-1932/src/data/typeInitialValues.js\":\"a1096a26c0b36084\",\"/knowledge-medium/pr-preview/pr-1932/src/data/typePropertyGroups.js\":\"3ecad757967139e6\",\"/knowledge-medium/pr-preview/pr-1932/src/data/typeSeeds.js\":\"3e3ad4568c3f91f5\",\"/knowledge-medium/pr-preview/pr-1932/src/data/typeTagger.js\":\"be95ee0f542640a2\",\"/knowledge-medium/pr-preview/pr-1932/src/data/typedRecords.js\":\"0565523bc5f44a3f\",\"/knowledge-medium/pr-preview/pr-1932/src/data/typesPage.js\":\"f6d023a12b1e0a1c\",\"/knowledge-medium/pr-preview/pr-1932/src/data/userPrefs.js\":\"4bf3c02aa9e8a0a7\",\"/knowledge-medium/pr-preview/pr-1932/src/data/userSchemasService.js\":\"60fa02dee1d5887d\",\"/knowledge-medium/pr-preview/pr-1932/src/data/userTypesService.js\":\"2bbb54fae98850b5\",\"/knowledge-medium/pr-preview/pr-1932/src/data/valuePresetRegistry.js\":\"d859b71fe550a3dc\",\"/knowledge-medium/pr-preview/pr-1932/src/data/visibleChildren.js\":\"2204e981daf5439e\",\"/knowledge-medium/pr-preview/pr-1932/src/data/workspaceConversion.js\":\"4b5c0b17e70e88dc\",\"/knowledge-medium/pr-preview/pr-1932/src/data/workspaceFirstSync.js\":\"dba26443678b75a4\",\"/knowledge-medium/pr-preview/pr-1932/src/data/workspaceIdNamespace.js\":\"c37994497992ace2\",\"/knowledge-medium/pr-preview/pr-1932/src/data/workspaceSchema.js\":\"f554e5d332ff7b34\",\"/knowledge-medium/pr-preview/pr-1932/src/data/workspaces.js\":\"89bd95d151098423\",\"/knowledge-medium/pr-preview/pr-1932/src/data/writeAheadLog.js\":\"3d8e6b36db19a82c\",\"/knowledge-medium/pr-preview/pr-1932/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1932/src/editor/BlockPasteShellDecorator.js\":\"27e0eaa21dace061\",\"/knowledge-medium/pr-preview/pr-1932/src/editor/atTrigger.js\":\"5162909988bd9782\",\"/knowledge-medium/pr-preview/pr-1932/src/editor/autocomplete.js\":\"53640b709e674ac7\",\"/knowledge-medium/pr-preview/pr-1932/src/editor/codeMirrorExtensions.js\":\"98f5cfcc1239d2c7\",\"/knowledge-medium/pr-preview/pr-1932/src/editor/contentFlush.js\":\"47340d254caf615b\",\"/knowledge-medium/pr-preview/pr-1932/src/editor/defaultInteractions.js\":\"d2129e8c6739bc26\",\"/knowledge-medium/pr-preview/pr-1932/src/editor/editSettleSignal.js\":\"495a08a77bf54250\",\"/knowledge-medium/pr-preview/pr-1932/src/editor/insertImage.js\":\"b312412ca8eee88d\",\"/knowledge-medium/pr-preview/pr-1932/src/editor/referenceCompletionRange.js\":\"86a6483b0aba83ca\",\"/knowledge-medium/pr-preview/pr-1932/src/editor/referenceTargetTypes.js\":\"e4e7cb686e28d164\",\"/knowledge-medium/pr-preview/pr-1932/src/editor/syntaxContext.js\":\"f9ff46d83969279e\",\"/knowledge-medium/pr-preview/pr-1932/src/editor/triggerMatch.js\":\"0c0406a12f0829ac\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/AppRuntimeProvider.js\":\"e42ed8604e47009c\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/BlockFocusShellDecorator.js\":\"d2f80ea891b06cff\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/ExtensionRenderBoundary.js\":\"3dc4ed754e7e33f8\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/PanelContentRecovery.js\":\"6a942f47c97934bc\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/apiCatalog.js\":\"4108e118e433ca82\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/appRuntimeController.js\":\"7dbc591238cb0f2b\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/approveExtensionHere.js\":\"87dcf7e032d945b8\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/armedCutAppMount.js\":\"b25cde22d26b92b0\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/batchableKeyedStore.js\":\"fcb1d2039de85c55\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/blockInteraction.js\":\"66e9940160d5387e\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/blockSelectionAction.js\":\"e9b45993cf9701f4\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/buildApprovalRecord.js\":\"9139ea9c3aaf19b5\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/compileExtensionModule.js\":\"926af013ea8f58ba\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/compiledModuleCache.js\":\"d1d6f07d216e653c\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/continuousGestures.js\":\"fdb12f21fdb2969b\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/core.js\":\"d54fa8252ee6ba6d\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/defaultRenderers.js\":\"daaf54261c0ad20a\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/definitionFanoutAppMount.js\":\"00bd95df13eb9da5\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/dialogAppMount.js\":\"ea756055458cd7ac\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/dynamicExtensionSeeds.js\":\"d2246bd8d270b8c0\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/dynamicExtensions.js\":\"2de4575be6fa0a80\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/exampleExtensions.js\":\"0d1c61bffb37e62d\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/extensionApprovalStatus.js\":\"d7ff2cb8f4476612\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/extensionImportPolicy.js\":\"00bddf8530d1a148\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/extensionLoadErrorToast.js\":\"056cf6ce34495fbe\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/extensionLoadErrors.js\":\"11e67bfbc822245e\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/extensionLookup.js\":\"f123356dfae55168\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/extensionToggles.js\":\"3843a01d9728bf7e\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/extensionUtilitiesCss.js\":\"991947586bdaab40\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/kernelPageDeletionGuard.js\":\"dcc148f77681c3e2\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/liveRuntime.js\":\"64fab83c141b9da8\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/normalizeExtensionSource.js\":\"f95e6fa9485f0c61\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/openExtensionsSettings.js\":\"a669948d0ecea0c8\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/overridesCache.js\":\"7c79dc721123af66\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/pluginIds.js\":\"c6e3504885b072c6\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/processorRejectionToast.js\":\"caa85becec75faf7\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/runtimeActions.js\":\"a6e1a6eb42a80ed3\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/runtimeContext.js\":\"ca18c25843377741\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/staticAppExtensions.js\":\"0506494e509ceede\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/staticDataExtensions.js\":\"3ef2aa4d2572956a\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/toastAppMount.js\":\"f55292bf037bfc50\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/transpileExtension.js\":\"a8789a8e4ae9b23c\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/useOverrides.js\":\"ab0f3f566755dddc\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/useShortcutSurfaceActivations.js\":\"571cf0135e516fd5\",\"/knowledge-medium/pr-preview/pr-1932/src/facets/discoverToggleTree.js\":\"147c5e6fa9d9fc10\",\"/knowledge-medium/pr-preview/pr-1932/src/facets/facet.js\":\"65a4d6eeae1a5f14\",\"/knowledge-medium/pr-preview/pr-1932/src/facets/resolveAppRuntime.js\":\"f62a94fa293d90b7\",\"/knowledge-medium/pr-preview/pr-1932/src/facets/runtimeEvents.js\":\"02dcb7430fd239a7\",\"/knowledge-medium/pr-preview/pr-1932/src/facets/togglable.js\":\"c3319529b6d79cb1\",\"/knowledge-medium/pr-preview/pr-1932/src/facets/variantFacet.js\":\"1810d560ef445004\",\"/knowledge-medium/pr-preview/pr-1932/src/facets/verbFacet.js\":\"d78782e869587c89\",\"/knowledge-medium/pr-preview/pr-1932/src/hooks/block.js\":\"11d06e25ff6eaab1\",\"/knowledge-medium/pr-preview/pr-1932/src/hooks/focusedChild.js\":\"9096695938f00fa3\",\"/knowledge-medium/pr-preview/pr-1932/src/hooks/propertySchemas.js\":\"f5ef8d9a1d0aaa6e\",\"/knowledge-medium/pr-preview/pr-1932/src/hooks/typeRegistry.js\":\"cad7c8fa634acda5\",\"/knowledge-medium/pr-preview/pr-1932/src/hooks/useAncestorCrumbs.js\":\"86dcc0af7fc353c9\",\"/knowledge-medium/pr-preview/pr-1932/src/hooks/useAutocompleteListbox.js\":\"6e298d74c71fc63c\",\"/knowledge-medium/pr-preview/pr-1932/src/hooks/useDebouncedSearch.js\":\"0f9be655f1e1500b\",\"/knowledge-medium/pr-preview/pr-1932/src/hooks/useDebouncedValue.js\":\"5e4ad58752c1bf46\",\"/knowledge-medium/pr-preview/pr-1932/src/hooks/useFacetValue.js\":\"c5a89a513671bfe4\",\"/knowledge-medium/pr-preview/pr-1932/src/hooks/useIsFocalRender.js\":\"64ba569a9610a568\",\"/knowledge-medium/pr-preview/pr-1932/src/hooks/useIsReadOnly.js\":\"5dce4911bfe7588b\",\"/knowledge-medium/pr-preview/pr-1932/src/hooks/useMaterializeBacklog.js\":\"c3eae59771105601\",\"/knowledge-medium/pr-preview/pr-1932/src/hooks/useMinuteClock.js\":\"71c7de2405b2cce2\",\"/knowledge-medium/pr-preview/pr-1932/src/hooks/usePanelLayoutProjection.js\":\"a4b060fff101c356\",\"/knowledge-medium/pr-preview/pr-1932/src/hooks/usePendingInvitations.js\":\"6b47640187d340aa\",\"/knowledge-medium/pr-preview/pr-1932/src/hooks/useRendererRegistry.js\":\"481b93a0c6a80e85\",\"/knowledge-medium/pr-preview/pr-1932/src/hooks/useRetainedFieldRows.js\":\"d113ddcef86c0d26\",\"/knowledge-medium/pr-preview/pr-1932/src/hooks/useWorkspaces.js\":\"8f6ae745119fdc44\",\"/knowledge-medium/pr-preview/pr-1932/src/lib/utils.js\":\"c9157d226b1a5728\",\"/knowledge-medium/pr-preview/pr-1932/src/main.js\":\"8f3edb290a0274a5\",\"/knowledge-medium/pr-preview/pr-1932/src/markdown/MarkdownImage.js\":\"f60400fbd2ab3bd1\",\"/knowledge-medium/pr-preview/pr-1932/src/markdown/blockSeparators.js\":\"8802e6f39f455713\",\"/knowledge-medium/pr-preview/pr-1932/src/markdown/context.js\":\"239ec1ab8c409a3a\",\"/knowledge-medium/pr-preview/pr-1932/src/markdown/defaultMarkdownExtension.js\":\"ff4e60592a3c18b5\",\"/knowledge-medium/pr-preview/pr-1932/src/markdown/extensions.js\":\"5b54f35eef7ee279\",\"/knowledge-medium/pr-preview/pr-1932/src/markdown/renderMarkdownHtml.js\":\"685402a2836507ef\",\"/knowledge-medium/pr-preview/pr-1932/src/minimal-editor.js\":\"8d67a3f1b6eef76f\",\"/knowledge-medium/pr-preview/pr-1932/src/paste/armedCut.js\":\"20d4917dd1e4e53c\",\"/knowledge-medium/pr-preview/pr-1932/src/paste/captureMediaVerb.js\":\"ded3f7853344cb41\",\"/knowledge-medium/pr-preview/pr-1932/src/paste/clipboard.js\":\"8544177f0214d45f\",\"/knowledge-medium/pr-preview/pr-1932/src/paste/decision.js\":\"e1ed6a5d0a86d529\",\"/knowledge-medium/pr-preview/pr-1932/src/paste/operations.js\":\"691d9b8a5b7236db\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/account-header/AccountHeaderItem.js\":\"1f1a5f5dc54ea3a9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/account-header/index.js\":\"85eb8aea4362a6a4\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"81abfcccc30298e3\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-dispatch-companion/askAgent.js\":\"cfff2370bf09c9cf\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-dispatch-companion/askedStore.js\":\"454db948ae57870d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"b4915d81de0946d5\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-dispatch-companion/chipState.js\":\"8d987cf70aacb4db\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-dispatch-companion/dataExtension.js\":\"f61e5bd9550c8e64\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-dispatch-companion/index.js\":\"8f9e8d643857d39e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"6ad921d0ef3b1c51\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-dispatch-companion/retryAgent.js\":\"af097d3716580468\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-dispatch-companion/schema.js\":\"5cf6f3ca605d994a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/AgentTokensDialog.js\":\"8d13f70a40aadd8d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/BridgePairingDialog.js\":\"e5b41f76731c5b3a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/addMedia.js\":\"85fbd90c5c572e3d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/agentViews/backlinks.js\":\"acda0de3c96d6b44\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/agentViews/block.js\":\"1fbe99106b850480\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/agentViews/context.js\":\"b1c4a7ba71c3ed5b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/agentViews/displayIds.js\":\"a38649bf7dbb5140\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/agentViews/index.js\":\"a664830baa82ddf6\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/agentViews/outline.js\":\"22b5b3b4507c6344\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/agentViews/properties.js\":\"f2ab5be8bf18a068\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/agentViews/refs.js\":\"1fc7a6c5543125c2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"7dfe6acc31eaff62\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/agentViews/search.js\":\"9fb1b351d6b38a64\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/agentViews/shared.js\":\"62a9aebd0f87f05b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"0edb95346c5aa40a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/agentViews/text.js\":\"d5c1e52922a8cd01\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/agentWrites.js\":\"b72ae28b097ac85d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/authoringCatalog.js\":\"c0d2df2a468a8090\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/blockRefTargets.js\":\"0a9f374dd6c757ab\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/bridge.js\":\"ede521e28252e7e1\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/bridgeLoop.js\":\"81aacbdbb2446413\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/changeHistory.js\":\"d766fe34f2623258\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/commands.js\":\"ebe2d307c2ddbfbc\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/commentsCommands.js\":\"10edf09aa1583495\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/dataExtension.js\":\"8d39ad17f39cc7b1\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/dataModelGuide.js\":\"318421364b0d3d03\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/dayPropertyInputs.js\":\"6e843abfc0ea0a68\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/describeRuntime.js\":\"4c2a3fc5022dd4ed\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/extensionLint.js\":\"e97bbaca28e1dfc9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/grainAudit.js\":\"5667017ecb76fea3\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/healthCommand.js\":\"d97696b1666692e5\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/index.js\":\"8df10726b9f87091\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/presetIdentity.js\":\"271ebb5c64f53516\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"ead1873558a6ddd9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/readMedia.js\":\"0d9a9eca69e142a6\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/schema.js\":\"37ad5210eeb7bd11\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/serialization.js\":\"8ed92d954ece5c71\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/targets.js\":\"c0448d832dda5151\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/tokens.js\":\"7ad42fed0eb49b4d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/watchEvents.js\":\"8a6c5044495dde07\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/workspaceGuard.js\":\"fc0664158d26207e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/writeCommands.js\":\"d613ae28b5b120c6\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/alias/AliasCollisionToast.js\":\"3504a54e494b1f9a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/alias/DuplicateNameBanner.js\":\"c2abdfbd514fcf13\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/alias/collisionMerge.js\":\"1957cb9482138c5a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/alias/dataExtension.js\":\"c348fb014ac7b25e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/alias/index.js\":\"f1bf96b326c8f9e6\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/alias/mergeCollisionAction.js\":\"4a49923a5934dd8d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/alias/pageStyling.js\":\"394da4c320d6fec3\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/alias/rejectionToast.js\":\"ff651db9b951a30c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/alias/syncProcessor.js\":\"9cd61cf0a226c0ab\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/actions.js\":\"d431a3d9df896621\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/addComment.js\":\"7d02ff1450b7b7ba\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/anchor.js\":\"e104ad80b64a199e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/anchorState.js\":\"a747af5f00b9d288\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/commentLinks.js\":\"e62cfa4f57987830\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/commentTargetPicker.js\":\"03834260a0da537c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/confirmThreadDeletion.js\":\"a7a98c0fb7ade635\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/container.js\":\"8a4c11d004b7971f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/dataExtension.js\":\"768ae7f4c765fda5\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/deleteComment.js\":\"5c2b736f95adb6f2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/highlights.js\":\"07da277ee0c4ce07\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/index.js\":\"347c6af86d54426f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/linkedCommentsPill.js\":\"ede0f07a1208910c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/margin.js\":\"45f106291a89df65\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/marginAnchorLinks.js\":\"98f6135bd3ee85f9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/marginSchema.js\":\"ebe393ef43280496\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/newComment.js\":\"bca5f17fd99f8955\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/placement.js\":\"47b14ff5340c64e6\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/queries.js\":\"26d77b5112183f30\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/quotePosition.js\":\"4b6000a8698de902\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/quotedIn.js\":\"9b51d2b0dc1b759b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/quotedRange.js\":\"72008b26395fdd64\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/rangeRefs.js\":\"cb34989200ad5940\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/readHighlights.js\":\"a962f628331b4fd9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/readSelection.js\":\"9aaaac51a2b55671\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/readSelectionUi.js\":\"9b028570c9f019d1\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/reanchor.js\":\"529036dccb569c28\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/schema.js\":\"8fa94ba4f6c45ba3\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/scope.js\":\"d8db826b55f1e647\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/scopeThreads.js\":\"bbaf63f4a6c91866\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/splitRetarget.js\":\"ceefa54d192f44c1\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/suggestionCard.js\":\"b782a99bf03a7b9f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/suggestions.js\":\"e1ec3109a289d48e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/summaries.js\":\"bea99b9427494dd8\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/summaryBatch.js\":\"32949c06bdd2ba43\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/surface.js\":\"85528efbedd629c9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/threadNavigation.js\":\"d352fb0233ff9fa5\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/threads.js\":\"85d67b3420441d63\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/ui.js\":\"ac7b87cf12ca06f6\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/uiStore.js\":\"bdc6d2767fdc4808\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/app-intents/appIntents.js\":\"19484f3a4a2908d2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/app-intents/index.js\":\"64e5fbb5b19f2ab5\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/app-update-prompt/index.js\":\"d012c3473db63a1d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/app-update-prompt/status.js\":\"25bfda328d5c120f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"afa097db01cf859d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/MediaBlockRenderer.js\":\"fd4b825d22169a0c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/MediaDownLaneReplicator.js\":\"8f77b5da80cf2cae\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/MediaUploadReconciler.js\":\"976893814e7c58ff\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/assetDownLane.js\":\"8b28c5191baaeac9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/assetResolver.js\":\"987925788205510b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/assetUpload.js\":\"fec9c3452305192c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/attachmentCleanerIO.js\":\"abb742e8a8a149f0\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/audit/supabaseAuditIO.js\":\"88728c667e63f66f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/blobStore.js\":\"206987f6dde10984\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/browserMedia.js\":\"11bc1c731ae9a3de\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/byteStore.js\":\"0f59704545dfe4ee\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/cleanerIO.js\":\"8d17e2bbe473bb38\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/cleanupAttachments.js\":\"3effecd9778f9855\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/dataExtension.js\":\"a125ead48f166437\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/downLane.js\":\"a514de062ee5b241\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/index.js\":\"6d495095953e634e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/insertImageContribution.js\":\"290f84a488dc8b9a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/laneArming.js\":\"ffb4fbf8880d5c77\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/laneLock.js\":\"001a492b64f5cbba\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/mediaBlock.js\":\"84179e40fcbd292b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/mediaCapture.js\":\"6a5a9a08215ed043\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/mediaLanes.js\":\"32d933f7f9e53c03\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/mediaViewers.js\":\"d336444af7bac07f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/mediaViewersFacet.js\":\"261ac4037ee29dcc\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/pasteCapture.js\":\"e3fa236776d21ee6\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/resolver.js\":\"990e90a52ab3d525\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/retryUploadsAction.js\":\"b885ab4cb6b65e3e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/storagePaths.js\":\"509ae0be18da8ddf\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/uploadDrain.js\":\"dd5490dcd53a945e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/uploadLaneStatus.js\":\"1d5552cf95937aa7\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/uploadReconcile.js\":\"8d93d2517015f3b4\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/uploadRecovery.js\":\"fac2ffd8556109dc\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/uploadStore.js\":\"341f803142d65b49\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/useAssetObjectUrl.js\":\"839f0f004adb1288\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"34753bac765cf09f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks-view/BacklinksViewSection.js\":\"c9103a358ee26ed7\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks-view/facet.js\":\"c3f2b420eb79389a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks-view/index.js\":\"d0cc1f1df16d1630\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks-view/prop.js\":\"3edad5ad4a731763\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/BacklinkFilters.js\":\"a150a5604423358a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"6d605fc090862ba9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/BlockEntry.js\":\"881ebda78bb7d3fb\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/LinkedReferences.js\":\"dffe67d9593209bf\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"9ed14658eceffcfa\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/dailyNoteDefaults.js\":\"4c0889107f01cbe5\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/dataExtension.js\":\"daae728f70192d69\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/edgeExclusions.js\":\"996c063f837df305\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/filterProperty.js\":\"932cc38fd6137699\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/index.js\":\"ffab8886421427de\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"cacccf9982b49fe9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/inline-counts/applies.js\":\"c1851b007210f7ab\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/inline-counts/countQuery.js\":\"f7407565b5ddc585\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/inline-counts/expansionStore.js\":\"72e825e91758d718\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/inline-counts/index.js\":\"15f2dcb6c4851d89\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"f3bf3dea928d32e9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/presentationInvalidation.js\":\"2492ea325db87759\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/propertyEditorOverride.js\":\"69e5315299621283\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/propertyFilter.js\":\"30ff9b718ca0c074\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/query.js\":\"b5c3a37ecbab02ad\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/resolveFilter.js\":\"8f94bf4e2e000d2f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/sourceBatch.js\":\"dfa0d19feb24bff5\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/sources.js\":\"0e75ce53e1bfd5d6\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/useBacklinks.js\":\"e9ecebc38982778b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"29aaa55e83edcc30\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/birthday/BirthdayCelebration.js\":\"94fb978606abca76\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/birthday/BirthdayOverlay.js\":\"71646044e3df492c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/birthday/gate.js\":\"392d35f5ae7789ee\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/birthday/index.js\":\"561b220aba14d066\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/birthday/wolfTheme.js\":\"defefe463f304274\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/block-drag/BlockDragLayer.js\":\"0fd66d84506cc346\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/block-drag/dragController.js\":\"b48da53be583a688\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/block-drag/dropTarget.js\":\"92b3b07ee83c8540\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/block-drag/index.js\":\"47f3e170a0b2dbad\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/block-drag/projection.js\":\"12e5f7141efa0396\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/block-info/BlockMetaCard.js\":\"f9e68716ae475ed7\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/block-info/index.js\":\"94f7baa4361a19c9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/block-tagging/AddTagDialog.js\":\"6003312fc7ecc010\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"922a7e446ee9359d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/block-tagging/TagNameIssueHint.js\":\"9abff8a42d3167d1\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/block-tagging/addTagAction.js\":\"588c48f4f0881c93\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/block-tagging/appendTag.js\":\"51335b7f39ac50e8\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/block-tagging/config.js\":\"b856e6f10036781c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/block-tagging/dataExtension.js\":\"19377d4f6e7263a9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/block-tagging/index.js\":\"df33485b7eea5c58\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/block-tagging/propertyEditorOverride.js\":\"fffce22017d44fbb\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/breadcrumbs/BreadcrumbList.js\":\"3f898e964d34a2cb\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"ab60fac74f61adbb\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/breadcrumbs/Breadcrumbs.js\":\"2eaac8bd2b60f489\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"db406c4262210d26\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"166476a08c35ef6f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/breadcrumbs/index.js\":\"480c073dd95842ed\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"a7cc55a01a14fe0c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/character-counter/CharacterCountItem.js\":\"5e4d94033d9e80a9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/character-counter/ProfilePropertyEditor.js\":\"c68499d41b6ca8bc\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/character-counter/actions.js\":\"6265bac1790c2c43\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/character-counter/blockType.js\":\"84f52b8f794c5a90\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/character-counter/charCount.js\":\"ee939d879d534554\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/character-counter/dataExtension.js\":\"e26acb8c982bfb84\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/character-counter/index.js\":\"032f7e18474cc263\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/character-counter/profiles.js\":\"7c11a8a3b9307437\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/character-counter/properties.js\":\"e59992a2167e50ec\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/character-counter/subtree.js\":\"ddcdbe7877389f78\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/character-counter/textCounts.js\":\"c779db81a127ed37\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/colemak-keybindings/index.js\":\"af200c5cdb965d6d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/command-palette/CommandPalette.js\":\"b86a90c033d464d6\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/command-palette/HeaderItem.js\":\"2f24ab4686e5e856\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/command-palette/context.js\":\"bf01a58c18090797\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/command-palette/index.js\":\"127f56ef61e9e272\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/command-palette/selection.js\":\"663d128c00680e6a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/command-palette/toggleStore.js\":\"1ac3e58b0eb03363\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/command-palette/useCommandPaletteActions.js\":\"aee99e8f9ebe648a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/contributors/ContributorBadges.js\":\"6a569cce1f7ca109\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/contributors/ProfilePicture.js\":\"1862c67316c12d8e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/contributors/author.js\":\"d2935770e79280f0\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/contributors/codeMirrorExtensions.js\":\"2b3b0155cf1c7866\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/contributors/dataExtension.js\":\"96fb0cfcf4512262\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/contributors/index.js\":\"2f1a46cb64946543\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/contributors/mentionAutocomplete.js\":\"f29ca3007c034e69\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/contributors/processor.js\":\"2152c1e3d6763bb1\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/contributors/profiles.js\":\"5c50a659523593fa\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/contributors/queries.js\":\"4ad0490e29363c09\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/contributors/schema.js\":\"77b849b42fcabb37\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/contributors/useCommentAuthor.js\":\"f687b21d8179f85b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"f24aa4db0b8ec924\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/cursor-follows-scroll/followOrigin.js\":\"da6ba80f4066f717\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/cursor-follows-scroll/index.js\":\"36ce6646347587e4\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"5c426733f3ade6a2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"663ca55976e96514\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/CalendarGrid.js\":\"210476201a78865a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/DailyNotePicker.js\":\"4f709ef8d53c02b3\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"42d16f790c0f9c1e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/DateNavDecorator.js\":\"59dfafaa95f51fbe\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/DateScrubOverlay.js\":\"d12a278bd561c4d2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/DayPropertyControl.js\":\"8fdcf56f1502df0d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/DayValueReferenceControl.js\":\"0b0538b1262711ea\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/HeaderItem.js\":\"051da0c666881fc3\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/ReschedulePicker.js\":\"dd8cfe359de8b8b7\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/SpreadDatesDialog.js\":\"799fbc090cd2fdaa\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/actions.js\":\"c4b7df96d6ed51fe\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/blockDateAdapter.js\":\"aee72b48a502513c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/calendar.js\":\"78c9de2d82958377\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/dailyNotes.js\":\"1328a4e827512e02\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/dataExtension.js\":\"da689b6345d3d27b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/dateScrubActions.js\":\"4f8b9845be32d72a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/dateScrubGesture.js\":\"6a2832fa0d537c47\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/dateScrubGestureActions.js\":\"32d3e4226c805892\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/dateScrubRecognizer.js\":\"012c76c55df2607b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/dayProperty.js\":\"4acdacae30166891\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"79d07cce7671b2ea\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/deletionGuard.js\":\"991de769b8661996\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/dueQuery.js\":\"0dfda5173cf7ca10\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/index.js\":\"2b6bf2f545be7b29\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/landing.js\":\"505dfa90af3cd0de\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/localSchema.js\":\"65ad92338fac269c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/referenceDateAdapter.js\":\"e0a08677f5f88263\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/rescheduleAction.js\":\"beb8c46c156507d9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/schema.js\":\"24994996db8e9bdd\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/spreadBlockDates.js\":\"842fc63f0c1f81a3\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/spreadDatesAction.js\":\"063c3901845bc855\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/today.js\":\"bb746a6d10556bad\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"8e5910d04c8b5fd0\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"ffd83308481378e2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/data-integrity/audit.js\":\"48ab4383ea44a2d5\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/data-integrity/auditAction.js\":\"a8d6abdf7e8d474c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/data-integrity/auditRanges.js\":\"221d324b51307a9b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/data-integrity/diagnosticsSource.js\":\"ca0fb84f7c604500\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/data-integrity/divergenceScan.js\":\"3100dafe3f891a3e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/data-integrity/index.js\":\"8fd89ad52eadb903\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/data-integrity/propertyChildrenChecks.js\":\"e3ee024d777ca8e3\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/data-integrity/referencesMirror.js\":\"bcfbd80db0530742\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/data-integrity/rowJson.js\":\"22fbad916de9e7d3\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/data-integrity/schedule.js\":\"85442a722737f15b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/data-integrity/store.js\":\"589a33cfafddeb1f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/db-maintenance/action.js\":\"e4bb6d7af9463c07\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/db-maintenance/index.js\":\"026184c89c63a38b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/db-maintenance/plugin.js\":\"69cfb54ee1184175\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"02305dc855b7b9d4\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/db-mirror/actions.js\":\"cb8709aeb9e60ac6\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/db-mirror/changeMarker.js\":\"61e6fcee7a63399a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/db-mirror/diagnostics.js\":\"278214ab00ead245\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/db-mirror/fileSystemAccess.js\":\"41ab3fa611c52a5c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/db-mirror/filenames.js\":\"fd9cad5b416bd7b7\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/db-mirror/index.js\":\"3ceb7332b08a066b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/db-mirror/mirror.js\":\"7dd858d592d83245\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/db-mirror/runLock.js\":\"7e453b1cbdb88140\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/db-mirror/runtimeHealth.js\":\"b20b94bdbeb63cdb\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/db-mirror/schedule.js\":\"06ae14888d7d043d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/db-mirror/store.js\":\"53586b7290e17ec5\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/default-themes/index.js\":\"1ae9c0c9b4f834a1\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/default-themes/themes.js\":\"c411978590f0ff8f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/diagnostics/facet.js\":\"6199a431571d67e9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/diagnostics/useDiagnostics.js\":\"11f80febc14d7d18\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/extension-prompts/dismissals.js\":\"b8bc2ea3ea7d05f4\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/extension-prompts/index.js\":\"72b3801ed9007f87\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/extension-prompts/status.js\":\"9c7d9e8362bb80ec\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/extension-prompts/store.js\":\"b06f9288dd9ca164\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"9990f9985ab86893\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/extensions-settings/ExtensionsSettings.js\":\"1ae8e7b48bfa1b9d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/extensions-settings/actions.js\":\"6bcb00395e667eba\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/extensions-settings/config.js\":\"0a24c73803c30216\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/extensions-settings/dataExtension.js\":\"137977535083b2bd\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/extensions-settings/effect.js\":\"6e42a8b11a611005\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/extensions-settings/index.js\":\"fb8c0a133fd81433\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/extensions-settings/propertyEditorOverride.js\":\"923b00877b0e2581\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/extensions-settings/useToggleTree.js\":\"ff80bf41205a7594\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/extract-type/ExtractTypeDialog.js\":\"d438a17a74176fce\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"7492858b57433f79\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/extract-type/PropertyShapePicker.js\":\"4757d8f386734720\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/extract-type/action.js\":\"3a521b693696aa7b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/extract-type/index.js\":\"9941815d3cc229f2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/find-replace/FindReplaceDialog.js\":\"e4b6fe40dce89f6b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/find-replace/HeaderItem.js\":\"4a098a2e7b00b650\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/find-replace/dataExtension.js\":\"31728645745ebaef\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/find-replace/index.js\":\"1408aa13be08baad\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/find-replace/search.js\":\"62d4e0edd5bbd3ac\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/find-replace/toggleStore.js\":\"dab14dfe83cfd353\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/LocationPropertyEditor.js\":\"6115276b3ef7290c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/MapView.js\":\"508dd342c94bb50b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/blockTypes.js\":\"a17173a5bd2490ef\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/codeMirrorExtensions.js\":\"dd64d56a94795fd9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/createOrFindPlace.js\":\"ab75dfa57fd6ea0a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/currentLocation.js\":\"5373ecf1a7675e8c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/dataExtension.js\":\"f66a87ebb407bd04\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/geoContentDecorator.js\":\"7f31e8d0f16ccf03\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/googlePlacesClient.js\":\"0273f6672ef4bfb2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/index.js\":\"539b37808edd37cc\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/locationsPage.js\":\"b1f30d678e44b1f5\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/mapViewport.js\":\"bf6fdcdf4f38f8bb\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/pickCurrentLocation.js\":\"8fa734c85f1e64b2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/placeAutocomplete.js\":\"1531df81e2831701\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/placeNameCollision.js\":\"35a9f13d77e3c30a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/properties.js\":\"a2a6ecabf1665216\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/propertyEditorOverrides.js\":\"f968a49a1886af40\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/query.js\":\"4be38d8040c131aa\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/usePlaceSearch.js\":\"f1ac27277b9499cb\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"b0c8eb34b7479cd9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"b47b9750dc7f8249\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"1e9b7f6743e86622\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/grouped-backlinks/config.js\":\"829061e9a0a5cd5b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/grouped-backlinks/dataExtension.js\":\"85f73c6869a8856e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/grouped-backlinks/facet.js\":\"cf28c0596d7f2928\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/grouped-backlinks/grouping.js\":\"0ce7277b34a3b1b5\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/grouped-backlinks/index.js\":\"fcebaebb7812c391\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"0be1c7be3bc46399\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/grouped-backlinks/query.js\":\"967775101b3c070e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/grouped-backlinks/resolveConfig.js\":\"33329975b5f04deb\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"46af8432adeba5bc\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"c345490d11b713e9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/html-document/HtmlDocumentContent.js\":\"8777b88f1389e154\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/html-document/HtmlFrame.js\":\"f17177e96fcf1535\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/html-document/actions.js\":\"3be524768a211102\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/html-document/blockType.js\":\"91b1648317e4651b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/html-document/confirmRunScripts.js\":\"09efbae9ddb0c72a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/html-document/dataExtension.js\":\"47050520d2a3581b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/html-document/frameAnnotations.js\":\"9a51b09b5736e9cf\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/html-document/frameDocument.js\":\"f582deacb2c7919f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/html-document/frameTheme.js\":\"b969528b294d820e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/html-document/index.js\":\"4763c0a210cb884b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/html-document/scriptConsent.js\":\"998948a63039d5e7\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/html-document/sourceMap.js\":\"0bedbb8c2ead9122\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/html-document/useDocumentScripts.js\":\"34abf1d745f774d9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/interaction-metrics/index.js\":\"7f49946d67498188\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/interaction-metrics/record.js\":\"1c96d256aaca9977\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/interaction-metrics/recordStore.js\":\"5571979d23e7366b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/interaction-metrics/responsiveness.js\":\"ae76b7f8ab3f07f6\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/interaction-metrics/schedule.js\":\"b5cca60890ad1f99\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/interaction-metrics/sessionContext.js\":\"f6d45065b2e3fb9d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"3d6fea9454265bf2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"f380534c09dbcfdd\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/keybindings-settings/actions.js\":\"458407922a5336f1\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/keybindings-settings/config.js\":\"57440eeaee418456\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/keybindings-settings/dataExtension.js\":\"d13c5610ef67910b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/keybindings-settings/effect.js\":\"ed67932067690a28\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/keybindings-settings/index.js\":\"c520662961f8584b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/keybindings-settings/keyCapture.js\":\"c3be2f95e50fa1d3\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/keybindings-settings/overrideStore.js\":\"307e444df0f11cce\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"0271b5ff4946eaf4\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/left-sidebar/HeaderItem.js\":\"631a1cd788d97021\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/left-sidebar/LeftSidebar.js\":\"d7a1dadf1ffb5fd3\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/left-sidebar/actions.js\":\"5b505aed940effaf\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/left-sidebar/facet.js\":\"2c7438000f33930f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/left-sidebar/index.js\":\"1a9b23989473d230\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/left-sidebar/shortcuts.js\":\"ffa7aae392d750e6\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/left-sidebar/toggleStore.js\":\"4fc42becc2cfef4a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/merge-blocks/MergePicker.js\":\"02b5b8f5bffc046f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/merge-blocks/index.js\":\"db715d45b22fd914\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/merge-blocks/mergeAction.js\":\"d497e7509265da63\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/merge-blocks/strategy.js\":\"c1378f6b66bdf9e4\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/mobile-bottom-nav/Button.js\":\"a503fcaf33b30809\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"333137ba5c5527c6\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/mobile-bottom-nav/defaultItems.js\":\"b3c6ae7cb7bea8b8\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/mobile-bottom-nav/facet.js\":\"623d2ec2bbe1c773\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/mobile-bottom-nav/index.js\":\"f149915f646a3fd5\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"0c8e52e84d98fc09\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/mobile-keyboard-toolbar/actions.js\":\"55e88693881dacff\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"bf320883f612e2b5\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/mobile-keyboard-toolbar/facet.js\":\"c4c88930e6d6174e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/mobile-keyboard-toolbar/index.js\":\"f45b0abd388110d2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/move-blocks/MoveDestinationPicker.js\":\"9aace6e6b5d8b851\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/move-blocks/blockSubtreeMembership.js\":\"3434a2b86c5e1bde\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/move-blocks/contextMenuItem.js\":\"81d017ffc9f2508f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/move-blocks/index.js\":\"d25e292ee29961fe\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/move-blocks/moveAction.js\":\"ba606b0cd3aef967\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/move-blocks/moveBlocks.js\":\"2fd7a044a1a28ec8\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/move-blocks/selectionAfterMove.js\":\"b20df35252d48bcf\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/onboarding/TutorialBanner.js\":\"4c42aac025f5cae1\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/onboarding/action.js\":\"60f6f1e764befbcf\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/onboarding/bannerDismissal.js\":\"96018f55cc98c708\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/onboarding/documents/cheatSheet.js\":\"41b96e1ba4af568c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/onboarding/index.js\":\"12adb6bb58a055b2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/onboarding/keys.js\":\"a6d69508cbbe7309\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/onboarding/landing.js\":\"f9894558ebf4f480\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/onboarding/outline.js\":\"0adde40185f2d624\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/onboarding/seed.js\":\"19932a475da27366\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/perf-monitor/PerfTrendDialog.js\":\"b54783641143532b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/perf-monitor/analyze.js\":\"1cb6f1eeb4c79742\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/perf-monitor/diagnosticsSource.js\":\"76c3c74bfb5ecf52\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/perf-monitor/index.js\":\"ad7f237b54b5a7c1\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/perf-monitor/load.js\":\"6820510835fd03aa\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/perf-monitor/monitorRun.js\":\"6ab889001ccd714c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/perf-monitor/schedule.js\":\"2649110cb4717451\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/perf-monitor/series.js\":\"9e5c0fbafd45bdca\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/perf-monitor/store.js\":\"856938ce65e71858\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/perf-monitor/trendAction.js\":\"d070a6297f96016a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/perf-monitor/verdict.js\":\"3f728bb2e87f5ab5\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/plain-outliner/clickToEditAction.js\":\"f4e21cf3c40153d2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/plain-outliner/index.js\":\"5250bf48e855a897\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/plain-outliner/interactions.js\":\"fa53f1cef91f8900\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"bfde367fc47f3dbd\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/properties-migration/MigrationGate.js\":\"dc5f20e149ea2c9b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/properties-migration/MigrationGateDialog.js\":\"b83b8e3eefa029ef\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/properties-migration/action.js\":\"39f95c6707fa5c58\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/properties-migration/index.js\":\"f89f8530e7a57c56\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/properties-migration/localRunMessage.js\":\"2b1fc3de42d641fc\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/properties-migration/plugin.js\":\"5f36aad1270a4762\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/properties-migration/progressReport.js\":\"62a93f2eaee4dab5\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/properties-migration/sweepProgress.js\":\"868cb7b792f89e4e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/property-rows/FieldRowRenderer.js\":\"8c4e8340de60a440\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/property-rows/ValueRowRenderer.js\":\"b5911bf85d93d12c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/property-rows/actions.js\":\"edaeaf01ba93b800\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/property-rows/autocomplete.js\":\"06819a66ea532d7f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/property-rows/fieldRow.js\":\"de006aaccc4aa12e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/property-rows/index.js\":\"c80b2e15fe8946ed\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/property-rows/referenceWarning.js\":\"6f80386016fe8f16\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/property-rows/valueAutocomplete.js\":\"af8756e311172fbd\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/property-rows/valueSchema.js\":\"cbf99eb0bad0daad\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/quick-find/HeaderItem.js\":\"b3b956d1658cc616\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/quick-find/QuickFind.js\":\"f2b56614787eddf5\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/quick-find/index.js\":\"0f18335dedee7542\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/quick-find/recents.js\":\"38f65fcf33ff2114\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/quick-find/resultItems.js\":\"f9067b00ea89dc54\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/quick-find/selection.js\":\"e85bcccb1060b64d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/quick-find/toggleStore.js\":\"bca655eec93ae2a9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/recents/HeaderItem.js\":\"623b54900e7a8abd\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/recents/RecentsPageBlockRenderer.js\":\"03d46e6511274ef6\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/recents/grouping.js\":\"5f7a8b63bccb7582\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/recents/index.js\":\"716b64e42b009cc0\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/recents/target.js\":\"548be007af1aa582\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/codeMirrorExtensions.js\":\"5b9099cee46ff469\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/contentPrefill.js\":\"ff5a30595136bf20\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/dataExtension.js\":\"ff12299a1e3b36b2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/index.js\":\"5bb43c36ed8c0ea2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"c4bc46b3633ae281\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/invalidation.js\":\"9f4888b753c61c76\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/localSchema.js\":\"364780498355bf89\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/markdown/blockrefs/index.js\":\"6f203d41d5a2a755\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"b5451b7397ec174f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/markdown/index.js\":\"37a0b0cc365eebbb\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/markdown/referenceNode.js\":\"57097e198d724590\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/markdown/remark-reference-occurrences.js\":\"59df395e90522cd9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"fb68bd7e5af184da\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/markdown/wikilinks/index.js\":\"4b239bcebf732b44\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"a030389e331c2203\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"aa3fcfa6c93f9529\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/mergeRetargetProcessor.js\":\"71ef785e0d603779\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/parseFence.js\":\"fd55cde1088ff093\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/referenceParser.js\":\"86480d173713e255\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/referenceProjection.js\":\"63992f280d89d547\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/referencesProcessor.js\":\"08ca267848f6e3a2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/renameProcessor.js\":\"0c3fa35c7d93b9bc\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/spanReplacement.js\":\"56eb333bd8badf24\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/rich-paste/htmlToOutline.js\":\"bf21d94b71cfe74b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/rich-paste/index.js\":\"0d332ded8e6bd9f5\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/rich-paste/normalizeClipboardDom.js\":\"3d784cec800c0630\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/rich-paste/pasteDecision.js\":\"c77bafe3974761e2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/action.js\":\"60c7ade3201ec3f8\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/blockIds.js\":\"187e84b672ca88b8\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/content.js\":\"1c18c1435df66dd3\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/effect.js\":\"eab6d387a2cfd265\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/ids.js\":\"a0919793fca40891\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/import.js\":\"dc58456b8259cb62\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/index.js\":\"d5828d823895b920\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/plan.js\":\"ed902fae76df3d83\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/plugin.js\":\"538bc4718c884000\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/promotion.js\":\"e292f9e2ae3c9844\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/properties.js\":\"17daecba3e79bc24\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/references.js\":\"10f522007b1ded7d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/report.js\":\"7a63bf5548b389bf\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/roamMemo.js\":\"4628763e8d6daedf\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/runtime.js\":\"6d95732b02018a46\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/schemaReconciliation.js\":\"7d8aec64dc7b9ff6\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/srsMarkers.js\":\"3e4de2ab2d8c42e0\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/todo.js\":\"56a228024017d1de\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/typeCandidates.js\":\"906c01f84d69df0b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/types.js\":\"c2d3167adff6b713\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/search-health/index.js\":\"0b3aa5a851334ef2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/search-health/store.js\":\"0d42d1cf4c9a97d3\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/shortcut-help/HeaderItem.js\":\"a14ced722d178037\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"d73f49b4446023ab\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/shortcut-help/index.js\":\"a770bce7f85a203e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/shortcut-help/model.js\":\"56df69f0c97b5ca2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/shortcut-help/toggleStore.js\":\"dc1e2ae8704e60ad\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/shortcut-help/useKeyInspector.js\":\"4224535c5744e8b1\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"6005add8ea16f1a6\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/spatial-navigation/ShellDecorator.js\":\"bd33d2b8bf564d24\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/spatial-navigation/actions.js\":\"44b9b8ccacf52b78\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/spatial-navigation/exclusionsFacet.js\":\"088165a5c8691bb6\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/spatial-navigation/index.js\":\"5c90173933d5e39e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/spatial-navigation/shell.js\":\"c433b74db619c866\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/spatial-navigation/surface.js\":\"1d1afde14f5998da\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/spatial-navigation/walker.js\":\"3d0f26ccc2c788cd\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-rescheduling/RescheduleToast.js\":\"7ef9298140302566\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-rescheduling/dataExtension.js\":\"7d9ead1b1ee2f181\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-rescheduling/index.js\":\"1d4186a54cc5c927\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-rescheduling/indicator.js\":\"75853879e57e7fbd\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-rescheduling/moveSrsState.js\":\"abeeb721a89892fe\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"90f8ba8c351b5b40\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-rescheduling/scheduler.js\":\"6771d90be697d98d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-rescheduling/schema.js\":\"f53a6cb20ad323ac\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"1087d3c748a635f2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-rescheduling/srsClipboard.js\":\"5532a51ad270c8c7\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"11367b55994cba57\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-review/DailyNoteReviewHint.js\":\"2f14f42a3f33fedb\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-review/DeckPicker.js\":\"f56cd0f391fc4992\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-review/ReviewControls.js\":\"9de8d40764dd941d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-review/ReviewDeckRenderer.js\":\"8a3e66ae60d1d99a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-review/ReviewSession.js\":\"a23a2aae4aaee4fa\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-review/actions.js\":\"d6893d20f773e489\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-review/archive.js\":\"da376154c5657915\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-review/dataExtension.js\":\"67abbaca53d2ee0f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-review/deck.js\":\"b68bb7ad01324285\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-review/dueQuery.js\":\"a1690044ade76667\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-review/gradeDecision.js\":\"f5ddb41f9cfe21a8\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-review/index.js\":\"f161d3644a149e2b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-review/keyHints.js\":\"c8ac433a01779a34\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-review/reviewCardLayout.js\":\"0877df919f388ff0\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-review/reviewProgress.js\":\"95f2cb0c52348163\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-review/schema.js\":\"c07bc71ec4d7d9fc\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-review/useDueCards.js\":\"2ee001cac3f8f71e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/startup-metrics/index.js\":\"f8ba4c0c10310e6d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/startup-metrics/record.js\":\"2fb815046ee2ed11\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/storage-persistence/index.js\":\"f2817c5d401b0592\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/storage-persistence/persistenceStatus.js\":\"f1c2bec3ffa848d9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/storage-persistence/requestAction.js\":\"c4e759590d0810e3\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/supertags/TypeChipsDecorator.js\":\"32dc2196f61198cc\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/supertags/codeMirrorExtensions.js\":\"28a4b38b5de35a57\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/supertags/index.js\":\"e8ee4e19189ed5a4\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/supertags/typeAutocomplete.js\":\"53e9c0e80db1f452\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"08f850787ddf5747\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/swipe-quick-actions/actions.js\":\"66e035eb29c0ddca\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/swipe-quick-actions/anchor.js\":\"595744c17ca12a8b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/swipe-quick-actions/events.js\":\"6e0e73c895c4a0ba\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/swipe-quick-actions/gestureActions.js\":\"eaa9af334bdf182b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/swipe-quick-actions/index.js\":\"b62d84080f95eb0d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"167ba5231cd11f55\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/sync-metrics/collect.js\":\"fe55b9587fecbcdf\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/sync-metrics/index.js\":\"33d68031061072f2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/sync-metrics/record.js\":\"0ac1a4d0e3567311\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/system-status/RejectionDialog.js\":\"db27ec556df89652\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/system-status/SystemStatusHeaderItem.js\":\"466d26f5111acd90\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/system-status/index.js\":\"4f722ee169c19d20\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/system-status/model.js\":\"aa9c4814813ae6cc\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/system-status/queueCounts.js\":\"9d2ea0a74b9065d0\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/system-status/rejectedHelpers.js\":\"d3bd347b6c7e793f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/system-status/rematerializeAction.js\":\"f1f32351d5255dca\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/system-status/useHysteresis.js\":\"a792df6f5fe6e747\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/ColumnHeaders.js\":\"a1a743a74e1c25b7\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/QueryUi.js\":\"598b5dea1b1507cb\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/TableLayout.js\":\"398bdac5aece7860\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/actions.js\":\"aa913977c14e30ae\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/cellEdits.js\":\"0c7abb26d5b9f3d4\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/childrenViews.js\":\"059006f63e1cf1e7\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/columns.js\":\"a8527b2a5e53dcc9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/controller.js\":\"e03e92fcc2569b82\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/convert.js\":\"a7e42878fa404404\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/dataExtension.js\":\"75a5be4ce95a8e9d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/index.js\":\"7db9dfb439095b64\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/keys.js\":\"931e8e2c84561bb5\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/model.js\":\"fa8b9977e9435d42\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/query/QueryText.js\":\"a174cc7ad9f90a68\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/query/backfill.js\":\"347e9791d0977ea3\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/query/completion.js\":\"bc7fb66f659ac4e3\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/query/format.js\":\"c35a4c1c555a1ce9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/query/parse.js\":\"a406521ed534c85e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/query/queryValue.js\":\"1e7eec51b38b47d4\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/query/registrations.js\":\"721ab1a4f75066d1\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/query/source.js\":\"1a0266da1bc50032\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/registry.js\":\"7588e8ac4b55c4ba\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/rowGutter.js\":\"12111bc23f9f1f18\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/rowVerbs.js\":\"d3f959315f273828\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/schema.js\":\"c27f57ac0c8b9626\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/sort.js\":\"7debbb8f790735b5\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/theme-toggle/effect.js\":\"a99db923e51fe4fa\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/theme-toggle/index.js\":\"b86ba20ea05c5a0c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/theme-toggle/theme.js\":\"36b344ae75fc2234\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/todo/actions.js\":\"b7b1b22251fcf13a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/todo/dataExtension.js\":\"392cc01ac88ca2b4\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/todo/index.js\":\"138bcdd3847aa479\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/todo/schema.js\":\"fd8dc62e3338ecdf\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/touch-selection/TouchSelectionLayer.js\":\"71a4db0cc8c800d8\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/touch-selection/actions.js\":\"3859c4e0cac4b962\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/touch-selection/defaultItems.js\":\"41f5d83766bb996e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/touch-selection/facet.js\":\"6656fd2daf94f8d7\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/touch-selection/holdRecognizer.js\":\"74e0307c93041c56\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/touch-selection/index.js\":\"2d6f542f83ca086c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/update-indicator/UpdateIndicator.js\":\"53d5941438aeb91b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/update-indicator/index.js\":\"a7c329c4cb58c73e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/update-indicator/loadTimes.js\":\"f314fcc96c6dc11e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/video-player/VideoNotesRenderer.js\":\"ec5092ba4a1f25ef\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/video-player/VideoPlayerRenderer.js\":\"2f038a6443dd85a5\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/video-player/VideoTimeStamp.js\":\"31b077b1dee4b488\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/video-player/actions.js\":\"e536fd7d8ee5ee6e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/video-player/index.js\":\"968d5b0a700fc982\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/video-player/markdown.js\":\"dca96d64fba8ef79\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/video-player/notes.js\":\"7663a4906b88e369\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/video-player/registry.js\":\"a3ae2671b5389240\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/video-player/remark-timestamps.js\":\"a40b60c66e88d9f2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/video-player/view.js\":\"dc9cdf42130acc25\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/vim-link-hints/LinkHints.js\":\"9259743be9ad0a0a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/vim-link-hints/index.js\":\"d43293bc2ad7372e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/vim-link-hints/model.js\":\"353797c77be08c83\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/vim-link-hints/settings.js\":\"9a648d36c253fc97\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/vim-normal-mode/actions.js\":\"147d4919b046c9c0\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/vim-normal-mode/index.js\":\"c3102817601ffa43\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/vim-normal-mode/interactions.js\":\"bd7ea7e209881f6f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/workspace-header/index.js\":\"c8f6187f3b907701\",\"/knowledge-medium/pr-preview/pr-1932/src/registerServiceWorker.js\":\"5438713c9309f0e1\",\"/knowledge-medium/pr-preview/pr-1932/src/requestPersistentStorage.js\":\"bca57c47da6861c4\",\"/knowledge-medium/pr-preview/pr-1932/src/services/authRequestDeadline.js\":\"bf88ad9672e19f5d\",\"/knowledge-medium/pr-preview/pr-1932/src/services/authStorage.js\":\"760dc6bd6607ad0b\",\"/knowledge-medium/pr-preview/pr-1932/src/services/powersync.js\":\"764dd27b68bec040\",\"/knowledge-medium/pr-preview/pr-1932/src/services/supabase.js\":\"f617536632ee0550\",\"/knowledge-medium/pr-preview/pr-1932/src/services/uploadErrorClassifier.js\":\"a3eaac65d43fea6b\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/ActiveContexts.js\":\"46cdf7cb94d2191d\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/HotkeyReconciler.js\":\"9228961a84808de7\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/WipeLocalDataDialog.js\":\"e7b35dca096272fc\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/actionDispatch.js\":\"682f01c5a0e6146b\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/actionKeyHints.js\":\"57f09ee1e90ac4b8\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/actionRefItems.js\":\"e4c93010255edc12\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/applyKeybindingOverrides.js\":\"d9eec9551ba45a97\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/blockActions.js\":\"d90542fd22257fd3\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/blockMergeGesture.js\":\"266b2880aa4f2e6f\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/canonicalizeChord.js\":\"b212cd071f558a6d\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/defaultContexts.js\":\"0e53ce9404b2dc32\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/defaultShortcuts.js\":\"091234d6d91ddbba\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/effectiveActions.js\":\"11c71a940f0c68aa\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/formatChord.js\":\"f7a052dfc71c6a38\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/gestureAction.js\":\"4d7f44ffaa17a600\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/gestureBinding.js\":\"e9bd1032f5e63524\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/holdRegistry.js\":\"8ba746428960963c\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/keybindingConflicts.js\":\"7b04e6d9c4e818fe\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/keybindingOverrides.js\":\"e92b027da3ef3443\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/pointerAction.js\":\"7b94b58620f4c6be\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/resolve.js\":\"22a5fa77d8854733\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/runAction.js\":\"d15ce6962dc20342\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/sequenceMatcher.js\":\"52d83cf906cdfebc\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/types.js\":\"289beb68d7f0b415\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/useActionContext.js\":\"9ecb0343d19c427a\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/useActionDiscovery.js\":\"2a47f88692c9c60f\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/utils.js\":\"af0c1d44e80d7637\",\"/knowledge-medium/pr-preview/pr-1932/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1932/src/sw/bootStore.js\":\"375e5569141c62de\",\"/knowledge-medium/pr-preview/pr-1932/src/sw/previewDatabases.js\":\"cd3e9eace791e674\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/byteTransform.js\":\"64e24b814bd86558\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/attachmentCleaner.js\":\"7507a9dd0ec42e64\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/bundle/attachmentParts.js\":\"c7841c8497e451dd\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/bundle/bundleParts.js\":\"fcae1fcfff01440b\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/bundle/bundleRecord.js\":\"02eb2be62f48994d\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/bundle/manifest.js\":\"f97169ebfca7a3c4\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/bundle/takeBundle.js\":\"158dcc30014f6f5f\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/bundle/verifyBundle.js\":\"17c309b45cdcc205\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/cleaningStage.js\":\"17d7c6acd95c1918\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/conversionKey.js\":\"68f18df14763bd57\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/conversionServer.js\":\"5a7471e06061758f\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/flip.js\":\"636ed692aca99501\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/flipAttempts.js\":\"572d95ceeb506393\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/pages.js\":\"22bcd8f01c8ca437\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/preflight.js\":\"4c4f89b75f129201\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/reseal.js\":\"e2b56d4d01516c5a\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/runConversion.js\":\"0b2cd55108160068\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/runLock.js\":\"0d664b473c5a3b0f\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/sealing.js\":\"a272a49ea4a17f93\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/sealingStage.js\":\"75e8532869d3dc57\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/stage.js\":\"99af0720fbb4e145\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/verifyReseal.js\":\"e5ed5b3e4f963364\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/crypto/aad.js\":\"786a272b17187925\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/crypto/aead.js\":\"081dd8710a0b0087\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/crypto/base32.js\":\"08f30f89d425af2a\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/crypto/base64url.js\":\"5474a51b41cac5ea\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/crypto/binaryEnvelope.js\":\"317ddd3379261c78\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/crypto/byteAead.js\":\"181ce37d615b4c29\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/crypto/canary.js\":\"2ff4ea9907a1da77\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/crypto/contentHash.js\":\"23e8a92a0e451ddb\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/crypto/contentKey.js\":\"599b58f05f9be8a0\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/crypto/derivedIdNamespace.js\":\"82aec51f6be45318\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/crypto/envelope.js\":\"afb6180614f0731d\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/crypto/hex.js\":\"608b188337f7990e\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/crypto/sha256Hex.js\":\"60dd4e3de1775c9b\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/crypto/workspaceKey.js\":\"31ba3569816fff75\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/keys/conversionState.js\":\"8d99fbbb47ca2a64\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/keys/flows/createEncryptedWorkspace.js\":\"11223f819b7adcb4\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/keys/flows/pastedKey.js\":\"f4adf5a95c45231d\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"544cb7da87a7c2b8\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/keys/flows/upgradeWorkspacePin.js\":\"df56d8ada5468f00\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/keys/keyStore.js\":\"cb50ad2695bfb8dc\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/keys/mintWorkspaceKey.js\":\"3ab2caf467211fed\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/keys/modePin.js\":\"3354557d334ab921\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/keys/openWorkspaceKeys.js\":\"1074f42df94b43cc\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/keys/resolveWorkspaceEntry.js\":\"db05620e60149a39\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/keys/resolver.js\":\"eddba5cbf4bfbe65\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/keys/workspaceAccess.js\":\"bff6107311733854\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/transform.js\":\"0688ec4a0934e28f\",\"/knowledge-medium/pr-preview/pr-1932/src/themeBootDefaults.js\":\"68aebfb6216d2b0a\",\"/knowledge-medium/pr-preview/pr-1932/src/types.js\":\"4760736305b9a394\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/ClientLocalSettings.js\":\"2fe4cf3ddd4bae21\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/abortableSleep.js\":\"e816ea1f61e78246\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/array.js\":\"101ae32f3de1b641\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/backlinkAutocomplete.js\":\"5b996c7714006616\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/blockCrumbs.js\":\"406e0a83bb212522\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/blockrefAutocomplete.js\":\"b431e66e377e530e\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/cadencedIdleJob.js\":\"6b859c855af1f270\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/callbackSet.js\":\"3f83da9218cae36f\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/clientId.js\":\"e7054856b37988b1\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/codemirror.js\":\"6a194e3c5632b245\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/codemirrorCompletion.js\":\"eb7a0409028e4790\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/copy.js\":\"1a7f8f7bc660f2d7\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/dailyPage.js\":\"b7bcefd6321c0338\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/dbForensics.js\":\"3f6048988f424cbc\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/dbForensicsHooks.js\":\"640644806f601985\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/deleteBlockThroughUi.js\":\"1c0519e3ba11d67b\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/dialogs.js\":\"235ff5d2d4985029\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/dom.js\":\"e9f46224bfdde6ff\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/downloadBlob.js\":\"2c31bac58f5f4c78\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/drawnWalk.js\":\"07d9953a022d891a\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/exportSqliteDb.js\":\"8c4660fc923f414d\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/fileSystemAccess.js\":\"a8c68923c3a3168f\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/flipSlide.js\":\"3dd0ccac34ca1d39\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/fnv1a.js\":\"0f6dd08483f5b157\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/formatBytes.js\":\"3432646e6d356a11\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/fuzzyRank.js\":\"f1ebf92a6cff050d\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/idbKeyedStore.js\":\"77f69412a7e726da\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/idleCallbackPolyfill.js\":\"019a908ad0ae5449\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/keyboardAwareScroll.js\":\"974ae45226b81f51\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/keyboardViewport.js\":\"1319fb0ecb806d89\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/lastWorkspace.js\":\"b4d7c395e0a31c00\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/layoutColumns.js\":\"bd50a3d27cebd995\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/layoutSessionDom.js\":\"c7e2ac136f2bd505\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/layoutSessionId.js\":\"ec73bb9a41433749\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/linkClickGestures.js\":\"11af6705b274e8e5\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/linkTargetAutocomplete.js\":\"21f092e689062d53\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/localDbCorruption.js\":\"4bb880973d1f45c4\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/localDbRecovery.js\":\"942dca9a0752b86e\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/markdownParser.js\":\"208efa7d96aef9b5\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/memoize.js\":\"f8dfd1a53a61218e\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/nameFieldCommit.js\":\"f20ca36e715c0536\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/nameList.js\":\"37fd6e826d064341\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/navigation.js\":\"c5ca3301edae93ca\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/omnilinerNamespace.js\":\"66752f29016a861a\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/opfsPageScan.js\":\"f72205b75088d32e\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/panelClearance.js\":\"53996832a2dac440\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/panelHistory.js\":\"009892affe7455e5\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/panelLanes.js\":\"66290b7d913cc26d\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/panelLayoutProjection.js\":\"db027b01f1c1b903\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/panelScrollAnchor.js\":\"4a38c42171c3acc4\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/panelUrlFlags.js\":\"9e412d5ff7b8915e\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/platform.js\":\"a604a105b2498213\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/pluralize.js\":\"9f64897fb779c1af\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/propertyCreation.js\":\"5a26509a75f07e13\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/propertyNavigation.js\":\"02b91aba2d712e09\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/propertyValueContext.js\":\"d1b2e7ba920f5a36\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/react.js\":\"7ec3818e5d572f4d\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/relativeDate.js\":\"f0121d2401c9dae6\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/relativeTime.js\":\"e38beadbb9611f63\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/renderScope.js\":\"e21f79128449a0b6\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/resolvedThenable.js\":\"0b89cf822a13fc9a\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/routing.js\":\"829001753b6c00bb\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/safeMode.js\":\"acd43271b6405d0a\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/scheduleIdle.js\":\"8c324c0e7e44ac4d\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/screenWakeLock.js\":\"7f286b2dee03510e\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/selection.js\":\"0b0c22b22b533ed2\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/softKeyboardGrab.js\":\"aa24dc5e9d818ef2\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/startupTimeline.js\":\"a5c8742c8472dfd0\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/state.js\":\"d10f46ed3909fc52\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/string.js\":\"b64aaa795ae59985\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/surfaceZoom.js\":\"6df472a9b03b8406\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/time.js\":\"8c33fd1ede4456ea\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/toast.js\":\"eccd11e4ed231786\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/toggleStore.js\":\"924d6458dee05853\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/untilStopped.js\":\"41345f1d6a68bd06\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/userActivity.js\":\"142b129e23d65084\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/viewTransition.js\":\"137cd2ea4da331e2\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/viewport.js\":\"dc59ae6993558c6f\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/webLock.js\":\"adedee71beef0ef9\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/workspaceRecovery.js\":\"9e945e7a4935a5e7\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/workspaceSnapshotStore.js\":\"894aeb698f9b1703\",\"/knowledge-medium/pr-preview/pr-1932/src/vendor/react-compiler-runtime.js\":\"811195290fc8e9d6\",\"/knowledge-medium/pr-preview/pr-1932/src/vendor/react-dom-client.js\":\"de2ce8f5c109bdd1\",\"/knowledge-medium/pr-preview/pr-1932/src/vendor/react-dom-server-edge.js\":\"49f89b9ce2a633a5\",\"/knowledge-medium/pr-preview/pr-1932/src/vendor/react-dom-server.js\":\"87fde76606250bdc\",\"/knowledge-medium/pr-preview/pr-1932/src/vendor/react-dom-static-edge.js\":\"1786f42419472f58\",\"/knowledge-medium/pr-preview/pr-1932/src/vendor/react-dom-static.js\":\"66d848203d581cd4\",\"/knowledge-medium/pr-preview/pr-1932/src/vendor/react-dom-test-utils.js\":\"6c9156f0bfcb38b8\",\"/knowledge-medium/pr-preview/pr-1932/src/vendor/react-dom.js\":\"9d40c6d246e76401\",\"/knowledge-medium/pr-preview/pr-1932/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1932/src/vendor/react-jsx-runtime.js\":\"a8835d8fc401ddcd\",\"/knowledge-medium/pr-preview/pr-1932/src/vendor/react.js\":\"3af546dec821d0f1\",\"/knowledge-medium/pr-preview/pr-1932/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1932/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1932/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

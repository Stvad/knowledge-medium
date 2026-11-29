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
		buildId: "a9631aa4ecf8-e1d22803",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1932/\":\"1fe0fffabfc15446\",\"/knowledge-medium/pr-preview/pr-1932/index.html\":\"1fe0fffabfc15446\",\"/knowledge-medium/pr-preview/pr-1932/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1932/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1932/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1932/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1932/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1932/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1932/app.css\":\"636abd7c6bcf3d23\",\"/knowledge-medium/pr-preview/pr-1932/assets/FacadeVFS-lQ1GsgHb.js\":\"806c62be48aae8c5\",\"/knowledge-medium/pr-preview/pr-1932/assets/OPFSCoopSyncVFS-DPu-vKVS.js\":\"3b08b4b1316ccee4\",\"/knowledge-medium/pr-preview/pr-1932/assets/OPFSWriteAheadVFS-BUfJeK1W.js\":\"f890da18642aec4a\",\"/knowledge-medium/pr-preview/pr-1932/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1932/assets/wa-sqlite-Cy0A27NY.js\":\"25c30a0de7d1f189\",\"/knowledge-medium/pr-preview/pr-1932/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1932/assets/wa-sqlite-async-Db4KF7-v.js\":\"33f43a4a1e290567\",\"/knowledge-medium/pr-preview/pr-1932/assets/worker-QIWha2Ss.js\":\"28545c0976dd2a13\",\"/knowledge-medium/pr-preview/pr-1932/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1932/chunks/app-Dd8Qj4DX.js\":\"c9968b3cf7be8faa\",\"/knowledge-medium/pr-preview/pr-1932/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1932/index.js\":\"c739160091a61b64\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1932/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1932/assets/AccessHandlePoolVFS-o6aZU4Lu.js\":\"fb3517c1178eb592\",\"/knowledge-medium/pr-preview/pr-1932/assets/IDBBatchAtomicVFS-DM5fkXBI.js\":\"6a8567b3e1297e23\",\"/knowledge-medium/pr-preview/pr-1932/assets/MemoryVFS-B2U_-x4J.js\":\"8314715cc2afcb6f\",\"/knowledge-medium/pr-preview/pr-1932/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1932/assets/mc-wa-sqlite-DcOmIqp4.js\":\"3cdbaa77068e4be8\",\"/knowledge-medium/pr-preview/pr-1932/assets/mc-wa-sqlite-async-0WBsQeYt.js\":\"68818e8e1f51d97b\",\"/knowledge-medium/pr-preview/pr-1932/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1932/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1932/chunks/AccessHandlePoolVFS-BPcHML5A.js\":\"762e930af0a8da81\",\"/knowledge-medium/pr-preview/pr-1932/chunks/FacadeVFS-DjRE4NjC.js\":\"7a2494b9401fea9a\",\"/knowledge-medium/pr-preview/pr-1932/chunks/IDBBatchAtomicVFS-CbUqMYIB.js\":\"45d1ab23b1b6279b\",\"/knowledge-medium/pr-preview/pr-1932/chunks/MemoryVFS-CziwlmYA.js\":\"492445d758ed5eff\",\"/knowledge-medium/pr-preview/pr-1932/chunks/OPFSCoopSyncVFS-DzXUjAN-.js\":\"cd42510613150e08\",\"/knowledge-medium/pr-preview/pr-1932/chunks/OPFSWriteAheadVFS-DrtwRDj2.js\":\"85f76fda4fda56bf\",\"/knowledge-medium/pr-preview/pr-1932/chunks/Preview-DlSi5l40.js\":\"af9414f09a1b24c2\",\"/knowledge-medium/pr-preview/pr-1932/chunks/babel-BHJmTJNa.js\":\"e63d95d8ac2f299c\",\"/knowledge-medium/pr-preview/pr-1932/chunks/card-zszaAm9s.js\":\"ce18e9157756022d\",\"/knowledge-medium/pr-preview/pr-1932/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1932/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1932/chunks/dist-8qAJi65e.js\":\"8c12913786a4972d\",\"/knowledge-medium/pr-preview/pr-1932/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1932/chunks/freezeExtensionImports-DdijVtSj.js\":\"0098a89895aad3b6\",\"/knowledge-medium/pr-preview/pr-1932/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1932/chunks/lib-sLsWaEIT.js\":\"54ea87940a765649\",\"/knowledge-medium/pr-preview/pr-1932/chunks/mc-wa-sqlite-Bnu9ZGhq.js\":\"c2812c8141376ec6\",\"/knowledge-medium/pr-preview/pr-1932/chunks/mc-wa-sqlite-async-BoxRkgjx.js\":\"045a41085220ace9\",\"/knowledge-medium/pr-preview/pr-1932/chunks/react-B8KLoObZ.js\":\"8aade35a3662334c\",\"/knowledge-medium/pr-preview/pr-1932/chunks/react-BHSq2d-D.js\":\"4a5aa43a3c85589a\",\"/knowledge-medium/pr-preview/pr-1932/chunks/react-BhCYO0TE.js\":\"1f8a9ef0d23b1091\",\"/knowledge-medium/pr-preview/pr-1932/chunks/react-BiYntQeL.js\":\"03c232764fde791f\",\"/knowledge-medium/pr-preview/pr-1932/chunks/react-C9HdYi7z.js\":\"98014f4f12ddb5e5\",\"/knowledge-medium/pr-preview/pr-1932/chunks/react-D4ibwKka.js\":\"51c839bacf2e1596\",\"/knowledge-medium/pr-preview/pr-1932/chunks/react-DLosanFA.js\":\"1b9478a1fdf9f4f9\",\"/knowledge-medium/pr-preview/pr-1932/chunks/react-DSQAvsFc.js\":\"b6af5989a60f2d18\",\"/knowledge-medium/pr-preview/pr-1932/chunks/react-dom-server-legacy.browser.production-B6LfWz0b.js\":\"cafb7072994f8899\",\"/knowledge-medium/pr-preview/pr-1932/chunks/react-dom-server.browser.production-CVh1dfHD.js\":\"066c31a658358570\",\"/knowledge-medium/pr-preview/pr-1932/chunks/react-dom-server.edge.production-BOrTzcct.js\":\"5ffe10c71a73a6a3\",\"/knowledge-medium/pr-preview/pr-1932/chunks/server.browser-zGT921Zk.js\":\"4aa8f9b90e0140cd\",\"/knowledge-medium/pr-preview/pr-1932/chunks/textarea-CfrJTFfM.js\":\"21912669f6f4c35c\",\"/knowledge-medium/pr-preview/pr-1932/chunks/ui-Bvse_YI5.js\":\"7a55c9f345302369\",\"/knowledge-medium/pr-preview/pr-1932/chunks/wa-sqlite-BQiJ4igk.js\":\"ec691d0a6dcf26bf\",\"/knowledge-medium/pr-preview/pr-1932/chunks/wa-sqlite-async-yCVdQz1X.js\":\"c60c9302fec0c887\",\"/knowledge-medium/pr-preview/pr-1932/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1932/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1932/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1932/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1932/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1932/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1932/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1932/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1932/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1932/src/App.js\":\"e79a41fe1034fc7a\",\"/knowledge-medium/pr-preview/pr-1932/src/appUpdate.js\":\"fc4f8a9db6a775df\",\"/knowledge-medium/pr-preview/pr-1932/src/appVersion.js\":\"025a3af8484af325\",\"/knowledge-medium/pr-preview/pr-1932/src/bootstrap/initialLayout.js\":\"ed73f02db01f1dc8\",\"/knowledge-medium/pr-preview/pr-1932/src/bootstrap/openWorkspaceData.js\":\"c5a0c0d6dc0b78bd\",\"/knowledge-medium/pr-preview/pr-1932/src/bootstrap/resolveWorkspace.js\":\"313f0ca9e82b4ce6\",\"/knowledge-medium/pr-preview/pr-1932/src/bootstrap/workspaceBootstrap.js\":\"1c6a628d7d9bcd32\",\"/knowledge-medium/pr-preview/pr-1932/src/components/BlockComponent.js\":\"d5fd7c80b2c8f964\",\"/knowledge-medium/pr-preview/pr-1932/src/components/BlockCrumbs.js\":\"d29ce43b9f208e6c\",\"/knowledge-medium/pr-preview/pr-1932/src/components/BlockEditor.js\":\"83a435204000edd0\",\"/knowledge-medium/pr-preview/pr-1932/src/components/BlockLoadingPlaceholder.js\":\"20711d36fbf4beca\",\"/knowledge-medium/pr-preview/pr-1932/src/components/BlockProperties.js\":\"d60c25ab3389f5af\",\"/knowledge-medium/pr-preview/pr-1932/src/components/BlockSearchPicker.js\":\"e2a9f53b0775e201\",\"/knowledge-medium/pr-preview/pr-1932/src/components/ConfirmBulkDeleteDialog.js\":\"dba356a329326016\",\"/knowledge-medium/pr-preview/pr-1932/src/components/DividerHandle.js\":\"2737a94a836b863e\",\"/knowledge-medium/pr-preview/pr-1932/src/components/DraftEditor.js\":\"2ad0e5800ef75f05\",\"/knowledge-medium/pr-preview/pr-1932/src/components/GutterPill.js\":\"bb3edf6b282c7dda\",\"/knowledge-medium/pr-preview/pr-1932/src/components/Header.js\":\"b90d1f321a6858db\",\"/knowledge-medium/pr-preview/pr-1932/src/components/LazyBlockComponent.js\":\"b4d50bd4849c5a82\",\"/knowledge-medium/pr-preview/pr-1932/src/components/Login.js\":\"2e2e42fa56df3494\",\"/knowledge-medium/pr-preview/pr-1932/src/components/ZoomableSurface.js\":\"e8d76a6a76d14895\",\"/knowledge-medium/pr-preview/pr-1932/src/components/editModeKeepalive.js\":\"e6c1fe46c52fa764\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyDisplay/PropertyDisplayScope.js\":\"0313effb8e28ddf2\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"2c821c289d7a4b6f\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyEditors/RefPropertyEditor.js\":\"0ad450ebf992ec36\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyEditors/RefTargetTypePicker.js\":\"500bde42604efc0c\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyEditors/SelectPropertyEditor.js\":\"00e64794721caeeb\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyEditors/TypesPropertyEditor.js\":\"432daaee8fcc37d9\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyEditors/defaults.js\":\"2ee47e960dd22dd5\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyEditors/kernelValuePresets.js\":\"eed28d93bc45d36a\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyEditors/selectablePresets.js\":\"86f97fd200573262\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyEditors/typesPropertyUi.js\":\"c5b3eafb0a02ff99\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyPanel/AddPropertyForm.js\":\"a69d275323634a81\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyPanel/PropertyPicker.js\":\"07735a5f61773010\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyPanel/PropertyRow.js\":\"55c8fc2f9846791c\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyPanel/Rows.js\":\"f0d4b6167f7f3e16\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyPanel/actions.js\":\"8a5514813e71d1bd\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyPanel/declarationOnly.js\":\"615903e40e3d132b\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyPanel/layout.js\":\"52f46bf0388999bb\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyPanel/model.js\":\"1ae95ae86aa63eca\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyPanel/shapeUi.js\":\"9bd25e502053aad2\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyPanel/shapes.js\":\"bec2edb2fcf98317\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyPanel/usePropertyEditingActivation.js\":\"4ed72cb275f8303f\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyPanel/visibility.js\":\"78de169de0cac7a3\",\"/knowledge-medium/pr-preview/pr-1932/src/components/propertyPanelSections.js\":\"68097b2439da5837\",\"/knowledge-medium/pr-preview/pr-1932/src/components/references/BlockEmbed.js\":\"8b925a5b08f03715\",\"/knowledge-medium/pr-preview/pr-1932/src/components/references/BlockLink.js\":\"e02e5a06fa461bbc\",\"/knowledge-medium/pr-preview/pr-1932/src/components/references/BlockRef.js\":\"744969fe76f4c67d\",\"/knowledge-medium/pr-preview/pr-1932/src/components/references/CompactReferenceLink.js\":\"13e6e4546a9b3f0e\",\"/knowledge-medium/pr-preview/pr-1932/src/components/references/ReferenceLink.js\":\"d12cb8234e62f573\",\"/knowledge-medium/pr-preview/pr-1932/src/components/references/cycleGuard.js\":\"f8bbb6a655441b1c\",\"/knowledge-medium/pr-preview/pr-1932/src/components/references/cycleGuardContext.js\":\"9bc8bc562805788b\",\"/knowledge-medium/pr-preview/pr-1932/src/components/references/linkInteraction.js\":\"6801c9a50afed4b0\",\"/knowledge-medium/pr-preview/pr-1932/src/components/references/referenceLayout.js\":\"4be9c57ab9522324\",\"/knowledge-medium/pr-preview/pr-1932/src/components/references/useBlockRefAncestors.js\":\"eaf9fb779e8113f7\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/BlockGutter.js\":\"43bdbc500a8ac5e8\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/BlockInfoDialog.js\":\"ad6a9f05a11d73c1\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/BlockReadText.js\":\"09966139c8f5786e\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/BlockTypeBlockRenderer.js\":\"761974d272e4dc17\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/BulletHoverCard.js\":\"0bbd9308d4de891d\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/CodeMirrorContentRenderer.js\":\"ee6e74fd9528d9bd\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"449c537e16913bd8\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/ColumnResizeHandles.js\":\"cba76db0f8d739fb\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"de0c217066bc732d\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/DefaultBlockRenderer.js\":\"a34cb964664a6d20\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/LayoutRenderer.js\":\"efa25995065c3609\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/MarkdownContentRenderer.js\":\"48a08b5f86731b3e\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/MissingDataRenderer.js\":\"2216f2f042eba4a1\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/PanelRenderer.js\":\"6d2e18b7686dfcdd\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/PropertySchemaBlockRenderer.js\":\"310b30fd86397c74\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/TopLevelRenderer.js\":\"5b06ffc376c81261\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/blockGutterMode.js\":\"f9eeaf9fbdd40b9a\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/blockTitleText.js\":\"907ee37d407970be\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/fieldCreationKeydown.js\":\"a21633f77059dafe\",\"/knowledge-medium/pr-preview/pr-1932/src/components/renderer/layoutRootContext.js\":\"73fd97ba315c94f3\",\"/knowledge-medium/pr-preview/pr-1932/src/components/typeChip/TypeChip.js\":\"6acc9feb093e0753\",\"/knowledge-medium/pr-preview/pr-1932/src/components/typeChip/chipStyle.js\":\"8bc709c3f789939b\",\"/knowledge-medium/pr-preview/pr-1932/src/components/ui/anchored-floating.js\":\"a4ae76f80c3a316d\",\"/knowledge-medium/pr-preview/pr-1932/src/components/ui/button.js\":\"86353bf700a42b4d\",\"/knowledge-medium/pr-preview/pr-1932/src/components/ui/card.js\":\"5e1a4d3b6f73a585\",\"/knowledge-medium/pr-preview/pr-1932/src/components/ui/checkbox.js\":\"89d388c2d8cc4e48\",\"/knowledge-medium/pr-preview/pr-1932/src/components/ui/collapsible.js\":\"e691ed45fe7c5637\",\"/knowledge-medium/pr-preview/pr-1932/src/components/ui/command.js\":\"eeb36fbc7e7c8d05\",\"/knowledge-medium/pr-preview/pr-1932/src/components/ui/context-menu.js\":\"555bcffe5fdb13e0\",\"/knowledge-medium/pr-preview/pr-1932/src/components/ui/dialog.js\":\"b16b59e3e43e20e9\",\"/knowledge-medium/pr-preview/pr-1932/src/components/ui/dropdown-menu.js\":\"04b05e7877c7c5f6\",\"/knowledge-medium/pr-preview/pr-1932/src/components/ui/floating-listbox.js\":\"a8da6d3f5430bc42\",\"/knowledge-medium/pr-preview/pr-1932/src/components/ui/index.js\":\"01fae0edf9dc42f9\",\"/knowledge-medium/pr-preview/pr-1932/src/components/ui/input.js\":\"5bf3e868abb54e39\",\"/knowledge-medium/pr-preview/pr-1932/src/components/ui/kbd.js\":\"bd18f0e4f0600630\",\"/knowledge-medium/pr-preview/pr-1932/src/components/ui/label.js\":\"97f00440f72ed34a\",\"/knowledge-medium/pr-preview/pr-1932/src/components/ui/textarea.js\":\"d32449bc22db9008\",\"/knowledge-medium/pr-preview/pr-1932/src/components/useEditModeYieldKeepalive.js\":\"85471a7817935014\",\"/knowledge-medium/pr-preview/pr-1932/src/components/util/BootFallback.js\":\"fc446e77af647d2d\",\"/knowledge-medium/pr-preview/pr-1932/src/components/util/FocusedRowLazyMount.js\":\"105eed75ba6dbf7c\",\"/knowledge-medium/pr-preview/pr-1932/src/components/util/LazyViewportMount.js\":\"1f4715fede654b5d\",\"/knowledge-medium/pr-preview/pr-1932/src/components/util/LocalDbCorruptionFallback.js\":\"4bbe5a0be5c1a35f\",\"/knowledge-medium/pr-preview/pr-1932/src/components/util/error.js\":\"1fde62d84cd52072\",\"/knowledge-medium/pr-preview/pr-1932/src/components/util/lazyMountRegistry.js\":\"3a23b673ac92e142\",\"/knowledge-medium/pr-preview/pr-1932/src/components/util/suspense.js\":\"671c44a2e03e3116\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/CreateWorkspaceDialog.js\":\"d4fe02c8c785a404\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/PendingInvitations.js\":\"1370c573ecbc0591\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/SyncProgress.js\":\"dcf2a7d0380e9e03\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/UnlockProgress.js\":\"016d62c105bf9a99\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/WorkspaceKeyGate.js\":\"fc93c13213d852b5\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/WorkspaceSettingsDialog.js\":\"6885b164cc6d4d2c\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/WorkspaceSwitcher.js\":\"e15a9e2d3adb0c66\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/WorkspaceSyncGate.js\":\"6939a2dcb16301b3\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/conversion/ConversionFlow.js\":\"c9dd84b67755c6e7\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/conversion/ConversionFlowHost.js\":\"71c03096540a3945\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/conversion/EncryptionSection.js\":\"9646596d26b9fb89\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/conversion/attachmentPrompts.js\":\"35dfc596eda4afa0\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/conversion/bundleFolderPrompts.js\":\"6bbb52d82364e38d\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/conversion/conversionFlowDeps.js\":\"0f04ab42aa37a003\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/conversion/conversionFlowStore.js\":\"357d1bdb1da189b0\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/conversion/flowUi.js\":\"2b99fc34f8270c68\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/conversion/useConversionRun.js\":\"d702de059c487a1c\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/keyUi.js\":\"2140b8977fd55404\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/useCloseOnKeyLoss.js\":\"dadca1bb6d64e77e\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/useCloseOnServerE2ee.js\":\"76ee5fa6ac113aea\",\"/knowledge-medium/pr-preview/pr-1932/src/components/workspace/workspaceUnlocked.js\":\"88a3ad94ca554305\",\"/knowledge-medium/pr-preview/pr-1932/src/context/backgroundSubtree.js\":\"fc3acf26414463cd\",\"/knowledge-medium/pr-preview/pr-1932/src/context/block.js\":\"dd9637a76cb26702\",\"/knowledge-medium/pr-preview/pr-1932/src/context/layoutWsContext.js\":\"3de642d938997668\",\"/knowledge-medium/pr-preview/pr-1932/src/context/propertyDisplay.js\":\"bff7945a8cbdf9c4\",\"/knowledge-medium/pr-preview/pr-1932/src/context/repo.js\":\"b1fb9626783277b6\",\"/knowledge-medium/pr-preview/pr-1932/src/data/aliasClaim.js\":\"9ec64beb7c1b0673\",\"/knowledge-medium/pr-preview/pr-1932/src/data/aliasSeatNamespace.js\":\"bbaf53f1593e5244\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/blockData.js\":\"d8da7f5153219af3\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/blockType.js\":\"a2d3c92cdd84831d\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/changeScope.js\":\"89ddc6ffebaf4099\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/codecs.js\":\"a239ed801ff329c1\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/derivedData.js\":\"7f45b1ee5c507b62\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/errors.js\":\"275b6b87c375aee1\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/events.js\":\"0af05409b5d2f6f3\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/handle.js\":\"9134ca510aa1de2a\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/index.js\":\"a566d235f1864d29\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/mutator.js\":\"7c7b5b5953205884\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/processor.js\":\"9efab1c16d13f1c9\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/propertySchema.js\":\"5b3f4d20bc69b270\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/query.js\":\"d1d59023b8b222ce\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/sameTxProcessor.js\":\"3957d9517019639a\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/schema.js\":\"9134ca510aa1de2a\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/tx.js\":\"9134ca510aa1de2a\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/typedBlockQuery.js\":\"3d9884bcda35590a\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/user.js\":\"b023bd1d0b60a304\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/valuePresetCore.js\":\"73c4cda9c0d1a1da\",\"/knowledge-medium/pr-preview/pr-1932/src/data/api/valuePresets.js\":\"dfb7b19537f34ac5\",\"/knowledge-medium/pr-preview/pr-1932/src/data/attachmentCleanerIOVerb.js\":\"aa34f62649b1e1eb\",\"/knowledge-medium/pr-preview/pr-1932/src/data/block.js\":\"847ec02bfd50d7f4\",\"/knowledge-medium/pr-preview/pr-1932/src/data/blockCache.js\":\"6f6185462596af1d\",\"/knowledge-medium/pr-preview/pr-1932/src/data/blockId.js\":\"a1d85d30d08ee8e7\",\"/knowledge-medium/pr-preview/pr-1932/src/data/blockLiveness.js\":\"fde9fd746fef3661\",\"/knowledge-medium/pr-preview/pr-1932/src/data/blockMerge.js\":\"31d25d65d48f0c73\",\"/knowledge-medium/pr-preview/pr-1932/src/data/blockSchema.js\":\"5a583dff8e4db3a8\",\"/knowledge-medium/pr-preview/pr-1932/src/data/blockTypeLookup.js\":\"4ea5482928fefc44\",\"/knowledge-medium/pr-preview/pr-1932/src/data/blockTypes.js\":\"18e99d4c9023feb0\",\"/knowledge-medium/pr-preview/pr-1932/src/data/childrenView.js\":\"b38fab89706e9d1b\",\"/knowledge-medium/pr-preview/pr-1932/src/data/clientContext.js\":\"620e3514bdc5a58d\",\"/knowledge-medium/pr-preview/pr-1932/src/data/dbFileSiblings.js\":\"f7a049296ddbcbcf\",\"/knowledge-medium/pr-preview/pr-1932/src/data/definitionSeeds.js\":\"cfa56850c53093d0\",\"/knowledge-medium/pr-preview/pr-1932/src/data/derivedIds.js\":\"6e23be65f4ff7ca2\",\"/knowledge-medium/pr-preview/pr-1932/src/data/drawnSubtree.js\":\"59c1d71c31fa21c7\",\"/knowledge-medium/pr-preview/pr-1932/src/data/facetBridge.js\":\"69e4dcfed7df433b\",\"/knowledge-medium/pr-preview/pr-1932/src/data/facets.js\":\"c6e23450ea651c7b\",\"/knowledge-medium/pr-preview/pr-1932/src/data/globalState.js\":\"65e22ac99b317f67\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/aliasClaimRederiveProcessor.js\":\"0d63018b307314e0\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/ancestorBatch.js\":\"f0d05283194fa4d5\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/blockTypeTypeifyProcessor.js\":\"174b6464cad44d13\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/clientSchema.js\":\"2dd167b36e5c529c\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/commitPipeline.js\":\"43340920592e1089\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/devAssertions.js\":\"c45abd106fbaae82\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/firstSync.js\":\"4bd2a147077251e5\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/freshInitialLoad.js\":\"513a8436f4f995bf\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/graphBackfillClaim.js\":\"efada3b67955080c\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/handleStore.js\":\"69f5e83107de4b4c\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/idleMarkerJobs.js\":\"5eeccba255f1d322\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/initialDownload.js\":\"1005b5c358e116fb\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/initializeClientDatabase.js\":\"99d89526f638cd08\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/jsonCanonical.js\":\"179aa79b79f25cd5\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/kernelInvalidation.js\":\"81d02cf8ca149c07\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/kernelProcessors.js\":\"a2a3b0ed2bfe2ae8\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/kernelQueries.js\":\"f829f96a541fc2c0\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/mergeTypeMembershipProcessor.js\":\"9887d2c36266d69c\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/normalizeReferencesProcessor.js\":\"c183ae4b3c47400e\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/poolInstrumentation.js\":\"a8369f6be32f0c4d\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/processorRunner.js\":\"52cd1e4b3840767e\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/propertyCellBackfill.js\":\"f6e7bbc07ce2bf70\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/propertyChildMint.js\":\"94ab658261b19984\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/propertyChildrenProcessor.js\":\"73b11f92dff6eb83\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/propertyDefinitionChangeProcessor.js\":\"eccbfc7664f4551a\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/propertyDefinitionSynthesis.js\":\"1ce0e849998ceb89\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/propertyKeyScan.js\":\"356c34de170968df\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/propertySchemaResolution.js\":\"67aea4e26998b464\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/propertyValueEdits.js\":\"3b9236a28536ac53\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/raiseProtocol.js\":\"f70ad01dd5cb30aa\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/readBatch.js\":\"605060ec99632f9a\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/refProjection.js\":\"3b6b3fb383edfcf3\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/referenceTargetLookups.js\":\"902523cfd9d9f5b3\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/referenceTargetProcessor.js\":\"3f4655d2ab3420e0\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/replayMerge.js\":\"105773ea7ea2fb06\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/sqlBinds.js\":\"d2fbbd553ac5b53e\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"498738f88667bc15\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/syncObserver/arrivalProcessors.js\":\"746c8708ac1fd279\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/syncObserver/invalidate.js\":\"32557522f90aefb5\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/syncObserver/materialize.js\":\"8b2f972f18c4dc5b\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/syncObserver/observer.js\":\"234b286dd02595ef\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/syncObserver/reconcile.js\":\"85da87ca5f8bdbc0\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/timingMetrics.js\":\"f597c155ded4ed90\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/treeQueries.js\":\"2a670ab25b9a583b\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/txEngine.js\":\"fea2a9493f3b9ba1\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/txSnapshots.js\":\"6286637a51572254\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/typedBlockQuery.js\":\"70873e3955dec906\",\"/knowledge-medium/pr-preview/pr-1932/src/data/internals/undoManager.js\":\"a0c3eb63a8656b90\",\"/knowledge-medium/pr-preview/pr-1932/src/data/invalidation.js\":\"e3d11dbfab7664e4\",\"/knowledge-medium/pr-preview/pr-1932/src/data/kernelDataExtension.js\":\"b52c07d84abf9e31\",\"/knowledge-medium/pr-preview/pr-1932/src/data/kernelPage.js\":\"f50b3a9e0e888bbb\",\"/knowledge-medium/pr-preview/pr-1932/src/data/kernelValuePresetCores.js\":\"855446421513fcec\",\"/knowledge-medium/pr-preview/pr-1932/src/data/localDbCorruptionSignal.js\":\"ec28f3f1fef99e47\",\"/knowledge-medium/pr-preview/pr-1932/src/data/localDbStorage.js\":\"42c0fc1d54aa2976\",\"/knowledge-medium/pr-preview/pr-1932/src/data/localDbVfs.js\":\"2ea41277de3322e5\",\"/knowledge-medium/pr-preview/pr-1932/src/data/localSchema.js\":\"68c61e3ea13b1828\",\"/knowledge-medium/pr-preview/pr-1932/src/data/maintenance.js\":\"855dc83491444d8e\",\"/knowledge-medium/pr-preview/pr-1932/src/data/mergeProperties.js\":\"fa4a96814889a23a\",\"/knowledge-medium/pr-preview/pr-1932/src/data/metricsConsoleHook.js\":\"bf7b73cf97bbc3d6\",\"/knowledge-medium/pr-preview/pr-1932/src/data/migrationsPage.js\":\"560cda6e98e66e14\",\"/knowledge-medium/pr-preview/pr-1932/src/data/mutators.js\":\"1e65245a2cb1ab23\",\"/knowledge-medium/pr-preview/pr-1932/src/data/orderKey.js\":\"cc1ee07517787cfe\",\"/knowledge-medium/pr-preview/pr-1932/src/data/orderKeyPlacement.js\":\"a6f008804660e69a\",\"/knowledge-medium/pr-preview/pr-1932/src/data/outlineSurface.js\":\"4c80a94297da79fe\",\"/knowledge-medium/pr-preview/pr-1932/src/data/pendingEditorContent.js\":\"bb9475e7ede7d009\",\"/knowledge-medium/pr-preview/pr-1932/src/data/pendingUploadsSql.js\":\"d841efc5430925ea\",\"/knowledge-medium/pr-preview/pr-1932/src/data/pluginStateExtensions.js\":\"abbb85c666704b35\",\"/knowledge-medium/pr-preview/pr-1932/src/data/powerSyncLogger.js\":\"3124e1f73b7f0a81\",\"/knowledge-medium/pr-preview/pr-1932/src/data/projectorRuntime.js\":\"857f9d6494d2a1d9\",\"/knowledge-medium/pr-preview/pr-1932/src/data/properties.js\":\"1769c0fab5b8427c\",\"/knowledge-medium/pr-preview/pr-1932/src/data/propertiesPage.js\":\"52d31e8cf202715f\",\"/knowledge-medium/pr-preview/pr-1932/src/data/propertyChildren.js\":\"44f385968ca2b38b\",\"/knowledge-medium/pr-preview/pr-1932/src/data/propertyDefinitionFanout.js\":\"05e379fa09a713f0\",\"/knowledge-medium/pr-preview/pr-1932/src/data/propertyDefinitionMetadata.js\":\"71a700f69c2a2877\",\"/knowledge-medium/pr-preview/pr-1932/src/data/propertyDefinitionRegistry.js\":\"24ea98b129c4e91a\",\"/knowledge-medium/pr-preview/pr-1932/src/data/propertyDisplayMode.js\":\"a51f44c28bf2e371\",\"/knowledge-medium/pr-preview/pr-1932/src/data/propertyRowCreation.js\":\"60ce6ac0763d5692\",\"/knowledge-medium/pr-preview/pr-1932/src/data/propertySchemaCreation.js\":\"bd698da5d73205d0\",\"/knowledge-medium/pr-preview/pr-1932/src/data/propertySeeds.js\":\"df83160ae6495dbb\",\"/knowledge-medium/pr-preview/pr-1932/src/data/recentsPage.js\":\"388782d3186cfe21\",\"/knowledge-medium/pr-preview/pr-1932/src/data/refTargetComparableProperty.js\":\"4ae8e1d1391d3a3e\",\"/knowledge-medium/pr-preview/pr-1932/src/data/referenceBlock.js\":\"66037d8d7a46e39d\",\"/knowledge-medium/pr-preview/pr-1932/src/data/rejectedUploads.js\":\"a03ad9788b13296d\",\"/knowledge-medium/pr-preview/pr-1932/src/data/releasePowerSyncConnection.js\":\"7def68c57343c03c\",\"/knowledge-medium/pr-preview/pr-1932/src/data/repo.js\":\"e8e33b29a3d94ba6\",\"/knowledge-medium/pr-preview/pr-1932/src/data/repoProvider.js\":\"34a52b1596151b65\",\"/knowledge-medium/pr-preview/pr-1932/src/data/rowProperty.js\":\"84759561d67c5f94\",\"/knowledge-medium/pr-preview/pr-1932/src/data/searchFilter.js\":\"519fc1d62cf6fa0e\",\"/knowledge-medium/pr-preview/pr-1932/src/data/seedIdentityLedger.js\":\"ed77cb0431b74ff9\",\"/knowledge-medium/pr-preview/pr-1932/src/data/stateBlocks.js\":\"b1776dc435934c50\",\"/knowledge-medium/pr-preview/pr-1932/src/data/structuralEditPolicy.js\":\"d5eb08bfcf3f06c2\",\"/knowledge-medium/pr-preview/pr-1932/src/data/structuralInsert.js\":\"5cf5439882ac107f\",\"/knowledge-medium/pr-preview/pr-1932/src/data/subtreeDelete.js\":\"d2736daa1c2d3649\",\"/knowledge-medium/pr-preview/pr-1932/src/data/syncStreamLock.js\":\"f732e092d3646c97\",\"/knowledge-medium/pr-preview/pr-1932/src/data/syncedTableSqlRecognizer.js\":\"74115312b559a275\",\"/knowledge-medium/pr-preview/pr-1932/src/data/syncedTableWriteGuard.js\":\"c6000a3825444570\",\"/knowledge-medium/pr-preview/pr-1932/src/data/targets.js\":\"ae4f54df21f4025f\",\"/knowledge-medium/pr-preview/pr-1932/src/data/typeColors.js\":\"7d86bfaed3831682\",\"/knowledge-medium/pr-preview/pr-1932/src/data/typeDefinitionMetadata.js\":\"ef6a7cb24d4fd311\",\"/knowledge-medium/pr-preview/pr-1932/src/data/typeDefinitionRegistry.js\":\"737d70801a6ec261\",\"/knowledge-medium/pr-preview/pr-1932/src/data/typeExtraction.js\":\"649cea30a875c5af\",\"/knowledge-medium/pr-preview/pr-1932/src/data/typeInitialValues.js\":\"d5adcf5a80469a89\",\"/knowledge-medium/pr-preview/pr-1932/src/data/typePropertyGroups.js\":\"b12ffa316b11439e\",\"/knowledge-medium/pr-preview/pr-1932/src/data/typeSeeds.js\":\"beed6c65443a8bb1\",\"/knowledge-medium/pr-preview/pr-1932/src/data/typeTagger.js\":\"f11ac94e81f86ef4\",\"/knowledge-medium/pr-preview/pr-1932/src/data/typedRecords.js\":\"a9e7a2a5a7d0abe8\",\"/knowledge-medium/pr-preview/pr-1932/src/data/typesPage.js\":\"452c5942f95479b3\",\"/knowledge-medium/pr-preview/pr-1932/src/data/userPrefs.js\":\"8cf1d81cf1faf435\",\"/knowledge-medium/pr-preview/pr-1932/src/data/userSchemasService.js\":\"7b6a9d199d0c5206\",\"/knowledge-medium/pr-preview/pr-1932/src/data/userTypesService.js\":\"e965fd1f211c0d88\",\"/knowledge-medium/pr-preview/pr-1932/src/data/valuePresetRegistry.js\":\"e4da428129440ef2\",\"/knowledge-medium/pr-preview/pr-1932/src/data/visibleChildren.js\":\"228a73111182d30e\",\"/knowledge-medium/pr-preview/pr-1932/src/data/workspaceConversion.js\":\"2bd04f26ff5bf73f\",\"/knowledge-medium/pr-preview/pr-1932/src/data/workspaceFirstSync.js\":\"7c9ba77b660bb14e\",\"/knowledge-medium/pr-preview/pr-1932/src/data/workspaceIdNamespace.js\":\"1992c51438924e66\",\"/knowledge-medium/pr-preview/pr-1932/src/data/workspaceSchema.js\":\"2102bfd87c7c9725\",\"/knowledge-medium/pr-preview/pr-1932/src/data/workspaces.js\":\"5d28f4365c1e1128\",\"/knowledge-medium/pr-preview/pr-1932/src/data/writeAheadLog.js\":\"b22c9bdb524d0f9e\",\"/knowledge-medium/pr-preview/pr-1932/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1932/src/editor/BlockPasteShellDecorator.js\":\"07190801c8ae7a85\",\"/knowledge-medium/pr-preview/pr-1932/src/editor/atTrigger.js\":\"f1a52cfd4e1e84a5\",\"/knowledge-medium/pr-preview/pr-1932/src/editor/autocomplete.js\":\"d464c0289ae051ab\",\"/knowledge-medium/pr-preview/pr-1932/src/editor/codeMirrorExtensions.js\":\"eef48d1ce4f7c954\",\"/knowledge-medium/pr-preview/pr-1932/src/editor/contentFlush.js\":\"b79a3116082c170e\",\"/knowledge-medium/pr-preview/pr-1932/src/editor/defaultInteractions.js\":\"1385447943b4ba27\",\"/knowledge-medium/pr-preview/pr-1932/src/editor/editSettleSignal.js\":\"2d639f2016d6922d\",\"/knowledge-medium/pr-preview/pr-1932/src/editor/insertImage.js\":\"f67b4fc7038bfd24\",\"/knowledge-medium/pr-preview/pr-1932/src/editor/referenceCompletionRange.js\":\"c9432bf267699eb3\",\"/knowledge-medium/pr-preview/pr-1932/src/editor/referenceTargetTypes.js\":\"5d546e1f43307a7d\",\"/knowledge-medium/pr-preview/pr-1932/src/editor/syntaxContext.js\":\"90f82a8448c6486d\",\"/knowledge-medium/pr-preview/pr-1932/src/editor/triggerMatch.js\":\"cd1ab654ac72619b\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/AppRuntimeProvider.js\":\"2726b750dda357a9\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/BlockFocusShellDecorator.js\":\"c568070a2bc4d5fd\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/ExtensionRenderBoundary.js\":\"34d82ad4bcf5e4b9\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/PanelContentRecovery.js\":\"c815f0cc551f56fa\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/apiCatalog.js\":\"e2721ec870755735\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/appRuntimeController.js\":\"19fc384ffe082ac6\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/approveExtensionHere.js\":\"9ae7e2f6b689bc2f\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/armedCutAppMount.js\":\"b7dd6501181998ff\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/batchableKeyedStore.js\":\"33f5ad101f97de3e\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/blockInteraction.js\":\"611c7e5cf1f3a5de\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/blockSelectionAction.js\":\"de5f58cf6060cb52\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/buildApprovalRecord.js\":\"e37ca8f5dc9318a9\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/compileExtensionModule.js\":\"c9c8b18b44820bdd\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/compiledModuleCache.js\":\"5f26b06355d00e13\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/continuousGestures.js\":\"c3ee79a753fc0726\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/core.js\":\"a87fcff2c5e7af48\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/defaultRenderers.js\":\"e12eca7466a3b106\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/definitionFanoutAppMount.js\":\"67c3624c2b428d0f\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/dialogAppMount.js\":\"a5414a79a35e5baf\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/dynamicExtensionSeeds.js\":\"0214436412ffe424\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/dynamicExtensions.js\":\"7a047bd2abf84c66\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/exampleExtensions.js\":\"84e6af177b18152c\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/extensionApprovalStatus.js\":\"d0c3ea2eee706d70\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/extensionImportPolicy.js\":\"ff386c964bc493d0\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/extensionLoadErrorToast.js\":\"99a144091f5282df\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/extensionLoadErrors.js\":\"93a688aed32ac490\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/extensionLookup.js\":\"93468a967e497496\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/extensionToggles.js\":\"5e924b4dd6f963be\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/extensionUtilitiesCss.js\":\"0cb2a8268f984da0\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/kernelPageDeletionGuard.js\":\"af3489d56baf456d\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/liveRuntime.js\":\"b931781167e60f0d\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/normalizeExtensionSource.js\":\"e1c17d4e090afdf4\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/openExtensionsSettings.js\":\"79afd84ae5cd1dad\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/overridesCache.js\":\"8eccdeec22b66310\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/pluginIds.js\":\"b0d4ee77a0bc1546\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/processorRejectionToast.js\":\"4829bdea6555d7d8\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/runtimeActions.js\":\"b6ee8c6000422ea7\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/runtimeContext.js\":\"53fedd9ed14436a5\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/staticAppExtensions.js\":\"cb0fa28f99ed7390\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/staticDataExtensions.js\":\"bb59590869cc056a\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/toastAppMount.js\":\"a9ecbbbd6ab0a01e\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/transpileExtension.js\":\"a234a640092f0959\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/useOverrides.js\":\"21d3c0a699bbe380\",\"/knowledge-medium/pr-preview/pr-1932/src/extensions/useShortcutSurfaceActivations.js\":\"29ffbd411782be1a\",\"/knowledge-medium/pr-preview/pr-1932/src/facets/discoverToggleTree.js\":\"5a1d090dfc301654\",\"/knowledge-medium/pr-preview/pr-1932/src/facets/facet.js\":\"190d7d3e78546471\",\"/knowledge-medium/pr-preview/pr-1932/src/facets/resolveAppRuntime.js\":\"acb3f22de631e8c6\",\"/knowledge-medium/pr-preview/pr-1932/src/facets/runtimeEvents.js\":\"1add71458531be54\",\"/knowledge-medium/pr-preview/pr-1932/src/facets/togglable.js\":\"efb0bc698aa69f60\",\"/knowledge-medium/pr-preview/pr-1932/src/facets/variantFacet.js\":\"7a907bd0f3bda461\",\"/knowledge-medium/pr-preview/pr-1932/src/facets/verbFacet.js\":\"296ffc182347f8c8\",\"/knowledge-medium/pr-preview/pr-1932/src/hooks/block.js\":\"eacdcedb31de197c\",\"/knowledge-medium/pr-preview/pr-1932/src/hooks/focusedChild.js\":\"0ccacc00d4e6a61f\",\"/knowledge-medium/pr-preview/pr-1932/src/hooks/propertySchemas.js\":\"b765a2fc71ced5fb\",\"/knowledge-medium/pr-preview/pr-1932/src/hooks/typeRegistry.js\":\"b8b268def9b74650\",\"/knowledge-medium/pr-preview/pr-1932/src/hooks/useAncestorCrumbs.js\":\"d104add08fed6d5a\",\"/knowledge-medium/pr-preview/pr-1932/src/hooks/useAutocompleteListbox.js\":\"659e082dcbec54d7\",\"/knowledge-medium/pr-preview/pr-1932/src/hooks/useDebouncedSearch.js\":\"9d9e1effbdbcd6c6\",\"/knowledge-medium/pr-preview/pr-1932/src/hooks/useDebouncedValue.js\":\"2cf3b92bd5bad095\",\"/knowledge-medium/pr-preview/pr-1932/src/hooks/useFacetValue.js\":\"3cf468a3970fd1b7\",\"/knowledge-medium/pr-preview/pr-1932/src/hooks/useIsFocalRender.js\":\"c3140a6634a221dc\",\"/knowledge-medium/pr-preview/pr-1932/src/hooks/useIsReadOnly.js\":\"5828eca8295b2316\",\"/knowledge-medium/pr-preview/pr-1932/src/hooks/useMaterializeBacklog.js\":\"4633b2ba384ebb44\",\"/knowledge-medium/pr-preview/pr-1932/src/hooks/useMinuteClock.js\":\"c3a6f13dbe648651\",\"/knowledge-medium/pr-preview/pr-1932/src/hooks/usePanelLayoutProjection.js\":\"e0573948a5b6ab40\",\"/knowledge-medium/pr-preview/pr-1932/src/hooks/usePendingInvitations.js\":\"8afe7bd5b842a6ce\",\"/knowledge-medium/pr-preview/pr-1932/src/hooks/useRendererRegistry.js\":\"8def4e7115f73b87\",\"/knowledge-medium/pr-preview/pr-1932/src/hooks/useRetainedFieldRows.js\":\"2b6e5d4fbd64f29d\",\"/knowledge-medium/pr-preview/pr-1932/src/hooks/useWorkspaces.js\":\"aac440eed710d9a3\",\"/knowledge-medium/pr-preview/pr-1932/src/lib/utils.js\":\"f6a4070435d089c9\",\"/knowledge-medium/pr-preview/pr-1932/src/main.js\":\"244e5097b2800fe5\",\"/knowledge-medium/pr-preview/pr-1932/src/markdown/MarkdownImage.js\":\"9ca82f8926275679\",\"/knowledge-medium/pr-preview/pr-1932/src/markdown/blockSeparators.js\":\"3187f6605b042174\",\"/knowledge-medium/pr-preview/pr-1932/src/markdown/context.js\":\"b360f16bece3d455\",\"/knowledge-medium/pr-preview/pr-1932/src/markdown/defaultMarkdownExtension.js\":\"2e233b222b206026\",\"/knowledge-medium/pr-preview/pr-1932/src/markdown/extensions.js\":\"16d8160dc841cfdd\",\"/knowledge-medium/pr-preview/pr-1932/src/markdown/renderMarkdownHtml.js\":\"ab7477fee1d4779c\",\"/knowledge-medium/pr-preview/pr-1932/src/minimal-editor.js\":\"33b59ccc3b254e93\",\"/knowledge-medium/pr-preview/pr-1932/src/paste/armedCut.js\":\"9995198673fd7500\",\"/knowledge-medium/pr-preview/pr-1932/src/paste/captureMediaVerb.js\":\"f3bf788fbe33027d\",\"/knowledge-medium/pr-preview/pr-1932/src/paste/clipboard.js\":\"a0cf440fc2c5aacc\",\"/knowledge-medium/pr-preview/pr-1932/src/paste/decision.js\":\"5531885daef5a9fc\",\"/knowledge-medium/pr-preview/pr-1932/src/paste/operations.js\":\"ede773dd5d76d0a7\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/account-header/AccountHeaderItem.js\":\"1521eb228c8c78e9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/account-header/index.js\":\"c9b242369494a10b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"48a95cd5a477c46b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-dispatch-companion/askAgent.js\":\"54fbe4ccc934c766\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-dispatch-companion/askedStore.js\":\"682d4dc7fe49b639\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"37e7767fd72a9d82\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-dispatch-companion/chipState.js\":\"b877042e55dd9c31\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-dispatch-companion/dataExtension.js\":\"ea5a502ef127d325\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-dispatch-companion/index.js\":\"7c479f30c50c184c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"f615d103d17a5938\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-dispatch-companion/retryAgent.js\":\"1245746e2f046f27\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-dispatch-companion/schema.js\":\"cbe6ba26e22f8979\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/AgentTokensDialog.js\":\"7290bbd8fcf0699a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/BridgePairingDialog.js\":\"d66720959b03bd99\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/addMedia.js\":\"a718c6ff917cbf38\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/agentViews/backlinks.js\":\"bb2d517781c9079a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/agentViews/block.js\":\"96a9d70e43636d5f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/agentViews/context.js\":\"7298192f7f84629f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/agentViews/displayIds.js\":\"2f8e74d0dfc5f91c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/agentViews/index.js\":\"f701ce91f2356305\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/agentViews/outline.js\":\"c38d75ec9b5994e6\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/agentViews/properties.js\":\"e46eb22b5a4a4120\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/agentViews/refs.js\":\"11ca068cb46282b8\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"826b830e7783821e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/agentViews/search.js\":\"63c15c18ba381bd6\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/agentViews/shared.js\":\"afdba48a9a1bad53\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"1c4437e9ec7671cf\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/agentViews/text.js\":\"e0710d50b88e8c74\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/agentWrites.js\":\"270791c009ecc3c0\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/authoringCatalog.js\":\"746cf5112a1197b7\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/blockRefTargets.js\":\"4d68c5b51e9ad502\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/bridge.js\":\"59d2913d5e5f7bda\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/bridgeLoop.js\":\"7244b63d181061e2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/changeHistory.js\":\"afe39f32e95ee9fb\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/commands.js\":\"8cf33efc9d4770c9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/commentsCommands.js\":\"01ec0dc8539c84bd\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/dataExtension.js\":\"7a8234ce8c706f3b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/dataModelGuide.js\":\"1d8168e7003209ba\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/dayPropertyInputs.js\":\"ad523235701364b4\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/describeRuntime.js\":\"bfbebdea83456773\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/extensionLint.js\":\"f628f9336b08f78a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/grainAudit.js\":\"934332228266fe2c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/healthCommand.js\":\"da044672bb37d713\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/index.js\":\"9369e61efd164a76\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/presetIdentity.js\":\"837e56d01ca9205f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"fc148d3107d2dd36\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/readMedia.js\":\"cb12f8e8679272a6\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/schema.js\":\"3315b3976defdcd8\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/serialization.js\":\"3af342be0312f096\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/targets.js\":\"3ecfafb4d55c3808\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/tokens.js\":\"1ae6d5ec2734f230\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/watchEvents.js\":\"115530698afe55fd\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/workspaceGuard.js\":\"9c670f162df618c8\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/agent-runtime/writeCommands.js\":\"f42aa50626de201d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/alias/AliasCollisionToast.js\":\"a55fa2654145026a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/alias/DuplicateNameBanner.js\":\"89196f09f692913a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/alias/collisionMerge.js\":\"6842dc93ed5831f0\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/alias/dataExtension.js\":\"bc037ec96b8b17d6\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/alias/index.js\":\"be9cfa25d1cca7ee\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/alias/mergeCollisionAction.js\":\"5a162196fee6a554\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/alias/pageStyling.js\":\"11585a344fb1ede4\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/alias/rejectionToast.js\":\"008fb94abe753375\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/alias/syncProcessor.js\":\"a52e1ef8bed536ab\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/actions.js\":\"bd6e482721493385\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/addComment.js\":\"2cc7bf53b232b640\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/anchor.js\":\"4a95c11555535671\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/anchorState.js\":\"7de3949f6a2373ca\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/commentLinks.js\":\"225db085a15497bd\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/commentTargetPicker.js\":\"9213bb89aa1171df\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/confirmThreadDeletion.js\":\"72572df6142e310c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/container.js\":\"bf65b7e5c958b29b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/dataExtension.js\":\"19d3a15355f3b53e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/deleteComment.js\":\"c5115d1dbd6e96a9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/highlights.js\":\"962166dfaedf3796\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/index.js\":\"65cee579a6066082\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/linkedCommentsPill.js\":\"327311ae094a8f70\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/margin.js\":\"a376fe318cee3fcd\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/marginAnchorLinks.js\":\"ee76166f10641872\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/marginSchema.js\":\"dfbcba31a9e53eb5\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/newComment.js\":\"1274ccd60591c588\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/placement.js\":\"43724e13f3d89d07\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/queries.js\":\"6d3a2f0765132f7c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/quotePosition.js\":\"f8c0f9cf284ad746\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/quotedIn.js\":\"1b78ae2b748e7abf\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/quotedRange.js\":\"8d85429b6cb1d6d8\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/rangeRefs.js\":\"489d061bfd262491\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/readHighlights.js\":\"739fc9d33d14779c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/readSelection.js\":\"da8c561a884e29d9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/readSelectionUi.js\":\"ed855c73a3894fe5\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/reanchor.js\":\"563510039051e2fd\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/schema.js\":\"9e5391049dfb8586\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/scope.js\":\"e6a4803b2931970b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/scopeThreads.js\":\"04ad44d8b7da6641\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/splitRetarget.js\":\"9fb061ba2a21235e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/suggestionCard.js\":\"f89d8a8a43b9778e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/suggestions.js\":\"ec000090cbf3564a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/summaries.js\":\"2f97185eaa957c7b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/summaryBatch.js\":\"a2fc4413892a1a97\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/surface.js\":\"ce123ef946785f31\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/threadNavigation.js\":\"81b705136afdd4df\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/threads.js\":\"2d781252798aba7c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/ui.js\":\"5273b9dfe7d4870e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/annotations/uiStore.js\":\"0f2c10359ad30b78\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/app-intents/appIntents.js\":\"8f02834e28c95ad0\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/app-intents/index.js\":\"d74b3ec0c4016ab1\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/app-update-prompt/index.js\":\"3d792c7f74c1b131\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/app-update-prompt/status.js\":\"b559ac1bc06e98aa\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"cea4251c02f8d5aa\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/MediaBlockRenderer.js\":\"94cf947e8f4a0ca6\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/MediaDownLaneReplicator.js\":\"99e76c83e7c67c50\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/MediaUploadReconciler.js\":\"a34816cd70cd54f0\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/assetDownLane.js\":\"253718e178ed8a34\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/assetResolver.js\":\"f816d50cf4a4fb4c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/assetUpload.js\":\"a3623137dda71e5c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/attachmentCleanerIO.js\":\"35a27d8f9ddcee91\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/audit/supabaseAuditIO.js\":\"1b723d1e584f36b8\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/blobStore.js\":\"9be2d57416530b0f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/browserMedia.js\":\"39e77f68b3660a1c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/byteStore.js\":\"75a2b4ea5b09b066\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/cleanerIO.js\":\"f39daf2816cd1da1\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/cleanupAttachments.js\":\"ee2a207ef475f5e8\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/dataExtension.js\":\"a1619e0ebfe33aaa\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/downLane.js\":\"1b577a2d87d1d5f0\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/index.js\":\"be7b36ed8f42ff68\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/insertImageContribution.js\":\"fb17417e7bb33bd2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/laneArming.js\":\"0be157d244ebcf62\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/laneLock.js\":\"2834f9df9f8f3417\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/mediaBlock.js\":\"ce6c5806a2ed914a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/mediaCapture.js\":\"627154cc9cd1fe0a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/mediaLanes.js\":\"9b76de25564e7511\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/mediaViewers.js\":\"a4bbef577ca7fc5e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/mediaViewersFacet.js\":\"d9e1c1037e2b5d49\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/pasteCapture.js\":\"79f5ab5303a59b85\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/resolver.js\":\"f4374241d99857cc\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/retryUploadsAction.js\":\"7fb5b4dac0749bee\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/storagePaths.js\":\"11315e8cebf33fcd\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/uploadDrain.js\":\"4db4e91ba7c02171\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/uploadLaneStatus.js\":\"6181d368bfd611b0\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/uploadReconcile.js\":\"189e23e53b595887\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/uploadRecovery.js\":\"6291482c14580c8d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/uploadStore.js\":\"d7ccb14f9c591beb\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/attachments/useAssetObjectUrl.js\":\"9470295cfefd4ba2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"3a3ef95ccccd19a1\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks-view/BacklinksViewSection.js\":\"41e86401c1cce74b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks-view/facet.js\":\"a31e4be09e477504\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks-view/index.js\":\"80a4fd13a77d2c83\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks-view/prop.js\":\"7bcbced6bb1076e6\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/BacklinkFilters.js\":\"e21560b8200c495a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"3830cf554669c317\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/BlockEntry.js\":\"e15b95eba7abba19\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/LinkedReferences.js\":\"2ce74d44e0dac1f2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"0b76e5f86cdbe8c8\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/dailyNoteDefaults.js\":\"a9aec1e233edc144\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/dataExtension.js\":\"07c3bb75d9281189\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/edgeExclusions.js\":\"2e2d622efe8389b7\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/filterProperty.js\":\"652fd14fdccf986a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/index.js\":\"9e78f7866e38428d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"6dbcaad7ab21d183\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/inline-counts/applies.js\":\"a1fef4693096d18c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/inline-counts/countQuery.js\":\"223649967e7e92b7\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/inline-counts/expansionStore.js\":\"b0b6cf16217aeb98\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/inline-counts/index.js\":\"5b369c8bb64528de\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"f5cfc71114a5055f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/presentationInvalidation.js\":\"a924a91002041c19\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/propertyEditorOverride.js\":\"18aeb141249eed90\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/propertyFilter.js\":\"8377ef1a6349ecb2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/query.js\":\"433561e4f9197eba\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/resolveFilter.js\":\"420f72ee52f3af0b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/sourceBatch.js\":\"4aa30ee71bdca016\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/sources.js\":\"fdfee7cb968887db\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/useBacklinks.js\":\"cc987fa95d603611\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"d2f4b8694b96a1a9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/birthday/BirthdayCelebration.js\":\"eb46f8579d46d698\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/birthday/BirthdayOverlay.js\":\"c264c7efcd1c5a30\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/birthday/gate.js\":\"04b3fbc4c3f174c2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/birthday/index.js\":\"47913e0a8027496c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/birthday/wolfTheme.js\":\"e373b32c760507d7\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/block-drag/BlockDragLayer.js\":\"f7a5e2511f2bf106\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/block-drag/dragController.js\":\"2932a8a6756a854b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/block-drag/dropTarget.js\":\"ac70418e18c74cde\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/block-drag/index.js\":\"71e34eb15fdbd14b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/block-drag/projection.js\":\"c73aa2ccfe6e0f8e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/block-info/BlockMetaCard.js\":\"8ef76cb9b034a1f2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/block-info/index.js\":\"685fc425830c99a8\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/block-tagging/AddTagDialog.js\":\"df6c77caaa1776df\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"5796f510e747f465\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/block-tagging/TagNameIssueHint.js\":\"8a20e1242fb154ec\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/block-tagging/addTagAction.js\":\"1b179afc5b8ff6da\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/block-tagging/appendTag.js\":\"62b427d61b3c4a67\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/block-tagging/config.js\":\"ce099121cd50d553\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/block-tagging/dataExtension.js\":\"d2d7e9d6aec7dac1\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/block-tagging/index.js\":\"4c43bd3f5f7561a1\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/block-tagging/propertyEditorOverride.js\":\"1d491264f2b591de\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/breadcrumbs/BreadcrumbList.js\":\"66ba34ae07e4de8f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"6abc989bc53e1328\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/breadcrumbs/Breadcrumbs.js\":\"43f9f39bc4b57bbe\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"4eac10eb023d6616\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"4d305ccaa872fd11\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/breadcrumbs/index.js\":\"f008f6ab00b4b0a7\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"959e23d8006ac04a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/character-counter/CharacterCountItem.js\":\"041170932ac77b97\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/character-counter/ProfilePropertyEditor.js\":\"281c2739b8709d9b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/character-counter/actions.js\":\"d29bfb58d240700f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/character-counter/blockType.js\":\"e4a665bf4d5496b8\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/character-counter/charCount.js\":\"6651c597dd420eb3\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/character-counter/dataExtension.js\":\"30fb1f8e1dc7f7a6\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/character-counter/index.js\":\"1fdde769877b62e2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/character-counter/profiles.js\":\"9772c0a931e5733c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/character-counter/properties.js\":\"75fe08321b43d9cf\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/character-counter/subtree.js\":\"21d6a8262ec473c3\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/character-counter/textCounts.js\":\"8e586705bb78ce24\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/colemak-keybindings/index.js\":\"3d739dcef06494db\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/command-palette/CommandPalette.js\":\"8987f8ad43ad51de\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/command-palette/HeaderItem.js\":\"10de6fc26e3779df\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/command-palette/context.js\":\"773299f26a36080b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/command-palette/index.js\":\"6efcf880eaa32711\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/command-palette/selection.js\":\"9496538b61c6713c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/command-palette/toggleStore.js\":\"c3f99bef1b286333\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/command-palette/useCommandPaletteActions.js\":\"b42ce97fb8a3296f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/contributors/ContributorBadges.js\":\"d130352b772f7b6d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/contributors/ProfilePicture.js\":\"418f78f44d1e03d4\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/contributors/author.js\":\"98c0aea12ea1d7f8\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/contributors/codeMirrorExtensions.js\":\"33036b0461789fbf\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/contributors/dataExtension.js\":\"2c8624ad0688212e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/contributors/index.js\":\"382f03f54c054e52\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/contributors/mentionAutocomplete.js\":\"d37e687ff238e1c3\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/contributors/processor.js\":\"5ccd477f15ea09e9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/contributors/profiles.js\":\"c842971fc036967d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/contributors/queries.js\":\"25d2ce894c1d5999\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/contributors/schema.js\":\"1f02d6b1f8bdfc7e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/contributors/useCommentAuthor.js\":\"567de0c904c8398a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"292a21d8e8de2be2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/cursor-follows-scroll/followOrigin.js\":\"3bf5f3fdbc4a62c3\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/cursor-follows-scroll/index.js\":\"9e966b947867825b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"a64c2217a40b7982\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"d33ac69f41c73e0f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/CalendarGrid.js\":\"33f2d5988bb6473d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/DailyNotePicker.js\":\"80cf679ed32c07e2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"18f8f3294196d8e6\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/DateNavDecorator.js\":\"8cbf769fa2dd104d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/DateScrubOverlay.js\":\"dad839526f295eb5\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/DayPropertyControl.js\":\"a77284355f095b26\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/DayValueReferenceControl.js\":\"01720cdde98f1f18\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/HeaderItem.js\":\"2b1407c805b45964\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/ReschedulePicker.js\":\"4eca55130efc0227\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/SpreadDatesDialog.js\":\"0be2508e701b9a5c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/actions.js\":\"ac417500e4040b92\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/blockDateAdapter.js\":\"ac8289d84f423019\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/calendar.js\":\"b66bf7f09fe6e20a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/dailyNotes.js\":\"4881c2fea13c99f8\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/dataExtension.js\":\"c6801b5461933848\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/dateScrubActions.js\":\"0f29ca24ddc27cb4\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/dateScrubGesture.js\":\"23b811e8309b67aa\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/dateScrubGestureActions.js\":\"cbf0049a328f3e34\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/dateScrubRecognizer.js\":\"ff50e08eaedc1e51\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/dayProperty.js\":\"c2c402b08dfafc53\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"0d6cbb41c77bc17e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/deletionGuard.js\":\"214d77c0c0081345\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/dueQuery.js\":\"64d5d4b801568c6a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/index.js\":\"63849c4043a8b39c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/landing.js\":\"9bfb781093112bf3\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/localSchema.js\":\"f261e763410781c9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/referenceDateAdapter.js\":\"9c9eed06098c6760\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/rescheduleAction.js\":\"5afe148a2d74f342\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/schema.js\":\"25da17f2f2e7d6fa\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/spreadBlockDates.js\":\"0331c5816ddbeb4e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/spreadDatesAction.js\":\"809824dad072cafd\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/today.js\":\"12b765215f32c36c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"014cebbe8733c605\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"833290d49d257ab1\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/data-integrity/audit.js\":\"5292bc874c7de4e7\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/data-integrity/auditAction.js\":\"972e4dcfa1742f13\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/data-integrity/auditRanges.js\":\"31117827b849828e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/data-integrity/diagnosticsSource.js\":\"2410b36a54f0b7fe\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/data-integrity/divergenceScan.js\":\"07381fce85afbf97\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/data-integrity/index.js\":\"c8a82e8761cc75e9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/data-integrity/propertyChildrenChecks.js\":\"5ad727bdfd48208a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/data-integrity/referencesMirror.js\":\"20638f6f3a7b3a46\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/data-integrity/rowJson.js\":\"85d0786582bf7c67\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/data-integrity/schedule.js\":\"1c521be1f3ac3d42\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/data-integrity/store.js\":\"d43b9825f1e6276c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/db-maintenance/action.js\":\"354b0ea51348e4ca\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/db-maintenance/index.js\":\"4d84edbfe98bce15\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/db-maintenance/plugin.js\":\"806ac1ed4017b83f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"d36678a58d14a105\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/db-mirror/actions.js\":\"8925b38f1938caaf\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/db-mirror/changeMarker.js\":\"dad83bf2ee0164d9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/db-mirror/diagnostics.js\":\"3b7194aad59497a0\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/db-mirror/fileSystemAccess.js\":\"debe7a7f4ab1493c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/db-mirror/filenames.js\":\"cf2529abd163a6aa\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/db-mirror/index.js\":\"7ba7401c767a25be\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/db-mirror/mirror.js\":\"a0b65662152dd881\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/db-mirror/runLock.js\":\"6b39e7b699c070bb\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/db-mirror/runtimeHealth.js\":\"b7401706f51e1848\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/db-mirror/schedule.js\":\"84e61a4b97a15dfe\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/db-mirror/store.js\":\"7d1ab2a820a8ba03\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/default-themes/index.js\":\"200d092017fca2fb\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/default-themes/themes.js\":\"ac377d530de39827\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/diagnostics/facet.js\":\"c58695f848b3d1ca\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/diagnostics/useDiagnostics.js\":\"336497cb6b04cfd2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/extension-prompts/dismissals.js\":\"128fc7d563f2f5b8\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/extension-prompts/index.js\":\"8af064f10fce7197\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/extension-prompts/status.js\":\"ebc87ea72e0381e8\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/extension-prompts/store.js\":\"9a30dedc4b16654f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"d031673924232db8\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/extensions-settings/ExtensionsSettings.js\":\"36fa51032a2d5c5f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/extensions-settings/actions.js\":\"8b438d4f89ec4a4f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/extensions-settings/config.js\":\"04ae742778ad9953\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/extensions-settings/dataExtension.js\":\"014b466fbfc16a53\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/extensions-settings/effect.js\":\"64b81ec4da059569\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/extensions-settings/index.js\":\"534bedceee56fe6a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/extensions-settings/propertyEditorOverride.js\":\"6601b24de9467af8\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/extensions-settings/useToggleTree.js\":\"ed814337a4427cee\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/extract-type/ExtractTypeDialog.js\":\"d4a90e95321000cc\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"dc67a5557e604951\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/extract-type/PropertyShapePicker.js\":\"419e97f7e985963e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/extract-type/action.js\":\"f1ddb865b1922963\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/extract-type/index.js\":\"cdb350cdf6362eaa\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/find-replace/FindReplaceDialog.js\":\"6517f079164391b4\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/find-replace/HeaderItem.js\":\"88f87e7f33953e11\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/find-replace/dataExtension.js\":\"c56c52ad790e20d9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/find-replace/index.js\":\"b191da4bdba49d1d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/find-replace/search.js\":\"bb4c391b08e70136\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/find-replace/toggleStore.js\":\"7357495bdb648cfb\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/LocationPropertyEditor.js\":\"96b0e2153cfd57ce\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/MapView.js\":\"2384523fa6b0f08f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/blockTypes.js\":\"23e9b0a82221df9c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/codeMirrorExtensions.js\":\"490964b06bc3a85c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/createOrFindPlace.js\":\"684a9c145a048455\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/currentLocation.js\":\"058dfef3674e600d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/dataExtension.js\":\"0b2625f2d8a37acd\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/geoContentDecorator.js\":\"9b6add39db4e999e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/googlePlacesClient.js\":\"093b27b5e299ddf3\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/index.js\":\"990f2720424ea485\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/locationsPage.js\":\"91c9dc983fe2c9cf\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/mapViewport.js\":\"c2753a7ec78d3965\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/pickCurrentLocation.js\":\"8b5839ccc233ebc1\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/placeAutocomplete.js\":\"645a0d1fa06f2e67\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/placeNameCollision.js\":\"c9ab864bdf1188e5\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/properties.js\":\"d5fce295e094f92b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/propertyEditorOverrides.js\":\"24c40050e74bd1a3\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/query.js\":\"f7bf6c731e4fd819\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/geo/usePlaceSearch.js\":\"70c69eae5ba756d3\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"5952ced104db4054\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"45b7f28dd375a768\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"3f3407276d8c7532\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/grouped-backlinks/config.js\":\"7d3af8a6ea4d118c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/grouped-backlinks/dataExtension.js\":\"e284cf32bc75dbb1\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/grouped-backlinks/facet.js\":\"860efa4795525c0b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/grouped-backlinks/grouping.js\":\"7d04cf308b500e17\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/grouped-backlinks/index.js\":\"22104b5a40e940cf\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"65c7bfa0feb0188b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/grouped-backlinks/query.js\":\"36e3c624dbe13f1a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/grouped-backlinks/resolveConfig.js\":\"6879eac2f4698cc6\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"1d5211940ffee069\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"49453a46da828867\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/html-document/HtmlDocumentContent.js\":\"e671bb9208456a0d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/html-document/HtmlFrame.js\":\"31edfa5560238fb3\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/html-document/actions.js\":\"855d1b83cff98bd3\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/html-document/blockType.js\":\"de954eb7e21171e9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/html-document/confirmRunScripts.js\":\"62389f807fa52e9f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/html-document/dataExtension.js\":\"e4bcafad053791ce\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/html-document/frameAnnotations.js\":\"39aebaa86e03e6e2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/html-document/frameDocument.js\":\"171938487adad0a3\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/html-document/frameTheme.js\":\"a420342119ae5062\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/html-document/index.js\":\"7850abe01629a92e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/html-document/scriptConsent.js\":\"37c291ef46408476\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/html-document/sourceMap.js\":\"84a9e5ac9e50fbd0\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/html-document/useDocumentScripts.js\":\"24fecc886d574efe\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/interaction-metrics/index.js\":\"95c0292a72e0039d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/interaction-metrics/record.js\":\"7c5d47afa468f347\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/interaction-metrics/recordStore.js\":\"d6be41a815148172\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/interaction-metrics/responsiveness.js\":\"26df616a54e290a3\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/interaction-metrics/schedule.js\":\"a7f6518808d3f765\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/interaction-metrics/sessionContext.js\":\"d4a0f205506cc393\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"6c07c288fc9bfd94\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"19930f8ef41c9f83\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/keybindings-settings/actions.js\":\"b866c1d623ca8278\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/keybindings-settings/config.js\":\"fd4ee9a538b7f602\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/keybindings-settings/dataExtension.js\":\"1ac76f6ab50491d0\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/keybindings-settings/effect.js\":\"673f388f2fd78ffd\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/keybindings-settings/index.js\":\"ea188a14869b63db\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/keybindings-settings/keyCapture.js\":\"d841ebf8b0d94606\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/keybindings-settings/overrideStore.js\":\"d799c4d8e84f34b0\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"5920bd00193f1832\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/left-sidebar/HeaderItem.js\":\"0c9e24a0cd2b5589\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/left-sidebar/LeftSidebar.js\":\"3b0ed145756ce75b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/left-sidebar/actions.js\":\"eb3ffd5236087317\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/left-sidebar/facet.js\":\"a99a391202db5756\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/left-sidebar/index.js\":\"e36e7e1752d05df1\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/left-sidebar/shortcuts.js\":\"a8d08a4fd15be2c0\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/left-sidebar/toggleStore.js\":\"82b53c742bc9877f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/merge-blocks/MergePicker.js\":\"645c8dfae0841c81\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/merge-blocks/index.js\":\"46ac909029d19304\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/merge-blocks/mergeAction.js\":\"d75f3024d8ef5cff\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/merge-blocks/strategy.js\":\"0974f0cea366794f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/mobile-bottom-nav/Button.js\":\"aa721e445f4faba7\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"5333f251dcd31eb8\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/mobile-bottom-nav/defaultItems.js\":\"eff4ee2011161758\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/mobile-bottom-nav/facet.js\":\"3dfe2f3f2d450977\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/mobile-bottom-nav/index.js\":\"3adfa64e12891cf5\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"a5017542d8dc4b7a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/mobile-keyboard-toolbar/actions.js\":\"c0029f9d75839cb0\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"c6461485d99ba3d7\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/mobile-keyboard-toolbar/facet.js\":\"baf450e053bb15e3\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/mobile-keyboard-toolbar/index.js\":\"cc5c5f93d4267825\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/move-blocks/MoveDestinationPicker.js\":\"e74e26d532e258be\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/move-blocks/blockSubtreeMembership.js\":\"6a3701534794e8c3\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/move-blocks/contextMenuItem.js\":\"bd04fd98b96cc8b8\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/move-blocks/index.js\":\"5510237f318e3294\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/move-blocks/moveAction.js\":\"916efd0e9fd8deb7\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/move-blocks/moveBlocks.js\":\"d1c33d4273b5bb15\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/move-blocks/selectionAfterMove.js\":\"b6139129f9fa2990\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/onboarding/TutorialBanner.js\":\"cf13140881fc0607\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/onboarding/action.js\":\"df830dd7b4f7a16a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/onboarding/bannerDismissal.js\":\"a46a09939a72243f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/onboarding/documents/cheatSheet.js\":\"d63c2f1701047363\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/onboarding/index.js\":\"fa47bce7d1d5a263\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/onboarding/keys.js\":\"df9d88cd5f96ed42\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/onboarding/landing.js\":\"91d3748fb9408e84\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/onboarding/outline.js\":\"5ba8e1fe2517043e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/onboarding/seed.js\":\"84e1400459bf35f9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/perf-monitor/PerfTrendDialog.js\":\"1add1cd1aed622b8\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/perf-monitor/analyze.js\":\"770a6df2de61cf8c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/perf-monitor/diagnosticsSource.js\":\"acc515578d226691\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/perf-monitor/index.js\":\"2dc13d8ffe19cf6e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/perf-monitor/load.js\":\"d0455e25b3b5ebdb\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/perf-monitor/monitorRun.js\":\"42358c79879b8747\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/perf-monitor/schedule.js\":\"81e162d792878f79\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/perf-monitor/series.js\":\"07cce87f103119e3\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/perf-monitor/store.js\":\"a3051825d033b206\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/perf-monitor/trendAction.js\":\"3b8c5ae60e26c70e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/perf-monitor/verdict.js\":\"606c67f3eea77d49\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/plain-outliner/clickToEditAction.js\":\"9cac20378bb4c21c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/plain-outliner/index.js\":\"6f990fb220bad04d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/plain-outliner/interactions.js\":\"0dd582f00f482b2e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"ee7629aab1b44378\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/properties-migration/MigrationGate.js\":\"231d065ea76ad4d2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/properties-migration/MigrationGateDialog.js\":\"59e0c44ef763b9f8\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/properties-migration/action.js\":\"9e5ff95117dc71b0\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/properties-migration/index.js\":\"ccbad3b6008291c5\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/properties-migration/localRunMessage.js\":\"da6dcb3d2487eb3e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/properties-migration/plugin.js\":\"67858ef16b0dfb67\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/properties-migration/progressReport.js\":\"c2bf9c5a57fdfa30\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/properties-migration/sweepProgress.js\":\"70f08a4f559e8503\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/property-rows/FieldRowRenderer.js\":\"dc9b76e52e2a7b3e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/property-rows/ValueRowRenderer.js\":\"6fcf8cc2a5795861\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/property-rows/actions.js\":\"d72cbceb8e296584\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/property-rows/autocomplete.js\":\"9fa0672016b6f5f2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/property-rows/fieldRow.js\":\"9276fc9a83a3b420\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/property-rows/index.js\":\"38cf27e68a9996a5\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/property-rows/referenceWarning.js\":\"3c269a9605ae399f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/property-rows/valueAutocomplete.js\":\"6f63698c9251a554\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/property-rows/valueSchema.js\":\"d34017965f591e32\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/quick-find/HeaderItem.js\":\"69d71660e267b2e8\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/quick-find/QuickFind.js\":\"75a3a1464b46cce5\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/quick-find/index.js\":\"8dd5cc84ec8a870b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/quick-find/recents.js\":\"7fd3a99b5ddc7432\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/quick-find/resultItems.js\":\"b529f6425dd15586\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/quick-find/selection.js\":\"e296c31f3fbb0774\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/quick-find/toggleStore.js\":\"fe2523d96e32f428\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/recents/HeaderItem.js\":\"b3b43bc97cf61208\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/recents/RecentsPageBlockRenderer.js\":\"d10b99651ac5a936\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/recents/grouping.js\":\"bf9ddd1dcba1a3a2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/recents/index.js\":\"6a1513a17c304c44\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/recents/target.js\":\"46c4023020458a7e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/codeMirrorExtensions.js\":\"fa74d291c2d7cd8f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/contentPrefill.js\":\"94a23a1cef367aa0\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/dataExtension.js\":\"9f7b9f1e1b1c2c9d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/index.js\":\"726bcbd89591cb9e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"42f3f95cf5edc942\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/invalidation.js\":\"bd4e91b674d6c7ce\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/localSchema.js\":\"2532877bbfee9f3a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/markdown/blockrefs/index.js\":\"c92dd99e18e8e980\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"46aad5174dd8d22a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/markdown/index.js\":\"d32afd24b42dd35e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/markdown/referenceNode.js\":\"ff22fd8e07985ac2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/markdown/remark-reference-occurrences.js\":\"f2a3ab4b9f8eeec6\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"e014f20e1080a838\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/markdown/wikilinks/index.js\":\"acd88425ca96d9b0\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"c07fe52a8c739f6b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"5dc6fd49d73dae30\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/mergeRetargetProcessor.js\":\"e093bf9be7400981\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/parseFence.js\":\"550befabbac907cc\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/referenceParser.js\":\"d7c656bb1df17cc4\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/referenceProjection.js\":\"674e2457ecefb026\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/referencesProcessor.js\":\"97ec9ebfb3086b5a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/renameProcessor.js\":\"c8309054549874a0\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/references/spanReplacement.js\":\"04ef622a6d097088\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/rich-paste/htmlToOutline.js\":\"ab9b31cfa6605863\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/rich-paste/index.js\":\"4a3b4ac4936ac421\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/rich-paste/normalizeClipboardDom.js\":\"06eba7aa6db4c47e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/rich-paste/pasteDecision.js\":\"a723e7e32b4a6aa7\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/action.js\":\"af895c94a06d328e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/blockIds.js\":\"5441a20db778325c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/content.js\":\"78ebc9021a32c9f4\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/effect.js\":\"f091fa0d72b5017e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/ids.js\":\"2c3e7e906d6b1312\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/import.js\":\"075ae47f654ea2a2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/index.js\":\"83f4378632548a3c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/plan.js\":\"b2fe2a98834816dc\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/plugin.js\":\"9465c8be74139466\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/promotion.js\":\"221834a426a0287d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/properties.js\":\"d22e2731b4928b36\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/references.js\":\"082052a747b75eec\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/report.js\":\"e27213a19fe6e066\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/roamMemo.js\":\"260ab2fdafc257e7\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/runtime.js\":\"9071259e88bc0e05\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/schemaReconciliation.js\":\"952078c319d7dda1\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/srsMarkers.js\":\"1ce4962366682b29\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/todo.js\":\"d01c95749274e74d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/typeCandidates.js\":\"c0bd30f43e36051f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/roam-import/types.js\":\"f8db02d5afc46d27\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/search-health/index.js\":\"bae7722997db8452\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/search-health/store.js\":\"055e4a79c53a0315\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/shortcut-help/HeaderItem.js\":\"ce97c845016e9e80\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"464fd86d31186709\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/shortcut-help/index.js\":\"fb2761618f4c5468\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/shortcut-help/model.js\":\"64c74e8c37fb0ab3\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/shortcut-help/toggleStore.js\":\"cc42380c5031f494\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/shortcut-help/useKeyInspector.js\":\"9235db81b3bfca98\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"f146146005c38214\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/spatial-navigation/ShellDecorator.js\":\"759f3dada47a4bae\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/spatial-navigation/actions.js\":\"27f16fc52f6050d2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/spatial-navigation/exclusionsFacet.js\":\"04815c14d5980fd0\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/spatial-navigation/index.js\":\"77293ab442fb91d8\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/spatial-navigation/shell.js\":\"a0016c0e57075920\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/spatial-navigation/surface.js\":\"ca2ba78f50ff05a1\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/spatial-navigation/walker.js\":\"d7b962ce14cae9c9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-rescheduling/RescheduleToast.js\":\"dc324cd769544730\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-rescheduling/dataExtension.js\":\"1a7d612769c4c473\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-rescheduling/index.js\":\"680d700afea6a1bc\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-rescheduling/indicator.js\":\"7aecfb0853b82273\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-rescheduling/moveSrsState.js\":\"b6f81f0f86ae76ce\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"66c7effa12b8a6c9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-rescheduling/scheduler.js\":\"48ca8b3000bca2ae\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-rescheduling/schema.js\":\"3c0a80bdbd8aab10\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"051fa8aae13b899e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-rescheduling/srsClipboard.js\":\"3400d02322a8dcd0\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"1f0f40b2884d55fd\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-review/DailyNoteReviewHint.js\":\"d03452b4ce27a39e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-review/DeckPicker.js\":\"3a2b50b42c132e3a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-review/ReviewControls.js\":\"fbbf22846c0236cb\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-review/ReviewDeckRenderer.js\":\"cf0c2e283ab10e0c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-review/ReviewSession.js\":\"c4d498cdbf9f6b49\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-review/actions.js\":\"94aa7682ed34b339\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-review/archive.js\":\"66b9b78bce4da29a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-review/dataExtension.js\":\"2dd205503f2c4e04\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-review/deck.js\":\"f205ff1ad72f0707\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-review/dueQuery.js\":\"c07a7e01d41c2726\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-review/gradeDecision.js\":\"ef6d5cc9a0c0532e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-review/index.js\":\"988062dc3bcdb4e9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-review/keyHints.js\":\"34e22269d9c909f9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-review/reviewCardLayout.js\":\"4ea85c8fa8b2148e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-review/reviewProgress.js\":\"f058ada8e5b18a60\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-review/schema.js\":\"499ef2811d731723\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/srs-review/useDueCards.js\":\"6e8674be3814a538\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/startup-metrics/index.js\":\"d26e57bee94fabb1\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/startup-metrics/record.js\":\"b8d1856e00f93710\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/storage-persistence/index.js\":\"4b042239c6cdd8b8\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/storage-persistence/persistenceStatus.js\":\"1ba370f92454a553\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/storage-persistence/requestAction.js\":\"900c4d8b312f75ed\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/supertags/TypeChipsDecorator.js\":\"a678130f17d98bb8\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/supertags/codeMirrorExtensions.js\":\"d52131f63de9e796\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/supertags/index.js\":\"6541e4925f8a000b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/supertags/typeAutocomplete.js\":\"876e8483429f868e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"ab8aa38f061be2c8\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/swipe-quick-actions/actions.js\":\"4080559399197f81\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/swipe-quick-actions/anchor.js\":\"9e05ea11a9c8e8b5\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/swipe-quick-actions/events.js\":\"f8a861555a8f45c4\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/swipe-quick-actions/gestureActions.js\":\"2b379fc4fb8f2fa6\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/swipe-quick-actions/index.js\":\"b08e721650ee7f1d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"ddc90aaee7c083ce\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/sync-metrics/collect.js\":\"d597e28e3a7c290a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/sync-metrics/index.js\":\"a00ab0cdb831eb19\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/sync-metrics/record.js\":\"6f3dcb11d407dab1\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/system-status/RejectionDialog.js\":\"4dd057a6eefb578e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/system-status/SystemStatusHeaderItem.js\":\"63a5d6e6be179980\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/system-status/index.js\":\"6ba3d420c090a555\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/system-status/model.js\":\"18c193dac10275aa\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/system-status/queueCounts.js\":\"8343a3c0d46d2976\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/system-status/rejectedHelpers.js\":\"2823cde03fe9b286\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/system-status/rematerializeAction.js\":\"dfcc463e643cf09d\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/system-status/useHysteresis.js\":\"e003bf7e91abc882\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/ColumnHeaders.js\":\"23bd7d6a93437e2e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/QueryUi.js\":\"5822514a98f8ff19\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/TableLayout.js\":\"df17a7e91e918ccc\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/actions.js\":\"1ab607fc3c69c7e3\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/cellEdits.js\":\"1f956639e17e70f2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/childrenViews.js\":\"5139273d946f4ca2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/columns.js\":\"52890e8ee17e5837\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/controller.js\":\"52232bd582f7783b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/convert.js\":\"6f452167ad7a4976\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/dataExtension.js\":\"9bf8fdaecbc066b9\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/index.js\":\"18cd5c6f6df03343\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/keys.js\":\"23f27fe5b5a4e2e5\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/model.js\":\"d85e00389eed3aa5\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/query/QueryText.js\":\"fdaf0e455989e2f5\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/query/backfill.js\":\"ffd1d6e225bdc695\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/query/completion.js\":\"56ef61ad42a74534\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/query/format.js\":\"7e9ce6026157fe6a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/query/parse.js\":\"dc8934d3986fde3a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/query/queryValue.js\":\"ea0d8dc28da86298\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/query/registrations.js\":\"40ea23a46802c338\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/query/source.js\":\"d0399466767b2444\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/registry.js\":\"51ac13426b69107c\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/rowGutter.js\":\"93f59a24ccd183b2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/rowVerbs.js\":\"3a5e873d70885e7a\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/schema.js\":\"1013567714caa748\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/tables/sort.js\":\"465abefa3e5637b1\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/theme-toggle/effect.js\":\"3a3d23050df60468\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/theme-toggle/index.js\":\"e314af49442afbe5\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/theme-toggle/theme.js\":\"1b1b3e307bc0931f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/todo/actions.js\":\"d0f4c7510506abd0\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/todo/dataExtension.js\":\"da3eb38beb909ef2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/todo/index.js\":\"cd3a82308851d368\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/todo/schema.js\":\"28be21ad9b4149a6\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/touch-selection/TouchSelectionLayer.js\":\"f1fe8c527149473e\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/touch-selection/actions.js\":\"3f88d9f422439053\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/touch-selection/defaultItems.js\":\"3cadc40d91dd9cb3\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/touch-selection/facet.js\":\"c2326372443f8c21\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/touch-selection/holdRecognizer.js\":\"604a2bcadf74fa15\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/touch-selection/index.js\":\"32efdd6bc4edac23\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/update-indicator/UpdateIndicator.js\":\"fc9f30e9edc21df2\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/update-indicator/index.js\":\"8bcc8d4166444694\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/update-indicator/loadTimes.js\":\"20ec34214e64e5b8\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/video-player/VideoNotesRenderer.js\":\"5c81fab6afb6b0f8\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/video-player/VideoPlayerRenderer.js\":\"ec31a2bc3688ec04\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/video-player/VideoTimeStamp.js\":\"843ac5b6c23eb4ac\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/video-player/actions.js\":\"43c8e7909f76a4b8\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/video-player/index.js\":\"db60ab6eca6dfa89\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/video-player/markdown.js\":\"18284d21ae77b24b\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/video-player/notes.js\":\"d9085ae28ca959fd\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/video-player/registry.js\":\"166aef9c96f3b493\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/video-player/remark-timestamps.js\":\"091fd4ee105b68f0\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/video-player/view.js\":\"85ef988b837c0b34\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/vim-link-hints/LinkHints.js\":\"0e68a01c98438162\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/vim-link-hints/index.js\":\"3b6dffb5d7341d29\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/vim-link-hints/model.js\":\"f3564d58cb38598f\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/vim-link-hints/settings.js\":\"716f830e6eab2a73\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/vim-normal-mode/actions.js\":\"1888858bd5fe5e68\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/vim-normal-mode/index.js\":\"bf1e0da48fa9c8f1\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/vim-normal-mode/interactions.js\":\"089410d614576cdb\",\"/knowledge-medium/pr-preview/pr-1932/src/plugins/workspace-header/index.js\":\"b3fa13a7f66a0874\",\"/knowledge-medium/pr-preview/pr-1932/src/registerServiceWorker.js\":\"434006208009ffaf\",\"/knowledge-medium/pr-preview/pr-1932/src/requestPersistentStorage.js\":\"ffc76a1fab339dc4\",\"/knowledge-medium/pr-preview/pr-1932/src/services/authRequestDeadline.js\":\"1aa46d335a560b2c\",\"/knowledge-medium/pr-preview/pr-1932/src/services/authStorage.js\":\"b1cb133e6c39fb97\",\"/knowledge-medium/pr-preview/pr-1932/src/services/powersync.js\":\"73b171358114b6e0\",\"/knowledge-medium/pr-preview/pr-1932/src/services/supabase.js\":\"82c75dc389e9f2a2\",\"/knowledge-medium/pr-preview/pr-1932/src/services/uploadErrorClassifier.js\":\"a35dc33cd0016a83\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/ActiveContexts.js\":\"bd126e901c1d6075\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/HotkeyReconciler.js\":\"8d211d26ad347397\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/WipeLocalDataDialog.js\":\"e3a428657df6fe03\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/actionDispatch.js\":\"8aff64ee6d00a2d3\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/actionKeyHints.js\":\"867592117985f636\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/actionRefItems.js\":\"a6a20161bc334fb0\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/applyKeybindingOverrides.js\":\"40831bf4a9c77b94\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/blockActions.js\":\"a84439ee3efec241\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/blockMergeGesture.js\":\"5668b61a195ff4ce\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/canonicalizeChord.js\":\"ab38009364ee72a1\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/defaultContexts.js\":\"a5be00807663705f\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/defaultShortcuts.js\":\"27bbf7ff0edad531\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/effectiveActions.js\":\"db4fc82a3ff3afef\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/formatChord.js\":\"2098e170a6bf4a0d\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/gestureAction.js\":\"ad5bb02463d5f7e1\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/gestureBinding.js\":\"943297ba9905f2c1\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/holdRegistry.js\":\"c549278ec559a8bf\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/keybindingConflicts.js\":\"148537fb84aa3bc8\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/keybindingOverrides.js\":\"0f9b82c8d7f6341c\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/pointerAction.js\":\"8ed4d6d7e8192f2d\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/resolve.js\":\"75b7d49114e75d68\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/runAction.js\":\"34fac0ed26807827\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/sequenceMatcher.js\":\"1aa08645d780aa74\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/types.js\":\"da2b89728ab09285\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/useActionContext.js\":\"b75ecb3be71022a0\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/useActionDiscovery.js\":\"d4a0f273aefafd57\",\"/knowledge-medium/pr-preview/pr-1932/src/shortcuts/utils.js\":\"893f17587e590361\",\"/knowledge-medium/pr-preview/pr-1932/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1932/src/sw/bootStore.js\":\"7456b9b04e99cdc7\",\"/knowledge-medium/pr-preview/pr-1932/src/sw/previewDatabases.js\":\"93ef3151a816be27\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/byteTransform.js\":\"874d4ec626692fcd\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/attachmentCleaner.js\":\"57aafca94612cab5\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/bundle/attachmentParts.js\":\"8f03d30648a2f686\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/bundle/bundleParts.js\":\"dcb71fc8f7309365\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/bundle/bundleRecord.js\":\"82d4897b5cfb68be\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/bundle/manifest.js\":\"00d7615e21f187d1\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/bundle/takeBundle.js\":\"449e53f3462d0335\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/bundle/verifyBundle.js\":\"92baaf7cb9c99bd8\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/cleaningStage.js\":\"136a702642628b85\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/conversionKey.js\":\"2eb6c23efb4ce7d1\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/conversionServer.js\":\"7a0446b3f0208270\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/flip.js\":\"cec24de6f3a61ec4\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/flipAttempts.js\":\"2829afe7f8f269ac\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/pages.js\":\"c211aae4405383f0\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/preflight.js\":\"ed095ce7266989fa\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/reseal.js\":\"3f07d2cb4aa1bb9c\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/runConversion.js\":\"8a9fd21844b237b1\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/runLock.js\":\"f42bfee3713ce100\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/sealing.js\":\"a1fb7aa9c4277e1e\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/sealingStage.js\":\"ffd114363e030b43\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/stage.js\":\"79ba95bc12e40850\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/conversion/verifyReseal.js\":\"a31054f5e5e649a2\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/crypto/aad.js\":\"a63dfd4e082824de\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/crypto/aead.js\":\"ca88ccefb78b12ac\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/crypto/base32.js\":\"e06e132074d58c8f\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/crypto/base64url.js\":\"1ae6b95c968d0643\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/crypto/binaryEnvelope.js\":\"a4244283d7ad3262\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/crypto/byteAead.js\":\"a08ef7838c7407fb\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/crypto/canary.js\":\"919d548012e7dcf0\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/crypto/contentHash.js\":\"c2220ff360100510\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/crypto/contentKey.js\":\"d9d90594aeb86d04\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/crypto/derivedIdNamespace.js\":\"9ab4675be4ea866a\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/crypto/envelope.js\":\"6a1fd217765f3055\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/crypto/hex.js\":\"c96bb7735c05dce0\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/crypto/sha256Hex.js\":\"965be9b87a4d6ac1\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/crypto/workspaceKey.js\":\"01314ced75f32893\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/keys/conversionState.js\":\"99568f09996e2a29\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/keys/flows/createEncryptedWorkspace.js\":\"6cde9dfbe3e05375\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/keys/flows/pastedKey.js\":\"f0d658e1411a262e\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"846dea9cce055d60\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/keys/flows/upgradeWorkspacePin.js\":\"e866c612151eeb77\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/keys/keyStore.js\":\"d78dcd909e2f5747\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/keys/mintWorkspaceKey.js\":\"e6c1bcae4f8971e5\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/keys/modePin.js\":\"cd88b9f392af4f5b\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/keys/openWorkspaceKeys.js\":\"98852f4aa6129534\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/keys/resolveWorkspaceEntry.js\":\"a784063a89f12cbd\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/keys/resolver.js\":\"95090f8e3748dd3e\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/keys/workspaceAccess.js\":\"9e0c4b6e56604c50\",\"/knowledge-medium/pr-preview/pr-1932/src/sync/transform.js\":\"588eb21889aa0f86\",\"/knowledge-medium/pr-preview/pr-1932/src/themeBootDefaults.js\":\"75e2084ebaf65428\",\"/knowledge-medium/pr-preview/pr-1932/src/types.js\":\"3c69011ad120c1c3\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/ClientLocalSettings.js\":\"ffa41df1ca1c7360\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/abortableSleep.js\":\"61c634f15054f247\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/array.js\":\"51559e77acaed358\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/backlinkAutocomplete.js\":\"eb271c44217516e4\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/blockCrumbs.js\":\"039a86450d505aa8\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/blockrefAutocomplete.js\":\"04942b1efe65a290\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/cadencedIdleJob.js\":\"eb9cd75a11873d29\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/callbackSet.js\":\"4cf528ce2d488809\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/clientId.js\":\"c68297480565ba37\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/codemirror.js\":\"cf2a0df2c93e9064\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/codemirrorCompletion.js\":\"ef86939fa8ace215\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/copy.js\":\"867c64f65ab0ea86\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/dailyPage.js\":\"172302a85db33b54\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/dbForensics.js\":\"7187f859e40f491c\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/dbForensicsHooks.js\":\"afd951a035c36202\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/deleteBlockThroughUi.js\":\"dd28a8f943b5d691\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/dialogs.js\":\"8f7664d757cb8083\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/dom.js\":\"46f62128e0fa3857\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/downloadBlob.js\":\"643afaeb8b12b832\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/drawnWalk.js\":\"c381c60bd1455e2a\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/exportSqliteDb.js\":\"ef0c7c5a41f70be2\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/fileSystemAccess.js\":\"eced1c26fe7a2e58\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/flipSlide.js\":\"8def5be7739f5f30\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/fnv1a.js\":\"690cff951089f9f7\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/formatBytes.js\":\"9d6795bddd19531c\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/fuzzyRank.js\":\"07e905c570d46bc6\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/idbKeyedStore.js\":\"5a47321f6086f1b3\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/idleCallbackPolyfill.js\":\"4617b85c35d49eac\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/keyboardAwareScroll.js\":\"ee721061218205cf\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/keyboardViewport.js\":\"b234b9b9e3ba4e74\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/lastWorkspace.js\":\"0747d3ebaeb0e9c1\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/layoutColumns.js\":\"48599f7a67766324\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/layoutSessionDom.js\":\"b3316c10a9312dc2\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/layoutSessionId.js\":\"a2fc2308b08d63d0\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/linkClickGestures.js\":\"f7ec163199eafdfa\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/linkTargetAutocomplete.js\":\"db3eedd9be983f15\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/localDbCorruption.js\":\"461e489e4d750c28\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/localDbRecovery.js\":\"e8e16ebe780ed3ba\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/markdownParser.js\":\"d0c3d6223c2aa5d2\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/memoize.js\":\"2006e367447267d8\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/nameFieldCommit.js\":\"bccf1629ae5b31c7\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/nameList.js\":\"0d51679f394cba27\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/navigation.js\":\"024c8133f5a0c4c6\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/omnilinerNamespace.js\":\"c4570eab7855ccf7\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/opfsPageScan.js\":\"cfda9d0cd7bb6fec\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/panelClearance.js\":\"b2e7b7c20a46ed04\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/panelHistory.js\":\"6958e59476e49d7a\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/panelLanes.js\":\"bc8530a21fe65fd4\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/panelLayoutProjection.js\":\"ea90277f7d9f4eab\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/panelScrollAnchor.js\":\"a20ef23890c0475e\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/panelUrlFlags.js\":\"55362c221d957a10\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/platform.js\":\"54b22d6805839264\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/pluralize.js\":\"7b5062fdbb7b800e\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/propertyCreation.js\":\"1ab96bca5ab49857\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/propertyNavigation.js\":\"0d37bbbd0d80a48c\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/propertyValueContext.js\":\"997cc83c5f73ab29\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/react.js\":\"f611ef11d5a1ee39\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/relativeDate.js\":\"8fc58fe9795e6642\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/relativeTime.js\":\"618dba7228587e55\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/renderScope.js\":\"651141afd9ea8cdc\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/resolvedThenable.js\":\"22baf05c1cf4e780\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/routing.js\":\"d2c57781a97f5fca\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/safeMode.js\":\"637018734c23eb36\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/scheduleIdle.js\":\"86e69108c02f850a\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/screenWakeLock.js\":\"91d25a2aea80e228\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/selection.js\":\"1948e0d560fcd169\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/softKeyboardGrab.js\":\"0795054e15f1d87f\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/startupTimeline.js\":\"f3f9ae65a4720191\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/state.js\":\"bcf31f86c1fd4b37\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/string.js\":\"c0711a0b03e8db03\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/surfaceZoom.js\":\"d43febe23c2a0d3c\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/time.js\":\"e21eb4b2afa5a478\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/toast.js\":\"3b02c6969217d345\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/toggleStore.js\":\"624d21a6003406e8\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/untilStopped.js\":\"67611c98e1be3332\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/userActivity.js\":\"997ddcfc33a8e936\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/viewTransition.js\":\"4f7470ff3a183796\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/viewport.js\":\"6be370e103dca986\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/webLock.js\":\"171df84d7cdaaf64\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/workspaceRecovery.js\":\"8a3cc9cdf91f7c71\",\"/knowledge-medium/pr-preview/pr-1932/src/utils/workspaceSnapshotStore.js\":\"5308387038c0da3d\",\"/knowledge-medium/pr-preview/pr-1932/src/vendor/react-compiler-runtime.js\":\"34bc1e4eec6191a7\",\"/knowledge-medium/pr-preview/pr-1932/src/vendor/react-dom-client.js\":\"980f0753f25e4695\",\"/knowledge-medium/pr-preview/pr-1932/src/vendor/react-dom-server-edge.js\":\"293c247c6834af57\",\"/knowledge-medium/pr-preview/pr-1932/src/vendor/react-dom-server.js\":\"0d1e6b08eb5e07b5\",\"/knowledge-medium/pr-preview/pr-1932/src/vendor/react-dom-static-edge.js\":\"026abfc74034407d\",\"/knowledge-medium/pr-preview/pr-1932/src/vendor/react-dom-static.js\":\"a11d88660c8c743b\",\"/knowledge-medium/pr-preview/pr-1932/src/vendor/react-dom-test-utils.js\":\"3688b0b85d5ae3e7\",\"/knowledge-medium/pr-preview/pr-1932/src/vendor/react-dom.js\":\"e5b5e4273d39eb21\",\"/knowledge-medium/pr-preview/pr-1932/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1932/src/vendor/react-jsx-runtime.js\":\"e86aeae5571fc826\",\"/knowledge-medium/pr-preview/pr-1932/src/vendor/react.js\":\"bd2327f75943a1c6\",\"/knowledge-medium/pr-preview/pr-1932/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1932/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1932/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

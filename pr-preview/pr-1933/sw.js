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
		buildId: "f9c99285f693-7e994ded",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1933/\":\"a16556800064b42b\",\"/knowledge-medium/pr-preview/pr-1933/index.html\":\"a16556800064b42b\",\"/knowledge-medium/pr-preview/pr-1933/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1933/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1933/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1933/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1933/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1933/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1933/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1933/assets/FacadeVFS-DTfwjIBZ.js\":\"c56d164b49022828\",\"/knowledge-medium/pr-preview/pr-1933/assets/OPFSCoopSyncVFS-S4L-vt1B.js\":\"36d7b8b3cc2106a2\",\"/knowledge-medium/pr-preview/pr-1933/assets/OPFSWriteAheadVFS-BAVJQeRG.js\":\"64da7404f955bb12\",\"/knowledge-medium/pr-preview/pr-1933/assets/wa-sqlite-B4oZlf6h.js\":\"5d948db40b09dfc2\",\"/knowledge-medium/pr-preview/pr-1933/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1933/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1933/assets/wa-sqlite-async-BtTZ4575.js\":\"7a7e543cad3820a3\",\"/knowledge-medium/pr-preview/pr-1933/assets/worker-BtEzg3L-.js\":\"6b2de31b72f9dc7b\",\"/knowledge-medium/pr-preview/pr-1933/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1933/chunks/app-DfNlBlTm.js\":\"df1d5e8bc9560908\",\"/knowledge-medium/pr-preview/pr-1933/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1933/index.js\":\"6ac3ea927a4ec730\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1933/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1933/assets/AccessHandlePoolVFS-GBl51vjf.js\":\"0b3f8d8ac14e2745\",\"/knowledge-medium/pr-preview/pr-1933/assets/IDBBatchAtomicVFS-4nNS8smi.js\":\"249184e9b3122dab\",\"/knowledge-medium/pr-preview/pr-1933/assets/MemoryVFS-Xxk_bBpE.js\":\"c629c10305341cad\",\"/knowledge-medium/pr-preview/pr-1933/assets/mc-wa-sqlite-BCmDgpYg.js\":\"f27bac5693e4d962\",\"/knowledge-medium/pr-preview/pr-1933/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1933/assets/mc-wa-sqlite-async-BMqpQcs2.js\":\"03fd19c6ae10d52c\",\"/knowledge-medium/pr-preview/pr-1933/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1933/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1933/chunks/AccessHandlePoolVFS-C-3-d_C3.js\":\"533f7e57f915a322\",\"/knowledge-medium/pr-preview/pr-1933/chunks/FacadeVFS-BVUk-hfQ.js\":\"44ff3514629e45ca\",\"/knowledge-medium/pr-preview/pr-1933/chunks/IDBBatchAtomicVFS-BtQxm6_l.js\":\"a2442cc8a88e6d30\",\"/knowledge-medium/pr-preview/pr-1933/chunks/MemoryVFS-39L4V2_N.js\":\"1fb0945514c01d3e\",\"/knowledge-medium/pr-preview/pr-1933/chunks/OPFSCoopSyncVFS-fyPKy9x0.js\":\"9bf1197b7f1583f9\",\"/knowledge-medium/pr-preview/pr-1933/chunks/OPFSWriteAheadVFS-DMyB6HdS.js\":\"bdf5c876d8511911\",\"/knowledge-medium/pr-preview/pr-1933/chunks/Preview-CMLYrYlB.js\":\"48ea9a1ceb999e1a\",\"/knowledge-medium/pr-preview/pr-1933/chunks/babel-BHJmTJNa.js\":\"e63d95d8ac2f299c\",\"/knowledge-medium/pr-preview/pr-1933/chunks/card-CmPhvPVq.js\":\"89b799e92a618765\",\"/knowledge-medium/pr-preview/pr-1933/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1933/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1933/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1933/chunks/dist-klJPF9Zs.js\":\"2b5ad48a2e6377a3\",\"/knowledge-medium/pr-preview/pr-1933/chunks/freezeExtensionImports-d1UHL4yD.js\":\"fe43cd3abf573987\",\"/knowledge-medium/pr-preview/pr-1933/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1933/chunks/lib-sLsWaEIT.js\":\"54ea87940a765649\",\"/knowledge-medium/pr-preview/pr-1933/chunks/mc-wa-sqlite-CAK1d6dU.js\":\"b9ee8a9b89ce0754\",\"/knowledge-medium/pr-preview/pr-1933/chunks/mc-wa-sqlite-async-VVAVbSrg.js\":\"e5da760409d00384\",\"/knowledge-medium/pr-preview/pr-1933/chunks/react-6CQdh1zx.js\":\"130a828756fb2a1d\",\"/knowledge-medium/pr-preview/pr-1933/chunks/react-8WqL51vn.js\":\"3f77d89bc072fac6\",\"/knowledge-medium/pr-preview/pr-1933/chunks/react-AiMrzwal.js\":\"1ef638ad7ffdbe6b\",\"/knowledge-medium/pr-preview/pr-1933/chunks/react-CCR1BwvK.js\":\"8c7327545d77fa79\",\"/knowledge-medium/pr-preview/pr-1933/chunks/react-CHESF5eT.js\":\"eb7a234b7b742e9f\",\"/knowledge-medium/pr-preview/pr-1933/chunks/react-CZpkR4TT.js\":\"7f1944e47f3c1bb8\",\"/knowledge-medium/pr-preview/pr-1933/chunks/react-Cd9NZTgy.js\":\"1a15b69484089ffa\",\"/knowledge-medium/pr-preview/pr-1933/chunks/react-Cdbw4sLi.js\":\"3a8b08a23606ed6b\",\"/knowledge-medium/pr-preview/pr-1933/chunks/react-dom-server-legacy.browser.production-B6Bw92aD.js\":\"8d3780f36ad04b20\",\"/knowledge-medium/pr-preview/pr-1933/chunks/react-dom-server.browser.production-_dMY6_cV.js\":\"262c31541de2535e\",\"/knowledge-medium/pr-preview/pr-1933/chunks/react-dom-server.edge.production-BBdXvl1e.js\":\"6ff9358c9181d973\",\"/knowledge-medium/pr-preview/pr-1933/chunks/server.browser-B_wkctXy.js\":\"3d0707ff52b46c7c\",\"/knowledge-medium/pr-preview/pr-1933/chunks/textarea-D8BraHqU.js\":\"86554cf822f80b53\",\"/knowledge-medium/pr-preview/pr-1933/chunks/ui-CzuyMbk6.js\":\"31209eef9ca9a55b\",\"/knowledge-medium/pr-preview/pr-1933/chunks/wa-sqlite-7rg7Dfn5.js\":\"3a522d70f75188e8\",\"/knowledge-medium/pr-preview/pr-1933/chunks/wa-sqlite-async-DJpNq0dr.js\":\"7cfed68762e1fd83\",\"/knowledge-medium/pr-preview/pr-1933/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1933/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1933/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1933/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1933/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1933/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1933/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1933/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1933/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1933/src/App.js\":\"d1202c8fca35e6e8\",\"/knowledge-medium/pr-preview/pr-1933/src/appUpdate.js\":\"3ea9045bfd2d21ca\",\"/knowledge-medium/pr-preview/pr-1933/src/appVersion.js\":\"b88009df8b03006d\",\"/knowledge-medium/pr-preview/pr-1933/src/bootstrap/initialLayout.js\":\"33dcabfb129923f4\",\"/knowledge-medium/pr-preview/pr-1933/src/bootstrap/openWorkspaceData.js\":\"8221faab033abde2\",\"/knowledge-medium/pr-preview/pr-1933/src/bootstrap/resolveWorkspace.js\":\"dcdb6ea22b682e7b\",\"/knowledge-medium/pr-preview/pr-1933/src/bootstrap/workspaceBootstrap.js\":\"7b5a9bfb7a645697\",\"/knowledge-medium/pr-preview/pr-1933/src/components/BlockComponent.js\":\"d3f0d8a80e992f62\",\"/knowledge-medium/pr-preview/pr-1933/src/components/BlockCrumbs.js\":\"f6650e780905c03c\",\"/knowledge-medium/pr-preview/pr-1933/src/components/BlockEditor.js\":\"5a12f2cca953287b\",\"/knowledge-medium/pr-preview/pr-1933/src/components/BlockLoadingPlaceholder.js\":\"6334da61c0d146dc\",\"/knowledge-medium/pr-preview/pr-1933/src/components/BlockProperties.js\":\"d47f3cc15e76b7e7\",\"/knowledge-medium/pr-preview/pr-1933/src/components/BlockSearchPicker.js\":\"193e2b7b2ddd59ae\",\"/knowledge-medium/pr-preview/pr-1933/src/components/ConfirmBulkDeleteDialog.js\":\"e40a28a193da7090\",\"/knowledge-medium/pr-preview/pr-1933/src/components/DividerHandle.js\":\"3562e1d2360f19fa\",\"/knowledge-medium/pr-preview/pr-1933/src/components/DraftEditor.js\":\"e3ef48996d15c9cd\",\"/knowledge-medium/pr-preview/pr-1933/src/components/GutterPill.js\":\"2514221c572c6ca2\",\"/knowledge-medium/pr-preview/pr-1933/src/components/Header.js\":\"eb10bad83b631606\",\"/knowledge-medium/pr-preview/pr-1933/src/components/LazyBlockComponent.js\":\"8d294d3ce700892d\",\"/knowledge-medium/pr-preview/pr-1933/src/components/Login.js\":\"de672bc877c0610e\",\"/knowledge-medium/pr-preview/pr-1933/src/components/ZoomableSurface.js\":\"b357a4630bb5aefc\",\"/knowledge-medium/pr-preview/pr-1933/src/components/editModeKeepalive.js\":\"0c0f804f43f6d3e0\",\"/knowledge-medium/pr-preview/pr-1933/src/components/propertyDisplay/PropertyDisplayScope.js\":\"8cbb3ae6b48ab7d2\",\"/knowledge-medium/pr-preview/pr-1933/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"eb0d6d3d5e72d9dc\",\"/knowledge-medium/pr-preview/pr-1933/src/components/propertyEditors/RefPropertyEditor.js\":\"4910f41ef416e592\",\"/knowledge-medium/pr-preview/pr-1933/src/components/propertyEditors/RefTargetTypePicker.js\":\"3cbe561212ac6240\",\"/knowledge-medium/pr-preview/pr-1933/src/components/propertyEditors/SelectPropertyEditor.js\":\"87953eacf0cec435\",\"/knowledge-medium/pr-preview/pr-1933/src/components/propertyEditors/TypesPropertyEditor.js\":\"4a1b707ee7bad562\",\"/knowledge-medium/pr-preview/pr-1933/src/components/propertyEditors/defaults.js\":\"d8ef0796806f0b63\",\"/knowledge-medium/pr-preview/pr-1933/src/components/propertyEditors/kernelValuePresets.js\":\"662441adb93bc8fd\",\"/knowledge-medium/pr-preview/pr-1933/src/components/propertyEditors/selectablePresets.js\":\"c9f93cc2e9257686\",\"/knowledge-medium/pr-preview/pr-1933/src/components/propertyEditors/typesPropertyUi.js\":\"877163ef64ee62f6\",\"/knowledge-medium/pr-preview/pr-1933/src/components/propertyPanel/AddPropertyForm.js\":\"5c0ea46256b26bea\",\"/knowledge-medium/pr-preview/pr-1933/src/components/propertyPanel/PropertyPicker.js\":\"d791fda502c0f844\",\"/knowledge-medium/pr-preview/pr-1933/src/components/propertyPanel/PropertyRow.js\":\"d1c98f293a85856d\",\"/knowledge-medium/pr-preview/pr-1933/src/components/propertyPanel/Rows.js\":\"25dd576262f9aa48\",\"/knowledge-medium/pr-preview/pr-1933/src/components/propertyPanel/actions.js\":\"d366d76971c5acd5\",\"/knowledge-medium/pr-preview/pr-1933/src/components/propertyPanel/declarationOnly.js\":\"8354a6103c3b7be4\",\"/knowledge-medium/pr-preview/pr-1933/src/components/propertyPanel/layout.js\":\"f9f7736ab86b172e\",\"/knowledge-medium/pr-preview/pr-1933/src/components/propertyPanel/model.js\":\"5a6e79ea82267518\",\"/knowledge-medium/pr-preview/pr-1933/src/components/propertyPanel/shapeUi.js\":\"685a531f9962b44c\",\"/knowledge-medium/pr-preview/pr-1933/src/components/propertyPanel/shapes.js\":\"144403cd0d95b985\",\"/knowledge-medium/pr-preview/pr-1933/src/components/propertyPanel/usePropertyEditingActivation.js\":\"38b84d74aba5641a\",\"/knowledge-medium/pr-preview/pr-1933/src/components/propertyPanel/visibility.js\":\"17334e52ccd3c891\",\"/knowledge-medium/pr-preview/pr-1933/src/components/propertyPanelSections.js\":\"32aac60470bb33db\",\"/knowledge-medium/pr-preview/pr-1933/src/components/references/BlockEmbed.js\":\"76adaf0178b56584\",\"/knowledge-medium/pr-preview/pr-1933/src/components/references/BlockLink.js\":\"b2b34879bf385aa5\",\"/knowledge-medium/pr-preview/pr-1933/src/components/references/BlockRef.js\":\"833a45f153dc9467\",\"/knowledge-medium/pr-preview/pr-1933/src/components/references/CompactReferenceLink.js\":\"ecf45842db621976\",\"/knowledge-medium/pr-preview/pr-1933/src/components/references/ReferenceLink.js\":\"5dfd2322171a3143\",\"/knowledge-medium/pr-preview/pr-1933/src/components/references/cycleGuard.js\":\"151c28b45632270d\",\"/knowledge-medium/pr-preview/pr-1933/src/components/references/cycleGuardContext.js\":\"65ac1d9e8ff07cec\",\"/knowledge-medium/pr-preview/pr-1933/src/components/references/linkInteraction.js\":\"998d3657bb7acaec\",\"/knowledge-medium/pr-preview/pr-1933/src/components/references/referenceLayout.js\":\"d8d6b58aef512342\",\"/knowledge-medium/pr-preview/pr-1933/src/components/references/useBlockRefAncestors.js\":\"2e3343e3ca527d2a\",\"/knowledge-medium/pr-preview/pr-1933/src/components/renderer/BlockGutter.js\":\"971f3346f62e2e59\",\"/knowledge-medium/pr-preview/pr-1933/src/components/renderer/BlockInfoDialog.js\":\"f494eae7b596bb6b\",\"/knowledge-medium/pr-preview/pr-1933/src/components/renderer/BlockReadText.js\":\"03f62b53360b8fb9\",\"/knowledge-medium/pr-preview/pr-1933/src/components/renderer/BlockTypeBlockRenderer.js\":\"d1212d52ea8fafaa\",\"/knowledge-medium/pr-preview/pr-1933/src/components/renderer/BulletHoverCard.js\":\"23d6ec8b54a82893\",\"/knowledge-medium/pr-preview/pr-1933/src/components/renderer/CodeMirrorContentRenderer.js\":\"42e78eee5cf9832c\",\"/knowledge-medium/pr-preview/pr-1933/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"786b1e586235a38e\",\"/knowledge-medium/pr-preview/pr-1933/src/components/renderer/ColumnResizeHandles.js\":\"c363c8ef71da2274\",\"/knowledge-medium/pr-preview/pr-1933/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"58ce152eab1fc2ba\",\"/knowledge-medium/pr-preview/pr-1933/src/components/renderer/DefaultBlockRenderer.js\":\"8d590072eb8377d7\",\"/knowledge-medium/pr-preview/pr-1933/src/components/renderer/LayoutRenderer.js\":\"aaa69634c88da3c7\",\"/knowledge-medium/pr-preview/pr-1933/src/components/renderer/MarkdownContentRenderer.js\":\"2cb0b27c3151a310\",\"/knowledge-medium/pr-preview/pr-1933/src/components/renderer/MissingDataRenderer.js\":\"2d9cb538455668c5\",\"/knowledge-medium/pr-preview/pr-1933/src/components/renderer/PanelRenderer.js\":\"929aefdb02f1e72d\",\"/knowledge-medium/pr-preview/pr-1933/src/components/renderer/PropertySchemaBlockRenderer.js\":\"2b284cb79f20caac\",\"/knowledge-medium/pr-preview/pr-1933/src/components/renderer/TopLevelRenderer.js\":\"770802f72177840a\",\"/knowledge-medium/pr-preview/pr-1933/src/components/renderer/blockGutterMode.js\":\"75c3d97d18c6daac\",\"/knowledge-medium/pr-preview/pr-1933/src/components/renderer/blockTitleText.js\":\"df4668a37c279805\",\"/knowledge-medium/pr-preview/pr-1933/src/components/renderer/fieldCreationKeydown.js\":\"9f8a753252db93af\",\"/knowledge-medium/pr-preview/pr-1933/src/components/renderer/layoutRootContext.js\":\"1d8df4efbbb9f69f\",\"/knowledge-medium/pr-preview/pr-1933/src/components/typeChip/TypeChip.js\":\"49c4c9801fff46d1\",\"/knowledge-medium/pr-preview/pr-1933/src/components/typeChip/chipStyle.js\":\"da8d74dfdc63345b\",\"/knowledge-medium/pr-preview/pr-1933/src/components/ui/anchored-floating.js\":\"4658d79f9f18fb7c\",\"/knowledge-medium/pr-preview/pr-1933/src/components/ui/button.js\":\"240d345e53ad538d\",\"/knowledge-medium/pr-preview/pr-1933/src/components/ui/card.js\":\"4a6cc2de9a648976\",\"/knowledge-medium/pr-preview/pr-1933/src/components/ui/checkbox.js\":\"90c9d6464206b96f\",\"/knowledge-medium/pr-preview/pr-1933/src/components/ui/collapsible.js\":\"027a1c073fd41508\",\"/knowledge-medium/pr-preview/pr-1933/src/components/ui/command.js\":\"db986efa9c60c342\",\"/knowledge-medium/pr-preview/pr-1933/src/components/ui/context-menu.js\":\"83ad4e17b375dff7\",\"/knowledge-medium/pr-preview/pr-1933/src/components/ui/dialog.js\":\"d9f033224a4e68a3\",\"/knowledge-medium/pr-preview/pr-1933/src/components/ui/dropdown-menu.js\":\"d659afce319de1fe\",\"/knowledge-medium/pr-preview/pr-1933/src/components/ui/floating-listbox.js\":\"dfe102537b27640e\",\"/knowledge-medium/pr-preview/pr-1933/src/components/ui/index.js\":\"325e2765dd651475\",\"/knowledge-medium/pr-preview/pr-1933/src/components/ui/input.js\":\"6ae9f91375c19e69\",\"/knowledge-medium/pr-preview/pr-1933/src/components/ui/kbd.js\":\"80d04e63d0a844d6\",\"/knowledge-medium/pr-preview/pr-1933/src/components/ui/label.js\":\"0295ac21cbe47562\",\"/knowledge-medium/pr-preview/pr-1933/src/components/ui/textarea.js\":\"7a78e9c51b5f9ca7\",\"/knowledge-medium/pr-preview/pr-1933/src/components/useEditModeYieldKeepalive.js\":\"6baf07b1f8dd6e6e\",\"/knowledge-medium/pr-preview/pr-1933/src/components/util/BootFallback.js\":\"f6bc641e56ebef86\",\"/knowledge-medium/pr-preview/pr-1933/src/components/util/FocusedRowLazyMount.js\":\"36a3aeee300d9b31\",\"/knowledge-medium/pr-preview/pr-1933/src/components/util/LazyViewportMount.js\":\"a1db60db5c6ab314\",\"/knowledge-medium/pr-preview/pr-1933/src/components/util/LocalDbCorruptionFallback.js\":\"6e0019057fbbfec7\",\"/knowledge-medium/pr-preview/pr-1933/src/components/util/error.js\":\"72aa91492aa05208\",\"/knowledge-medium/pr-preview/pr-1933/src/components/util/lazyMountRegistry.js\":\"7c7536efe87fd979\",\"/knowledge-medium/pr-preview/pr-1933/src/components/util/suspense.js\":\"e177a6150a50b077\",\"/knowledge-medium/pr-preview/pr-1933/src/components/workspace/CreateWorkspaceDialog.js\":\"120fc7c1e51884ac\",\"/knowledge-medium/pr-preview/pr-1933/src/components/workspace/PendingInvitations.js\":\"aeb372ca73ecd3b4\",\"/knowledge-medium/pr-preview/pr-1933/src/components/workspace/SyncProgress.js\":\"ebf8e5de5a2083ed\",\"/knowledge-medium/pr-preview/pr-1933/src/components/workspace/UnlockProgress.js\":\"3433f5f03efbfab5\",\"/knowledge-medium/pr-preview/pr-1933/src/components/workspace/WorkspaceKeyGate.js\":\"1ebc94baf2079731\",\"/knowledge-medium/pr-preview/pr-1933/src/components/workspace/WorkspaceSettingsDialog.js\":\"9b43d46d9bbcc4cf\",\"/knowledge-medium/pr-preview/pr-1933/src/components/workspace/WorkspaceSwitcher.js\":\"fde1f27b686aa21f\",\"/knowledge-medium/pr-preview/pr-1933/src/components/workspace/WorkspaceSyncGate.js\":\"3b7dce9c6de9c131\",\"/knowledge-medium/pr-preview/pr-1933/src/components/workspace/conversion/ConversionFlow.js\":\"a2c8fc3c3acb0021\",\"/knowledge-medium/pr-preview/pr-1933/src/components/workspace/conversion/ConversionFlowHost.js\":\"e828d744e69d9755\",\"/knowledge-medium/pr-preview/pr-1933/src/components/workspace/conversion/EncryptionSection.js\":\"6a25aa6a32659cca\",\"/knowledge-medium/pr-preview/pr-1933/src/components/workspace/conversion/attachmentPrompts.js\":\"ffa9045231c34a67\",\"/knowledge-medium/pr-preview/pr-1933/src/components/workspace/conversion/bundleFolderPrompts.js\":\"bdd0e88c56bc3f11\",\"/knowledge-medium/pr-preview/pr-1933/src/components/workspace/conversion/conversionFlowDeps.js\":\"8ca6a01090d6424c\",\"/knowledge-medium/pr-preview/pr-1933/src/components/workspace/conversion/conversionFlowStore.js\":\"c1f7624d9868da83\",\"/knowledge-medium/pr-preview/pr-1933/src/components/workspace/conversion/flowUi.js\":\"da93696f8345a90c\",\"/knowledge-medium/pr-preview/pr-1933/src/components/workspace/conversion/useConversionRun.js\":\"248595eb436bf57c\",\"/knowledge-medium/pr-preview/pr-1933/src/components/workspace/keyUi.js\":\"8c4404cc573cc961\",\"/knowledge-medium/pr-preview/pr-1933/src/components/workspace/useCloseOnKeyLoss.js\":\"fdb0116a8a4fbac6\",\"/knowledge-medium/pr-preview/pr-1933/src/components/workspace/useCloseOnServerE2ee.js\":\"7b7dd3cb08ebad9b\",\"/knowledge-medium/pr-preview/pr-1933/src/components/workspace/workspaceUnlocked.js\":\"fdcfb2dc58b39c6f\",\"/knowledge-medium/pr-preview/pr-1933/src/context/backgroundSubtree.js\":\"734176f2e32a077c\",\"/knowledge-medium/pr-preview/pr-1933/src/context/block.js\":\"c3d9c9ce9563c939\",\"/knowledge-medium/pr-preview/pr-1933/src/context/layoutWsContext.js\":\"bc38478e6a0bcb6c\",\"/knowledge-medium/pr-preview/pr-1933/src/context/propertyDisplay.js\":\"d40e4520c4852d06\",\"/knowledge-medium/pr-preview/pr-1933/src/context/repo.js\":\"f1ac1e29fa49d7d1\",\"/knowledge-medium/pr-preview/pr-1933/src/data/aliasClaim.js\":\"8161d9b065a33f46\",\"/knowledge-medium/pr-preview/pr-1933/src/data/aliasSeatNamespace.js\":\"f7c6a68003b861c0\",\"/knowledge-medium/pr-preview/pr-1933/src/data/api/blockData.js\":\"bd59bb7e8c835665\",\"/knowledge-medium/pr-preview/pr-1933/src/data/api/blockType.js\":\"a22e20d87ff918da\",\"/knowledge-medium/pr-preview/pr-1933/src/data/api/changeScope.js\":\"e7feeb64cf41d8e8\",\"/knowledge-medium/pr-preview/pr-1933/src/data/api/codecs.js\":\"ba068eaf1d6d6b0a\",\"/knowledge-medium/pr-preview/pr-1933/src/data/api/derivedData.js\":\"6fbb8c0d9a3c152d\",\"/knowledge-medium/pr-preview/pr-1933/src/data/api/errors.js\":\"ca1b967681ece33a\",\"/knowledge-medium/pr-preview/pr-1933/src/data/api/events.js\":\"6c1591cde9fdfe40\",\"/knowledge-medium/pr-preview/pr-1933/src/data/api/handle.js\":\"62d4cd4b10abde35\",\"/knowledge-medium/pr-preview/pr-1933/src/data/api/index.js\":\"e5ebbdc6acfd44fb\",\"/knowledge-medium/pr-preview/pr-1933/src/data/api/mutator.js\":\"986a7ee8a55b2c2b\",\"/knowledge-medium/pr-preview/pr-1933/src/data/api/processor.js\":\"f23bdef345399284\",\"/knowledge-medium/pr-preview/pr-1933/src/data/api/propertySchema.js\":\"4364a3209875d643\",\"/knowledge-medium/pr-preview/pr-1933/src/data/api/query.js\":\"af32fd0c8b204912\",\"/knowledge-medium/pr-preview/pr-1933/src/data/api/sameTxProcessor.js\":\"09923a14cdad2e13\",\"/knowledge-medium/pr-preview/pr-1933/src/data/api/schema.js\":\"62d4cd4b10abde35\",\"/knowledge-medium/pr-preview/pr-1933/src/data/api/tx.js\":\"62d4cd4b10abde35\",\"/knowledge-medium/pr-preview/pr-1933/src/data/api/typedBlockQuery.js\":\"58075deeda907f2a\",\"/knowledge-medium/pr-preview/pr-1933/src/data/api/user.js\":\"613829b20b0027ac\",\"/knowledge-medium/pr-preview/pr-1933/src/data/api/valuePresetCore.js\":\"4c49204648a6843f\",\"/knowledge-medium/pr-preview/pr-1933/src/data/api/valuePresets.js\":\"b27c6918564e856b\",\"/knowledge-medium/pr-preview/pr-1933/src/data/attachmentCleanerIOVerb.js\":\"5034398ab3ecb5ce\",\"/knowledge-medium/pr-preview/pr-1933/src/data/block.js\":\"fce4d3e934178235\",\"/knowledge-medium/pr-preview/pr-1933/src/data/blockCache.js\":\"7f11a4c7cda6f44f\",\"/knowledge-medium/pr-preview/pr-1933/src/data/blockId.js\":\"ad6c351b582f917e\",\"/knowledge-medium/pr-preview/pr-1933/src/data/blockLiveness.js\":\"d7dc31574a0b48cc\",\"/knowledge-medium/pr-preview/pr-1933/src/data/blockMerge.js\":\"43394ea84b627597\",\"/knowledge-medium/pr-preview/pr-1933/src/data/blockSchema.js\":\"63593cdd968f8529\",\"/knowledge-medium/pr-preview/pr-1933/src/data/blockTypeLookup.js\":\"0805ebf8bb7c4b81\",\"/knowledge-medium/pr-preview/pr-1933/src/data/blockTypes.js\":\"1db5ac157cbca28e\",\"/knowledge-medium/pr-preview/pr-1933/src/data/childrenView.js\":\"182f44421fda81da\",\"/knowledge-medium/pr-preview/pr-1933/src/data/clientContext.js\":\"41ba0209ad87b465\",\"/knowledge-medium/pr-preview/pr-1933/src/data/dbFileSiblings.js\":\"5a50a12cee7d8b40\",\"/knowledge-medium/pr-preview/pr-1933/src/data/definitionSeeds.js\":\"89e194ca7ad627f0\",\"/knowledge-medium/pr-preview/pr-1933/src/data/derivedIds.js\":\"cdad49de1b916388\",\"/knowledge-medium/pr-preview/pr-1933/src/data/drawnSubtree.js\":\"811334ec55d6f62f\",\"/knowledge-medium/pr-preview/pr-1933/src/data/facetBridge.js\":\"e48aac3d5d51e850\",\"/knowledge-medium/pr-preview/pr-1933/src/data/facets.js\":\"45e9026214c31981\",\"/knowledge-medium/pr-preview/pr-1933/src/data/globalState.js\":\"71284cfd13337ed9\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/aliasClaimRederiveProcessor.js\":\"f237b9afb8fb10b0\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/ancestorBatch.js\":\"e39b1d6fbf4eb7e6\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/blockTypeTypeifyProcessor.js\":\"0409590fd24a2629\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/clientSchema.js\":\"3e72b8dffc976563\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/commitPipeline.js\":\"e94cf75fad1dc3da\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/devAssertions.js\":\"9a2dde23f73d834e\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/firstSync.js\":\"734e4f42f7daf6df\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/freshInitialLoad.js\":\"0329b72c90a45fea\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/graphBackfillClaim.js\":\"8a933b2ce3034bca\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/handleStore.js\":\"838449fb151f51ee\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/idleMarkerJobs.js\":\"34eed5243ab6b384\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/initialDownload.js\":\"a4fdaaa85eaac3ba\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/initializeClientDatabase.js\":\"d92c5137c885849b\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/jsonCanonical.js\":\"6f2e441cbaac3391\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/kernelInvalidation.js\":\"62d8af42de1ad69d\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/kernelProcessors.js\":\"1cee7ef0d2504af9\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/kernelQueries.js\":\"e9ff164fb676a421\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/mergeTypeMembershipProcessor.js\":\"54d9122d2f865f7b\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/normalizeReferencesProcessor.js\":\"5cec35d874fbb274\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/poolInstrumentation.js\":\"1e2bc08854c71c35\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/processorRunner.js\":\"57342d88b3f815c2\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/propertyCellBackfill.js\":\"8d59e30935dae23a\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/propertyChildMint.js\":\"ae541c27bbb39ffe\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/propertyChildrenProcessor.js\":\"c55cfa3a10fead4f\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/propertyDefinitionChangeProcessor.js\":\"6e895c22195f27fb\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/propertyDefinitionSynthesis.js\":\"cd20412324695017\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/propertyKeyScan.js\":\"d04f37730dd3a68c\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/propertySchemaResolution.js\":\"d019f002e3c7113f\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/propertyValueEdits.js\":\"3b2b9c8e9e2f6571\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/raiseProtocol.js\":\"2a7f12413a08af25\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/readBatch.js\":\"84708ecf17ab59d3\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/refProjection.js\":\"a9279d05d3aca832\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/referenceTargetLookups.js\":\"11d2d03feb8a0c8d\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/referenceTargetProcessor.js\":\"7c03555f0d2d7459\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/replayMerge.js\":\"d2a159af8c86d212\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/sqlBinds.js\":\"f8e86ab53e09c761\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"9087d40349c80ce7\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/syncObserver/arrivalProcessors.js\":\"b0f4074f03cf435d\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/syncObserver/invalidate.js\":\"1dbdfe0840dc30c0\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/syncObserver/materialize.js\":\"3da4a3f3a36c8974\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/syncObserver/observer.js\":\"7cd4788d6be02585\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/syncObserver/reconcile.js\":\"cd6da78cf4b653a8\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/timingMetrics.js\":\"5256c170b79d6f18\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/treeQueries.js\":\"8620da526de38438\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/txEngine.js\":\"cac91c4976917ff7\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/txSnapshots.js\":\"0178360a95859b89\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/typedBlockQuery.js\":\"04c703792f58bc9a\",\"/knowledge-medium/pr-preview/pr-1933/src/data/internals/undoManager.js\":\"f377904978397b16\",\"/knowledge-medium/pr-preview/pr-1933/src/data/invalidation.js\":\"2bd8fb8904f6d323\",\"/knowledge-medium/pr-preview/pr-1933/src/data/kernelDataExtension.js\":\"c09698898bbdaebe\",\"/knowledge-medium/pr-preview/pr-1933/src/data/kernelPage.js\":\"53392e4df8530cb5\",\"/knowledge-medium/pr-preview/pr-1933/src/data/kernelValuePresetCores.js\":\"bcafc0e031c9a640\",\"/knowledge-medium/pr-preview/pr-1933/src/data/localDbCorruptionSignal.js\":\"2970ca1250a89c1e\",\"/knowledge-medium/pr-preview/pr-1933/src/data/localDbStorage.js\":\"d157f0509a75b7c3\",\"/knowledge-medium/pr-preview/pr-1933/src/data/localDbVfs.js\":\"05972dc7c301b4b6\",\"/knowledge-medium/pr-preview/pr-1933/src/data/localSchema.js\":\"fd9f9a1525b13b49\",\"/knowledge-medium/pr-preview/pr-1933/src/data/maintenance.js\":\"78256f47498d94bd\",\"/knowledge-medium/pr-preview/pr-1933/src/data/mergeProperties.js\":\"5330c9ce98ad0089\",\"/knowledge-medium/pr-preview/pr-1933/src/data/metricsConsoleHook.js\":\"171afa4bd160ed08\",\"/knowledge-medium/pr-preview/pr-1933/src/data/migrationsPage.js\":\"1ed1894db16d09ca\",\"/knowledge-medium/pr-preview/pr-1933/src/data/mutators.js\":\"05a42c74517037f0\",\"/knowledge-medium/pr-preview/pr-1933/src/data/orderKey.js\":\"c5f3ac009c239afe\",\"/knowledge-medium/pr-preview/pr-1933/src/data/orderKeyPlacement.js\":\"f028ece0b67de8b4\",\"/knowledge-medium/pr-preview/pr-1933/src/data/outlineSurface.js\":\"b6555fa616772085\",\"/knowledge-medium/pr-preview/pr-1933/src/data/pendingEditorContent.js\":\"49a928726205ae87\",\"/knowledge-medium/pr-preview/pr-1933/src/data/pendingUploadsSql.js\":\"ca2c16e96c6f90d0\",\"/knowledge-medium/pr-preview/pr-1933/src/data/pluginStateExtensions.js\":\"73de8274a3af3c7d\",\"/knowledge-medium/pr-preview/pr-1933/src/data/powerSyncLogger.js\":\"df53d264671244a6\",\"/knowledge-medium/pr-preview/pr-1933/src/data/projectorRuntime.js\":\"8ab7c073bd8f318c\",\"/knowledge-medium/pr-preview/pr-1933/src/data/properties.js\":\"27258b0c02366470\",\"/knowledge-medium/pr-preview/pr-1933/src/data/propertiesPage.js\":\"f172798e492e1baa\",\"/knowledge-medium/pr-preview/pr-1933/src/data/propertyChildren.js\":\"2668ab9e622c5a4f\",\"/knowledge-medium/pr-preview/pr-1933/src/data/propertyDefinitionFanout.js\":\"5974d0586b698d95\",\"/knowledge-medium/pr-preview/pr-1933/src/data/propertyDefinitionMetadata.js\":\"6fa6b5be94a5f429\",\"/knowledge-medium/pr-preview/pr-1933/src/data/propertyDefinitionRegistry.js\":\"b9c6c8972897a6a8\",\"/knowledge-medium/pr-preview/pr-1933/src/data/propertyDisplayMode.js\":\"35b842d4c6270c9c\",\"/knowledge-medium/pr-preview/pr-1933/src/data/propertyRowCreation.js\":\"bd7fff39e92cac25\",\"/knowledge-medium/pr-preview/pr-1933/src/data/propertySchemaCreation.js\":\"5da5152f207f1519\",\"/knowledge-medium/pr-preview/pr-1933/src/data/propertySeeds.js\":\"72f875521d75fa7e\",\"/knowledge-medium/pr-preview/pr-1933/src/data/recentsPage.js\":\"11afbe01d1bf6063\",\"/knowledge-medium/pr-preview/pr-1933/src/data/refTargetComparableProperty.js\":\"d1ef645050e3406e\",\"/knowledge-medium/pr-preview/pr-1933/src/data/referenceBlock.js\":\"e942249785117797\",\"/knowledge-medium/pr-preview/pr-1933/src/data/rejectedUploads.js\":\"540ee8b54c02e328\",\"/knowledge-medium/pr-preview/pr-1933/src/data/releasePowerSyncConnection.js\":\"5fea72ed0d58d8e5\",\"/knowledge-medium/pr-preview/pr-1933/src/data/repo.js\":\"3136b75c519ab3bc\",\"/knowledge-medium/pr-preview/pr-1933/src/data/repoProvider.js\":\"d4f8d9e67eadc88e\",\"/knowledge-medium/pr-preview/pr-1933/src/data/rowProperty.js\":\"337267e8cddfcea9\",\"/knowledge-medium/pr-preview/pr-1933/src/data/searchFilter.js\":\"12ca593100f36584\",\"/knowledge-medium/pr-preview/pr-1933/src/data/seedIdentityLedger.js\":\"cc9950a23b6298ca\",\"/knowledge-medium/pr-preview/pr-1933/src/data/stateBlocks.js\":\"d3bfe1dbfb4b1878\",\"/knowledge-medium/pr-preview/pr-1933/src/data/structuralEditPolicy.js\":\"d721a9a2f8b368dd\",\"/knowledge-medium/pr-preview/pr-1933/src/data/structuralInsert.js\":\"c6781b86d71908d5\",\"/knowledge-medium/pr-preview/pr-1933/src/data/subtreeDelete.js\":\"03b38a7b88311d2c\",\"/knowledge-medium/pr-preview/pr-1933/src/data/syncStreamLock.js\":\"e6172dfbe21533bc\",\"/knowledge-medium/pr-preview/pr-1933/src/data/syncedTableSqlRecognizer.js\":\"fa83220cfb8294fc\",\"/knowledge-medium/pr-preview/pr-1933/src/data/syncedTableWriteGuard.js\":\"39a381d914574895\",\"/knowledge-medium/pr-preview/pr-1933/src/data/targets.js\":\"cf662ef348598e84\",\"/knowledge-medium/pr-preview/pr-1933/src/data/typeColors.js\":\"db0772bf729f9236\",\"/knowledge-medium/pr-preview/pr-1933/src/data/typeDefinitionMetadata.js\":\"e4f14702c361f376\",\"/knowledge-medium/pr-preview/pr-1933/src/data/typeDefinitionRegistry.js\":\"a59afc1e30990c7e\",\"/knowledge-medium/pr-preview/pr-1933/src/data/typeExtraction.js\":\"324719b3b590db39\",\"/knowledge-medium/pr-preview/pr-1933/src/data/typeInitialValues.js\":\"ecadcb859337ce73\",\"/knowledge-medium/pr-preview/pr-1933/src/data/typePropertyGroups.js\":\"321fe4a159a0cb80\",\"/knowledge-medium/pr-preview/pr-1933/src/data/typeSeeds.js\":\"d1b178b0448e29d5\",\"/knowledge-medium/pr-preview/pr-1933/src/data/typeTagger.js\":\"3891d6980cab8a9a\",\"/knowledge-medium/pr-preview/pr-1933/src/data/typedRecords.js\":\"c11cd7099d163be1\",\"/knowledge-medium/pr-preview/pr-1933/src/data/typesPage.js\":\"5d882596b3e7f768\",\"/knowledge-medium/pr-preview/pr-1933/src/data/userPrefs.js\":\"c3b8ee3e9e4209a1\",\"/knowledge-medium/pr-preview/pr-1933/src/data/userSchemasService.js\":\"4bbe18da1870757a\",\"/knowledge-medium/pr-preview/pr-1933/src/data/userTypesService.js\":\"f011729fcf6e8681\",\"/knowledge-medium/pr-preview/pr-1933/src/data/valuePresetRegistry.js\":\"06f186d9910ad1c5\",\"/knowledge-medium/pr-preview/pr-1933/src/data/visibleChildren.js\":\"b8e7e25d0f86e7ea\",\"/knowledge-medium/pr-preview/pr-1933/src/data/workspaceConversion.js\":\"ce93cbe5246b1e74\",\"/knowledge-medium/pr-preview/pr-1933/src/data/workspaceFirstSync.js\":\"363c7715a201bf9d\",\"/knowledge-medium/pr-preview/pr-1933/src/data/workspaceIdNamespace.js\":\"fe297604aec574f3\",\"/knowledge-medium/pr-preview/pr-1933/src/data/workspaceSchema.js\":\"6da2b36af08721f5\",\"/knowledge-medium/pr-preview/pr-1933/src/data/workspaces.js\":\"a5b18e45ae2ddb71\",\"/knowledge-medium/pr-preview/pr-1933/src/data/writeAheadLog.js\":\"8eeb6e30df65b7d1\",\"/knowledge-medium/pr-preview/pr-1933/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1933/src/editor/BlockPasteShellDecorator.js\":\"ea4c1e593dbf1521\",\"/knowledge-medium/pr-preview/pr-1933/src/editor/atTrigger.js\":\"28671956d2c53715\",\"/knowledge-medium/pr-preview/pr-1933/src/editor/autocomplete.js\":\"9c88505cbee698e8\",\"/knowledge-medium/pr-preview/pr-1933/src/editor/codeMirrorExtensions.js\":\"24cae84fa877acbb\",\"/knowledge-medium/pr-preview/pr-1933/src/editor/contentFlush.js\":\"71215a8fe7b670c2\",\"/knowledge-medium/pr-preview/pr-1933/src/editor/defaultInteractions.js\":\"1381e80d9d719a48\",\"/knowledge-medium/pr-preview/pr-1933/src/editor/editSettleSignal.js\":\"2168fdb0ba2ba3af\",\"/knowledge-medium/pr-preview/pr-1933/src/editor/insertImage.js\":\"49e32b18e2858a0f\",\"/knowledge-medium/pr-preview/pr-1933/src/editor/referenceCompletionRange.js\":\"4a2a8078e257d79b\",\"/knowledge-medium/pr-preview/pr-1933/src/editor/referenceTargetTypes.js\":\"f7aad5b98784cba2\",\"/knowledge-medium/pr-preview/pr-1933/src/editor/syntaxContext.js\":\"ee848772f3f28b03\",\"/knowledge-medium/pr-preview/pr-1933/src/editor/triggerMatch.js\":\"d48812f52bb14d0f\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/AppRuntimeProvider.js\":\"59d86bca73d1f212\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/BlockFocusShellDecorator.js\":\"74891a98ae0a89e5\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/ExtensionRenderBoundary.js\":\"7743b27879afd6ec\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/PanelContentRecovery.js\":\"716f701ae91c52a7\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/apiCatalog.js\":\"3a1f516db86b9044\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/appRuntimeController.js\":\"37436ef5ce238bb0\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/approveExtensionHere.js\":\"8ed4d6aef9c8ae9c\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/armedCutAppMount.js\":\"19543f969fc8580b\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/batchableKeyedStore.js\":\"b80b4a7aa8430219\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/blockInteraction.js\":\"66384f84e2ff0cc2\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/blockSelectionAction.js\":\"144a661fd0410216\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/buildApprovalRecord.js\":\"0405ff81d0917580\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/compileExtensionModule.js\":\"9606d00b2e910319\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/compiledModuleCache.js\":\"b504ede94410f92c\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/continuousGestures.js\":\"e686912edff16698\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/core.js\":\"3803ecf5978b671f\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/defaultRenderers.js\":\"75c039d9a82c964b\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/definitionFanoutAppMount.js\":\"a7e86c8867a089a7\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/dialogAppMount.js\":\"68e1d8c7ad151e13\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/dynamicExtensionSeeds.js\":\"6dd0063eabc3b5d0\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/dynamicExtensions.js\":\"3601ec20abc0cbae\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/exampleExtensions.js\":\"21c316d88762c5b9\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/extensionApprovalStatus.js\":\"837a3e8e1ee79510\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/extensionImportPolicy.js\":\"b456aa250f69a339\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/extensionLoadErrorToast.js\":\"d32c8a856a760c9a\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/extensionLoadErrors.js\":\"3011721bcece5c8e\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/extensionLookup.js\":\"e8bcdf1c72468adb\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/extensionToggles.js\":\"9539e7dff0871d64\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/extensionUtilitiesCss.js\":\"17b6f28f0e7e507d\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/kernelPageDeletionGuard.js\":\"ae32fd0abccc3520\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/liveRuntime.js\":\"e02574184751b15a\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/normalizeExtensionSource.js\":\"1e12a23786986d53\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/openExtensionsSettings.js\":\"2cd8246e6fa2ad28\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/overridesCache.js\":\"b2e9dc14aa10d3ed\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/pluginIds.js\":\"8f62a668ebc04e42\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/processorRejectionToast.js\":\"c15124e8afec9c2d\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/runtimeActions.js\":\"7f1a8aaaef8a054a\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/runtimeContext.js\":\"a71fc20afd026dda\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/staticAppExtensions.js\":\"f367cea8d9710e81\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/staticDataExtensions.js\":\"06a1d3c6a55eb7d1\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/toastAppMount.js\":\"edd1a9fc315e2765\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/transpileExtension.js\":\"1d59da30e144bbce\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/useOverrides.js\":\"f6796d236645a3bb\",\"/knowledge-medium/pr-preview/pr-1933/src/extensions/useShortcutSurfaceActivations.js\":\"3f1eeb870fcff680\",\"/knowledge-medium/pr-preview/pr-1933/src/facets/discoverToggleTree.js\":\"80520cd313cd858f\",\"/knowledge-medium/pr-preview/pr-1933/src/facets/facet.js\":\"04d40379eb2b7954\",\"/knowledge-medium/pr-preview/pr-1933/src/facets/resolveAppRuntime.js\":\"15e149a5df7d85b4\",\"/knowledge-medium/pr-preview/pr-1933/src/facets/runtimeEvents.js\":\"4e98153c8e0fef34\",\"/knowledge-medium/pr-preview/pr-1933/src/facets/togglable.js\":\"f92ab72851121be9\",\"/knowledge-medium/pr-preview/pr-1933/src/facets/variantFacet.js\":\"10bc82907fd40fcd\",\"/knowledge-medium/pr-preview/pr-1933/src/facets/verbFacet.js\":\"b9b2b05927556fc9\",\"/knowledge-medium/pr-preview/pr-1933/src/hooks/block.js\":\"2dc5a34ce084d771\",\"/knowledge-medium/pr-preview/pr-1933/src/hooks/focusedChild.js\":\"1a224eb1b3f5cf1a\",\"/knowledge-medium/pr-preview/pr-1933/src/hooks/propertySchemas.js\":\"28f42e4642f4853f\",\"/knowledge-medium/pr-preview/pr-1933/src/hooks/typeRegistry.js\":\"67371822057de1a4\",\"/knowledge-medium/pr-preview/pr-1933/src/hooks/useAncestorCrumbs.js\":\"fd3884aaf1cb54c1\",\"/knowledge-medium/pr-preview/pr-1933/src/hooks/useAutocompleteListbox.js\":\"7c57d4a1b8776ea9\",\"/knowledge-medium/pr-preview/pr-1933/src/hooks/useDebouncedSearch.js\":\"38b64d07ce4aba1a\",\"/knowledge-medium/pr-preview/pr-1933/src/hooks/useDebouncedValue.js\":\"ea13219b26bc0945\",\"/knowledge-medium/pr-preview/pr-1933/src/hooks/useFacetValue.js\":\"c8ad125ef8c6b2dc\",\"/knowledge-medium/pr-preview/pr-1933/src/hooks/useIsFocalRender.js\":\"364516d6d1457999\",\"/knowledge-medium/pr-preview/pr-1933/src/hooks/useIsReadOnly.js\":\"a1b28896226012e8\",\"/knowledge-medium/pr-preview/pr-1933/src/hooks/useMaterializeBacklog.js\":\"e5fa95c649854d62\",\"/knowledge-medium/pr-preview/pr-1933/src/hooks/useMinuteClock.js\":\"f06032730d8e28c7\",\"/knowledge-medium/pr-preview/pr-1933/src/hooks/usePanelLayoutProjection.js\":\"49310593132eb4b2\",\"/knowledge-medium/pr-preview/pr-1933/src/hooks/usePendingInvitations.js\":\"a333c932820ffbff\",\"/knowledge-medium/pr-preview/pr-1933/src/hooks/useRendererRegistry.js\":\"266b752ca562e99c\",\"/knowledge-medium/pr-preview/pr-1933/src/hooks/useRetainedFieldRows.js\":\"92ec7d21292871c1\",\"/knowledge-medium/pr-preview/pr-1933/src/hooks/useWorkspaces.js\":\"228d4918d9d3a82e\",\"/knowledge-medium/pr-preview/pr-1933/src/lib/utils.js\":\"4f29c43bde106d8d\",\"/knowledge-medium/pr-preview/pr-1933/src/main.js\":\"5000c85a456e164e\",\"/knowledge-medium/pr-preview/pr-1933/src/markdown/MarkdownImage.js\":\"c5936dc4697b3bcd\",\"/knowledge-medium/pr-preview/pr-1933/src/markdown/blockSeparators.js\":\"41ffaa2199be449c\",\"/knowledge-medium/pr-preview/pr-1933/src/markdown/context.js\":\"419e246b548a3cfa\",\"/knowledge-medium/pr-preview/pr-1933/src/markdown/defaultMarkdownExtension.js\":\"28a3ebbd90b7163f\",\"/knowledge-medium/pr-preview/pr-1933/src/markdown/extensions.js\":\"49c10898aebef4d9\",\"/knowledge-medium/pr-preview/pr-1933/src/markdown/renderMarkdownHtml.js\":\"ee185819531bddc9\",\"/knowledge-medium/pr-preview/pr-1933/src/minimal-editor.js\":\"446ceacc63c2959a\",\"/knowledge-medium/pr-preview/pr-1933/src/paste/armedCut.js\":\"63a796afbd3e6f40\",\"/knowledge-medium/pr-preview/pr-1933/src/paste/captureMediaVerb.js\":\"de6132ec89130175\",\"/knowledge-medium/pr-preview/pr-1933/src/paste/clipboard.js\":\"fc9336c1ee99a074\",\"/knowledge-medium/pr-preview/pr-1933/src/paste/decision.js\":\"6723e7cdb39d09af\",\"/knowledge-medium/pr-preview/pr-1933/src/paste/operations.js\":\"2907f21616f5f515\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/account-header/AccountHeaderItem.js\":\"4ff84b40288614de\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/account-header/index.js\":\"a19b3704023a28f2\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"1c80ef6a050a5df7\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-dispatch-companion/askAgent.js\":\"b17d7bcd03393599\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-dispatch-companion/askedStore.js\":\"eb0066fd31c7a77a\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"dd17e97793879568\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-dispatch-companion/chipState.js\":\"3c20153beaba8739\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-dispatch-companion/dataExtension.js\":\"b84ec37075b52e5c\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-dispatch-companion/index.js\":\"5b6401f531b5cc78\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"ae5dcb63c24226df\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-dispatch-companion/retryAgent.js\":\"6d019a9a8934623c\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-dispatch-companion/schema.js\":\"fa24a23a32cd968e\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/AgentTokensDialog.js\":\"749aed4ea43383df\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/BridgePairingDialog.js\":\"393e9397315a22a6\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/addMedia.js\":\"a1080dbe4d999940\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/agentViews/backlinks.js\":\"b2ca2e5e09d09a2d\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/agentViews/block.js\":\"0432717518eee00e\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/agentViews/context.js\":\"1969c16d6e3f7658\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/agentViews/displayIds.js\":\"df96edb8376cc8cf\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/agentViews/index.js\":\"ea02c00f9acd9fef\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/agentViews/outline.js\":\"a9af7a74cff67f1e\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/agentViews/properties.js\":\"3349ee9b4e2a65ab\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/agentViews/refs.js\":\"b9a9b4a34e3bd67a\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"09ea5dc097d1644d\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/agentViews/search.js\":\"267929121f491825\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/agentViews/shared.js\":\"07b0b97ec37bdd3f\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"2ac8693f7ad16bd9\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/agentViews/text.js\":\"93b202f8b3ee36b8\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/agentWrites.js\":\"73f1c02b990cddf9\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/authoringCatalog.js\":\"7d9ac0bd406b1617\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/blockRefTargets.js\":\"0690bbd1625bb1c8\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/bridge.js\":\"8f0641cbdddc65c8\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/bridgeLoop.js\":\"99c7ece47b01b6d7\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/changeHistory.js\":\"4fff3428ed4728fb\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/commands.js\":\"5cf2cbb3df708173\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/commentsCommands.js\":\"a5b503c251c3fd5b\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/dataExtension.js\":\"ee0864ab29b685e9\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/dataModelGuide.js\":\"ce774693c8aab1fd\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/dayPropertyInputs.js\":\"5c166bc4f118fb4a\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/describeRuntime.js\":\"0c93388456030ca0\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/extensionLint.js\":\"cee6779a8d39c6af\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/grainAudit.js\":\"a19871dca8cc1e60\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/healthCommand.js\":\"d1856d47b56a9d72\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/index.js\":\"1c6593a955d20cef\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/presetIdentity.js\":\"ab7c7c8cad1f6544\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"23aaa7126391a7fc\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/readMedia.js\":\"02053cd1367e1092\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/schema.js\":\"21d4c00ce8ddfac6\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/serialization.js\":\"fe7afdff0601c031\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/targets.js\":\"a12eed3ad0445a76\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/tokens.js\":\"ab00a9df3e8177bc\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/watchEvents.js\":\"78034c333b0a0f61\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/workspaceGuard.js\":\"e9203693553f625f\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/agent-runtime/writeCommands.js\":\"c97c1ae0d932bfca\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/alias/AliasCollisionToast.js\":\"a751be4c5b45986b\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/alias/DuplicateNameBanner.js\":\"9039645593cd4f19\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/alias/collisionMerge.js\":\"cbf1b0ffaac3cddd\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/alias/dataExtension.js\":\"ab4f5a494a34213d\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/alias/index.js\":\"fdff796236cc3fff\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/alias/mergeCollisionAction.js\":\"1252b459facd5912\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/alias/pageStyling.js\":\"a6beb3a9da5a13ec\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/alias/rejectionToast.js\":\"38d6079abec6711f\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/alias/syncProcessor.js\":\"3e06a9dc6eb18103\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/actions.js\":\"ffdf411c58802a77\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/addComment.js\":\"66dd93769b9e3745\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/anchor.js\":\"626429d2677b67d4\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/anchorState.js\":\"e70afa1adbf719d3\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/commentLinks.js\":\"87ce0621ca7b6bf9\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/confirmThreadDeletion.js\":\"01f77cf6bc5de23f\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/container.js\":\"38caed93f675c675\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/dataExtension.js\":\"56e62133940ee635\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/deleteComment.js\":\"2c3ae69685d60fad\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/highlights.js\":\"5ebcc9d3a9a686e0\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/index.js\":\"4344d5ad99c43927\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/linkedCommentsPill.js\":\"3a268b63a0cfe418\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/margin.js\":\"c54bd0026cb062c2\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/marginAnchorLinks.js\":\"ac02cf6cdcd31ee2\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/marginSchema.js\":\"1b23798fa92b31fe\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/newComment.js\":\"0aca0b65f2acf79e\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/ownThreadPicker.js\":\"1598b6b6509241d1\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/placement.js\":\"d1f0de511a97dc4e\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/queries.js\":\"40fd3161556c5e82\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/quotePosition.js\":\"9cd44f1076b64846\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/quotedIn.js\":\"e0595ecb6071d8de\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/quotedRange.js\":\"945414fd76b740b9\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/rangeRefs.js\":\"02ff1a5b6aad8c33\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/readHighlights.js\":\"2a33e3f1b8eeca8a\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/readSelection.js\":\"8bbaf3f39bbff627\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/readSelectionUi.js\":\"8a91167d168f59de\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/reanchor.js\":\"19aa5a949d2f3196\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/schema.js\":\"4dd8237ffd31b429\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/scope.js\":\"c3e9614c0cf7d145\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/scopeThreads.js\":\"ce740a793a5fac82\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/splitRetarget.js\":\"b5214d3b9c841505\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/suggestionCard.js\":\"f49302b42f2d5cb5\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/suggestions.js\":\"757d32d80ef7a7b3\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/summaries.js\":\"fb3ce377ea7a38ce\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/summaryBatch.js\":\"1c06b684010a08fc\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/surface.js\":\"bde515f84b0bf154\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/threadNavigation.js\":\"61636c35ad5261bc\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/threads.js\":\"a1f7def680a4064a\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/ui.js\":\"d7ba86c6a5daec46\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/annotations/uiStore.js\":\"f736d23a668e700b\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/app-intents/appIntents.js\":\"f87e2a97f0ce63e1\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/app-intents/index.js\":\"a3089b1dd36d7424\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/app-update-prompt/index.js\":\"afe9b464becc9b6d\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/app-update-prompt/status.js\":\"8dfddf43eff44924\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"53b81f19ed4a860c\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/MediaBlockRenderer.js\":\"52d30d4a80143501\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/MediaDownLaneReplicator.js\":\"af021794ba664051\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/MediaUploadReconciler.js\":\"fff47139552f2382\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/assetDownLane.js\":\"2bcbe7dbe5ece29f\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/assetResolver.js\":\"f1bf3156656e265f\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/assetUpload.js\":\"82c07ca721ec70dd\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/attachmentCleanerIO.js\":\"e95c85e24a7340cb\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/audit/supabaseAuditIO.js\":\"3e761893f5f1d1f5\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/blobStore.js\":\"2cd414a9ead8a831\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/browserMedia.js\":\"25172dc874aa1138\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/byteStore.js\":\"d4b320cbc757444d\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/cleanerIO.js\":\"fd6e6b440b78d510\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/cleanupAttachments.js\":\"d4675c9e126ba753\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/dataExtension.js\":\"5afe222bdf649bf6\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/downLane.js\":\"97209c0fdf110127\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/index.js\":\"2ea76aba651aff39\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/insertImageContribution.js\":\"143f7a02a10d54f9\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/laneArming.js\":\"aec31a708422d203\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/laneLock.js\":\"7c0db1aef7c59f25\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/mediaBlock.js\":\"6a2f12116629533a\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/mediaCapture.js\":\"94a3273129b07c0e\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/mediaLanes.js\":\"6796650816643fe6\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/mediaViewers.js\":\"ce0ade4abef44333\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/mediaViewersFacet.js\":\"fc6198db4e7ec805\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/pasteCapture.js\":\"a0b74410934b5cd3\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/resolver.js\":\"ebe7c08c0f002904\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/retryUploadsAction.js\":\"0af5dd5b1af8b085\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/storagePaths.js\":\"21303e87054a7f12\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/uploadDrain.js\":\"a99ebd5105b97c16\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/uploadLaneStatus.js\":\"801c40d496a6626e\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/uploadReconcile.js\":\"b444db858991b89b\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/uploadRecovery.js\":\"ddcbcae4ae8c7e2c\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/uploadStore.js\":\"c4dc3e763986ffe8\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/attachments/useAssetObjectUrl.js\":\"730e25044376640c\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"3f0f12ff6d8ca90c\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/backlinks-view/BacklinksViewSection.js\":\"602e93856df64a02\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/backlinks-view/facet.js\":\"fe8741c4184be1e6\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/backlinks-view/index.js\":\"d11dca18caad8be9\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/backlinks-view/prop.js\":\"e1ce4df01d3627ff\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/backlinks/BacklinkFilters.js\":\"984054518eb7954e\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"18b5f1b6c819d5b5\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/backlinks/BlockEntry.js\":\"8ef819bde0425b49\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/backlinks/LinkedReferences.js\":\"32f174d73c9e5288\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"6e85f5dd0df79c79\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/backlinks/dailyNoteDefaults.js\":\"b86ebb4fc52e263d\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/backlinks/dataExtension.js\":\"fe7fa1487978017d\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/backlinks/edgeExclusions.js\":\"0d942c284b8dbca0\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/backlinks/filterProperty.js\":\"7d60a15ff03c22a0\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/backlinks/index.js\":\"0d65b946837752be\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"394890227184d7f7\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/backlinks/inline-counts/applies.js\":\"ebc90ea09e2f84ff\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/backlinks/inline-counts/countQuery.js\":\"47b5eccdfa86b02e\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/backlinks/inline-counts/expansionStore.js\":\"b69b3fd2269e789f\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/backlinks/inline-counts/index.js\":\"0286ff6683dcae75\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"2d73c88d93bb1342\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/backlinks/presentationInvalidation.js\":\"cc471660e7d0b16b\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/backlinks/propertyEditorOverride.js\":\"0dd97e83babe0897\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/backlinks/propertyFilter.js\":\"6c4a63a5708c65a8\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/backlinks/query.js\":\"e9db850a2480b4a5\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/backlinks/resolveFilter.js\":\"2cccd897523ead48\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/backlinks/sourceBatch.js\":\"28a76045044f920e\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/backlinks/sources.js\":\"0ec8a90c4f0bea02\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/backlinks/useBacklinks.js\":\"6ccf79459c991c1c\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"74194dbf79ff8a60\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/birthday/BirthdayCelebration.js\":\"f2ceb246a52331fd\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/birthday/BirthdayOverlay.js\":\"3c51301529126a6e\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/birthday/gate.js\":\"388c3296759caeca\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/birthday/index.js\":\"42bed58cdb7e8445\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/birthday/wolfTheme.js\":\"db10172f00803aef\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/block-drag/BlockDragLayer.js\":\"aac3564f47f7c1d5\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/block-drag/dragController.js\":\"361c307e2b199b68\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/block-drag/dropTarget.js\":\"281f0f6766621203\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/block-drag/index.js\":\"3e2eacc420456aa6\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/block-drag/projection.js\":\"d81e068d1b857c56\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/block-info/BlockMetaCard.js\":\"f44523ae989f290a\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/block-info/index.js\":\"eefcf93e791b0f6f\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/block-tagging/AddTagDialog.js\":\"874bc3d8152a6310\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"058c3e260e5681e5\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/block-tagging/TagNameIssueHint.js\":\"1c6f0b6c59a02ed7\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/block-tagging/addTagAction.js\":\"4750d075cb851ee6\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/block-tagging/appendTag.js\":\"484e44232bb445bc\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/block-tagging/config.js\":\"ec6146ec534da513\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/block-tagging/dataExtension.js\":\"6057bee4a8d3879d\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/block-tagging/index.js\":\"93ed578bd87ee841\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/block-tagging/propertyEditorOverride.js\":\"b5bd02c1b0f15613\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/breadcrumbs/BreadcrumbList.js\":\"3b9e9832f4abc7eb\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"fb7e848b9d079de7\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/breadcrumbs/Breadcrumbs.js\":\"52b36eea3f462aea\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"c0966a91d380c203\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"496fa83abe00df73\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/breadcrumbs/index.js\":\"f11bc1dedf2b5555\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"514bcb04a76d1a9f\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/character-counter/CharacterCountItem.js\":\"17e619ae42111295\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/character-counter/ProfilePropertyEditor.js\":\"8da75abe41a84d67\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/character-counter/actions.js\":\"22bd3a68a866a802\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/character-counter/blockType.js\":\"84373324ac3b8bcf\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/character-counter/charCount.js\":\"2906c8c7a54301a1\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/character-counter/dataExtension.js\":\"8209742adc947c8b\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/character-counter/index.js\":\"9ac1d9eb0cc0cc60\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/character-counter/profiles.js\":\"ade36dce27561a9a\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/character-counter/properties.js\":\"51f3b8ad62d9dcc9\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/character-counter/subtree.js\":\"8adcb8453879632d\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/character-counter/textCounts.js\":\"6fcd60aa0ff5cd7b\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/colemak-keybindings/index.js\":\"dcd787d68492cf78\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/command-palette/CommandPalette.js\":\"fad89b6c92e878b3\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/command-palette/HeaderItem.js\":\"3903b9230a4f8b69\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/command-palette/context.js\":\"0143be15220177c5\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/command-palette/index.js\":\"3fed347ffeff6cc1\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/command-palette/selection.js\":\"40cd203b94df435c\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/command-palette/toggleStore.js\":\"69a2333bfe9fde51\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/command-palette/useCommandPaletteActions.js\":\"1e7d23178b6fd856\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/contributors/ContributorBadges.js\":\"6e52fe12ece3bf8d\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/contributors/ProfilePicture.js\":\"4108ff92a56c9289\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/contributors/author.js\":\"b1943aa15b7cd5d7\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/contributors/codeMirrorExtensions.js\":\"bfda7706b70e7816\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/contributors/dataExtension.js\":\"7dec1fa86b408aae\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/contributors/index.js\":\"2f3687aa18001957\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/contributors/mentionAutocomplete.js\":\"a593a68d8e10a330\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/contributors/processor.js\":\"755f1e3038d10c6c\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/contributors/profiles.js\":\"3c38f0c980edf34f\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/contributors/queries.js\":\"32624e18ce500449\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/contributors/schema.js\":\"ace73882fefd587e\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/contributors/useCommentAuthor.js\":\"504d7f50376f2a85\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"09c5fc7235963244\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/cursor-follows-scroll/followOrigin.js\":\"407d23b3a04a487f\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/cursor-follows-scroll/index.js\":\"db1d4f48f14609c7\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"f653efc351821cb4\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"1353a79d2d7a7f72\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/daily-notes/CalendarGrid.js\":\"9e0124e298603f0f\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/daily-notes/DailyNotePicker.js\":\"79c0e3b6339fbb80\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"dd13e872b3ec5e06\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/daily-notes/DateNavDecorator.js\":\"cc1c6555565f658b\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/daily-notes/DateScrubOverlay.js\":\"48e183155f6112f6\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/daily-notes/DayPropertyControl.js\":\"58760fc32ef05a64\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/daily-notes/DayValueReferenceControl.js\":\"2730c2dd008b9d98\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/daily-notes/HeaderItem.js\":\"a46d337625ba46f7\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/daily-notes/ReschedulePicker.js\":\"993d3d3b7f356fce\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/daily-notes/SpreadDatesDialog.js\":\"6962cdd7f8cec09c\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/daily-notes/actions.js\":\"b0daf12d4bf2742f\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/daily-notes/blockDateAdapter.js\":\"892855615a2d3ba4\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/daily-notes/calendar.js\":\"13bacba1a7ff0a2a\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/daily-notes/dailyNotes.js\":\"f73342107b54f141\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/daily-notes/dataExtension.js\":\"8f2a8755d296afdb\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/daily-notes/dateScrubActions.js\":\"8f62544b0c70ec0f\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/daily-notes/dateScrubGesture.js\":\"87e5b01a3a439194\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/daily-notes/dateScrubGestureActions.js\":\"806325e8f74f7f0f\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/daily-notes/dateScrubRecognizer.js\":\"f8e7e5ac65fd7398\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/daily-notes/dayProperty.js\":\"5725bae6825eba62\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"f40cbaf2b944122e\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/daily-notes/deletionGuard.js\":\"b0df245e437f76bb\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/daily-notes/dueQuery.js\":\"24e17a098779f2de\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/daily-notes/index.js\":\"cf1939f88bb3a63f\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/daily-notes/landing.js\":\"b8d703ba22f3f82b\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/daily-notes/localSchema.js\":\"339f15fe2efc038d\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/daily-notes/referenceDateAdapter.js\":\"bd4dcdc0674d0afc\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/daily-notes/rescheduleAction.js\":\"42ce4e81205fc435\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/daily-notes/schema.js\":\"b7cab2f4e040ca2e\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/daily-notes/spreadBlockDates.js\":\"a655acbb74804c4a\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/daily-notes/spreadDatesAction.js\":\"7428e4f1ab3d7bce\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/daily-notes/today.js\":\"10adb5989d438f08\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"3d9c9c6f40eaf8ae\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"c6c46dfc206042ab\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/data-integrity/audit.js\":\"b496228c88046b12\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/data-integrity/auditAction.js\":\"5f02676ffb5b9066\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/data-integrity/auditRanges.js\":\"80fcf76f88a08762\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/data-integrity/diagnosticsSource.js\":\"d853bafa21a12424\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/data-integrity/divergenceScan.js\":\"c537c3447bac8271\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/data-integrity/index.js\":\"240cf17ad09fccf2\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/data-integrity/propertyChildrenChecks.js\":\"5e1d57ec39226395\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/data-integrity/referencesMirror.js\":\"d69338963c977d7b\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/data-integrity/rowJson.js\":\"71df63702c91522b\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/data-integrity/schedule.js\":\"104fc2adeef8f2f4\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/data-integrity/store.js\":\"100adc2200ac5b12\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/db-maintenance/action.js\":\"ed09a990bf16d4a1\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/db-maintenance/index.js\":\"bb09f474fd008086\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/db-maintenance/plugin.js\":\"15af0d41e14f0cc7\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"246276f5fc8e5e7a\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/db-mirror/actions.js\":\"58db22a1739c6f8c\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/db-mirror/changeMarker.js\":\"365e700f5dff7ff6\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/db-mirror/diagnostics.js\":\"579e9aa59aea4254\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/db-mirror/fileSystemAccess.js\":\"b23cf8773bbe121c\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/db-mirror/filenames.js\":\"eca70ed2a61a0e95\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/db-mirror/index.js\":\"43a49ded75501eb8\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/db-mirror/mirror.js\":\"ccc4f364f1c9de5a\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/db-mirror/runLock.js\":\"e06277ea53ea5304\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/db-mirror/runtimeHealth.js\":\"870f54f35c21bb7c\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/db-mirror/schedule.js\":\"a911ef2ccd75a6d9\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/db-mirror/store.js\":\"68a47157a11846cb\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/default-themes/index.js\":\"f5463ba3fa8861f1\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/default-themes/themes.js\":\"0431dcfeb51ba1d6\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/diagnostics/facet.js\":\"e1adaaca9601858c\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/diagnostics/useDiagnostics.js\":\"7cdaa07cbb5b4fba\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/extension-prompts/dismissals.js\":\"d67028974c9506c9\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/extension-prompts/index.js\":\"5d868fabde2e6bc7\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/extension-prompts/status.js\":\"8123c23d531e7f84\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/extension-prompts/store.js\":\"fde43993b05c04c4\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"b8dd491708841e31\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/extensions-settings/ExtensionsSettings.js\":\"427afc580fb76524\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/extensions-settings/actions.js\":\"45b4b4dd447d5ebf\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/extensions-settings/config.js\":\"1a6820d5119591a3\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/extensions-settings/dataExtension.js\":\"3459659006ffb6c0\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/extensions-settings/effect.js\":\"826369f2871cab75\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/extensions-settings/index.js\":\"0ac995b75dc72be4\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/extensions-settings/propertyEditorOverride.js\":\"71f07533343e710e\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/extensions-settings/useToggleTree.js\":\"948e9c4bb22e41f3\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/extract-type/ExtractTypeDialog.js\":\"50bfd41d60ed0887\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"80f1bbab90167f6b\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/extract-type/PropertyShapePicker.js\":\"21a8426e669a65c7\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/extract-type/action.js\":\"710b57100964c31c\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/extract-type/index.js\":\"d061f8c546b2f61b\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/find-replace/FindReplaceDialog.js\":\"c0c31cd4afd0d37a\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/find-replace/HeaderItem.js\":\"120de1cb7d992b7c\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/find-replace/dataExtension.js\":\"064c9414cdd08ec3\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/find-replace/index.js\":\"c917534eeef4dba0\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/find-replace/search.js\":\"6b189fdf444571b7\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/find-replace/toggleStore.js\":\"9b5ad5c283b4c11e\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/geo/LocationPropertyEditor.js\":\"c54930d7eaccab18\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/geo/MapView.js\":\"82c41083b1c05069\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/geo/blockTypes.js\":\"401da1abc2718890\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/geo/codeMirrorExtensions.js\":\"d3600e77a50b74bd\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/geo/createOrFindPlace.js\":\"ed86da341420b726\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/geo/currentLocation.js\":\"2f14201985e93e64\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/geo/dataExtension.js\":\"ea5ba53151470f33\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/geo/geoContentDecorator.js\":\"ad17e12e3e815103\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/geo/googlePlacesClient.js\":\"d88008493fecba49\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/geo/index.js\":\"c7ac0eec5f1359fb\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/geo/locationsPage.js\":\"645b344967132351\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/geo/mapViewport.js\":\"5a92a742aeebf8a6\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/geo/pickCurrentLocation.js\":\"eb6c3edbefcca627\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/geo/placeAutocomplete.js\":\"a1cf8c720cbad5a7\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/geo/placeNameCollision.js\":\"cd3017356e34de51\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/geo/properties.js\":\"748b5c320f15ecde\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/geo/propertyEditorOverrides.js\":\"499a2bd388bfb5f5\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/geo/query.js\":\"773709d291b73267\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/geo/usePlaceSearch.js\":\"cb9d6f48915cfd94\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"5c01c17babd3b4eb\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"89fc905f3392e674\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"fec39eacd3047967\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/grouped-backlinks/config.js\":\"9e6696012f97f36d\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/grouped-backlinks/dataExtension.js\":\"35daa01874abab66\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/grouped-backlinks/facet.js\":\"205d387a1740d9be\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/grouped-backlinks/grouping.js\":\"57e5bd867cd3e5d1\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/grouped-backlinks/index.js\":\"dfcdbad95c4820fd\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"000ef668441a4bff\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/grouped-backlinks/query.js\":\"a0ed35c777955b2b\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/grouped-backlinks/resolveConfig.js\":\"8beee4ac0b9d10c6\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"b641f9644b378de3\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"3df75204405d8822\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/html-document/HtmlDocumentContent.js\":\"3068405ea417c9ef\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/html-document/HtmlFrame.js\":\"23c762a0a593737c\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/html-document/actions.js\":\"5c632979562104a0\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/html-document/blockType.js\":\"7a810ac7dc530f09\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/html-document/confirmRunScripts.js\":\"89f19a3780226808\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/html-document/dataExtension.js\":\"06bceda6271b59b0\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/html-document/frameAnnotations.js\":\"e241d9118da4c4b7\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/html-document/frameDocument.js\":\"054b837b6c9e0428\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/html-document/frameTheme.js\":\"ddb4a1173cf83920\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/html-document/index.js\":\"acae173f6f2995dd\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/html-document/scriptConsent.js\":\"4550c9b671a9f95c\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/html-document/sourceMap.js\":\"a10fcbea704d1c34\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/html-document/useDocumentScripts.js\":\"7383ae2eb3905f93\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/interaction-metrics/index.js\":\"ea91b8cced4115a4\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/interaction-metrics/record.js\":\"103ec24b8b214e3c\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/interaction-metrics/recordStore.js\":\"5c0b3568fac5df0a\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/interaction-metrics/responsiveness.js\":\"a6b6dadfde00f6a9\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/interaction-metrics/schedule.js\":\"a709ffc22f157858\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/interaction-metrics/sessionContext.js\":\"6d223526a2cf7ae1\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"dc04cf84987ab329\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"c2ac06d6c26b729d\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/keybindings-settings/actions.js\":\"f424b9fc6321ae61\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/keybindings-settings/config.js\":\"1eca17c22f680778\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/keybindings-settings/dataExtension.js\":\"5a195dcd9a6e5f64\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/keybindings-settings/effect.js\":\"e58c2544413047ac\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/keybindings-settings/index.js\":\"fb15ffcc0b5e8c4a\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/keybindings-settings/keyCapture.js\":\"f36067446fa174b6\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/keybindings-settings/overrideStore.js\":\"f952f47d9d662994\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"c2988ba119521c90\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/left-sidebar/HeaderItem.js\":\"2b913ec2f1b56701\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/left-sidebar/LeftSidebar.js\":\"349bc21b24a64a85\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/left-sidebar/actions.js\":\"b3b0c4808168153e\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/left-sidebar/facet.js\":\"a387e02fdab7691a\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/left-sidebar/index.js\":\"7cf60a07f9dc9d63\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/left-sidebar/shortcuts.js\":\"e78ec2227ebb520a\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/left-sidebar/toggleStore.js\":\"e4e1eb54bb67b812\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/merge-blocks/MergePicker.js\":\"a99f6e1516c11360\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/merge-blocks/index.js\":\"f32f7134806e4055\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/merge-blocks/mergeAction.js\":\"07ae7129ecc84bca\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/merge-blocks/strategy.js\":\"74c0489606fe3387\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/mobile-bottom-nav/Button.js\":\"63fb8d0e774edfa5\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"ce0ef7c221b5e551\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/mobile-bottom-nav/defaultItems.js\":\"d1139b3c731a28dd\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/mobile-bottom-nav/facet.js\":\"043ba497a366c07f\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/mobile-bottom-nav/index.js\":\"b0855843204ebf0d\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"e121fa17666ec306\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/mobile-keyboard-toolbar/actions.js\":\"955240f8e163f78e\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"d0d4837f3334455c\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/mobile-keyboard-toolbar/facet.js\":\"23ef040f9018262e\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/mobile-keyboard-toolbar/index.js\":\"4e008436c3db67db\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/move-blocks/MoveDestinationPicker.js\":\"4d1470661cb3c550\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/move-blocks/blockSubtreeMembership.js\":\"96b7cd247b843b93\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/move-blocks/contextMenuItem.js\":\"4513df5f65f35c51\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/move-blocks/index.js\":\"51e9a22c9f80be49\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/move-blocks/moveAction.js\":\"3047ad968d16d8ad\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/move-blocks/moveBlocks.js\":\"558ca8637db87aae\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/move-blocks/selectionAfterMove.js\":\"917be867c4b8dc0b\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/onboarding/TutorialBanner.js\":\"036a9fd2971f31f8\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/onboarding/action.js\":\"9e51de127276ad7a\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/onboarding/bannerDismissal.js\":\"2144570a05b16528\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/onboarding/documents/cheatSheet.js\":\"617c2bc1e09f443f\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/onboarding/index.js\":\"1c62165ffac42691\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/onboarding/keys.js\":\"c80f05272888b950\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/onboarding/landing.js\":\"f009cbc80eb1c910\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/onboarding/outline.js\":\"32025288d9385dcb\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/onboarding/seed.js\":\"283bf5773278a9b0\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/perf-monitor/PerfTrendDialog.js\":\"194a5b900829afa5\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/perf-monitor/analyze.js\":\"d0f5d5ef0398af3f\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/perf-monitor/diagnosticsSource.js\":\"12928ca21b3ab5f1\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/perf-monitor/index.js\":\"0d541c6381358f91\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/perf-monitor/load.js\":\"0b0060e6c76bbebe\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/perf-monitor/monitorRun.js\":\"4ad02b1f0b28a99b\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/perf-monitor/schedule.js\":\"0095307de6a4bbc7\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/perf-monitor/series.js\":\"56c9162737bf313c\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/perf-monitor/store.js\":\"30abafab82de609a\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/perf-monitor/trendAction.js\":\"f68b7ca6f2f82703\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/perf-monitor/verdict.js\":\"9a1523cefe6a561d\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/plain-outliner/clickToEditAction.js\":\"fe28cf18af380ef6\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/plain-outliner/index.js\":\"daa4e3319b45578d\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/plain-outliner/interactions.js\":\"ae5373d360ba9764\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"8a0808971161702b\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/properties-migration/MigrationGate.js\":\"6b956ede24a1a0e5\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/properties-migration/MigrationGateDialog.js\":\"ae27c24e7d502d69\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/properties-migration/action.js\":\"5c41f5660671fb03\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/properties-migration/index.js\":\"e829d41bb41e41d9\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/properties-migration/localRunMessage.js\":\"5b133b32313af39d\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/properties-migration/plugin.js\":\"1b6fc1c04409fdd6\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/properties-migration/progressReport.js\":\"c3137b09bb7b86ca\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/properties-migration/sweepProgress.js\":\"45210f6456024ffc\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/property-rows/FieldRowRenderer.js\":\"b855822ad1ac3422\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/property-rows/ValueRowRenderer.js\":\"95900a33eedf679a\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/property-rows/actions.js\":\"6db7501113966154\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/property-rows/autocomplete.js\":\"54e98b5d99d62c14\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/property-rows/fieldRow.js\":\"01e9450b1183685e\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/property-rows/index.js\":\"1a5f517d0408313b\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/property-rows/referenceWarning.js\":\"47215755429c0599\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/property-rows/valueAutocomplete.js\":\"e48890c5eaf7439f\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/property-rows/valueSchema.js\":\"8fc7d421b311777f\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/quick-find/HeaderItem.js\":\"54294e1abe9200c8\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/quick-find/QuickFind.js\":\"cee5aedb0b65bcae\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/quick-find/index.js\":\"4a84159a04ae4691\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/quick-find/recents.js\":\"291ee6c86f581653\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/quick-find/resultItems.js\":\"d84d6162404621a6\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/quick-find/selection.js\":\"2b0ed7d5bcf49d71\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/quick-find/toggleStore.js\":\"3858bcc0c0c00842\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/recents/HeaderItem.js\":\"83020c5ed9d7fb2f\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/recents/RecentsPageBlockRenderer.js\":\"e9dd6c50a0652d36\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/recents/grouping.js\":\"eee40fa39ccb4fd3\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/recents/index.js\":\"2e0d80efdc5e96b3\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/recents/target.js\":\"7c9e0d3ff047396d\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/references/codeMirrorExtensions.js\":\"4a44078dc840960b\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/references/contentPrefill.js\":\"88f208ac25fe7644\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/references/dataExtension.js\":\"77db81e251b86f09\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/references/index.js\":\"cc5f750b728be815\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"06dd53078d260e2b\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/references/invalidation.js\":\"85e4f62e80a0a2ea\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/references/localSchema.js\":\"0905b9331d8e87dd\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/references/markdown/blockrefs/index.js\":\"f8c78c8ead3dfeac\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"0339e391c8d85796\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/references/markdown/index.js\":\"048c8961ff13cea8\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/references/markdown/referenceNode.js\":\"1797f9b57f82b53f\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/references/markdown/remark-reference-occurrences.js\":\"4e619638a2a5c6e6\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"d506674f29c014da\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/references/markdown/wikilinks/index.js\":\"fcc25a339b10f48e\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"64adf640ab0976af\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"d086ed02fcfd946d\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/references/mergeRetargetProcessor.js\":\"08bd9247acea8b8e\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/references/parseFence.js\":\"58700a0dabbbd507\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/references/referenceParser.js\":\"cebb40a5d4a9e3a4\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/references/referenceProjection.js\":\"36f1a5c5649d0cf5\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/references/referencesProcessor.js\":\"e1becac7237877d0\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/references/renameProcessor.js\":\"0f7468acf0d6dc41\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/references/spanReplacement.js\":\"d15a03a5919306f1\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/rich-paste/htmlToOutline.js\":\"9db10cd4d9a4475d\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/rich-paste/index.js\":\"57f74ca86e90b01b\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/rich-paste/normalizeClipboardDom.js\":\"3fa2cffca8b83acb\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/rich-paste/pasteDecision.js\":\"5b101519492d4fc7\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/roam-import/action.js\":\"8000200c126fd4e5\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/roam-import/blockIds.js\":\"8212826f9d15392e\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/roam-import/content.js\":\"e7d3b5748484433a\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/roam-import/effect.js\":\"836b65ac1a01d9c6\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/roam-import/ids.js\":\"290891c3292bd58c\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/roam-import/import.js\":\"ab3687f76075df31\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/roam-import/index.js\":\"092b3de7d52b8cb5\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/roam-import/plan.js\":\"356f39cafcad6f54\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/roam-import/plugin.js\":\"a11e848cc954aaf4\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/roam-import/promotion.js\":\"c169c46ab21138f9\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/roam-import/properties.js\":\"bbb4d0c49f7b1d29\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/roam-import/references.js\":\"f8325aa9ee732bec\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/roam-import/report.js\":\"5cd9a749bdca3375\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/roam-import/roamMemo.js\":\"5f927a9cb6572786\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/roam-import/runtime.js\":\"6f0c8f5fb1016fff\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/roam-import/schemaReconciliation.js\":\"f691a8fc82d66932\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/roam-import/srsMarkers.js\":\"86fddf1c90863f70\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/roam-import/todo.js\":\"c8f4c1e55ffbc370\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/roam-import/typeCandidates.js\":\"694e1e79b9934f1f\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/roam-import/types.js\":\"b70e491640f06e72\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/search-health/index.js\":\"6565180ba901b265\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/search-health/store.js\":\"45839570343e3202\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/shortcut-help/HeaderItem.js\":\"7cc09defc14b96ce\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"32bffb40a1a9de39\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/shortcut-help/index.js\":\"c0d0bae645f9c760\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/shortcut-help/model.js\":\"781ed2b7c080d848\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/shortcut-help/toggleStore.js\":\"9cd15b68798124c9\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/shortcut-help/useKeyInspector.js\":\"af905828aa4ac1f3\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"85c8fff93983801f\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/spatial-navigation/ShellDecorator.js\":\"dc449b727f1ccb7e\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/spatial-navigation/actions.js\":\"a64dd3f9d8cf499e\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/spatial-navigation/exclusionsFacet.js\":\"4da3d6df8bf27659\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/spatial-navigation/index.js\":\"d141edfa7a010640\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/spatial-navigation/shell.js\":\"85f12a8f3b04ae0d\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/spatial-navigation/surface.js\":\"f69c73e080b48a0e\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/spatial-navigation/walker.js\":\"bc26f7a994c87051\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/srs-rescheduling/RescheduleToast.js\":\"434c6b907db73d5f\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/srs-rescheduling/dataExtension.js\":\"9c7db6b1108aab97\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/srs-rescheduling/index.js\":\"93e617fd07c3031e\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/srs-rescheduling/indicator.js\":\"b4871812d503482c\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/srs-rescheduling/moveSrsState.js\":\"08d4f19380748028\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"48711e31e91fd577\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/srs-rescheduling/scheduler.js\":\"007b4ca51153c57c\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/srs-rescheduling/schema.js\":\"2c5f984b54113421\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"87b784c5584b2a5b\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/srs-rescheduling/srsClipboard.js\":\"3ad8d761d1aece9e\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"e9e2e9785232791b\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/srs-review/DailyNoteReviewHint.js\":\"027c3664f2566425\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/srs-review/DeckPicker.js\":\"bea9d7ba345633a4\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/srs-review/ReviewControls.js\":\"40989bf8a95ae99b\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/srs-review/ReviewDeckRenderer.js\":\"b7b304eab2205c3e\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/srs-review/ReviewSession.js\":\"683969092b060367\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/srs-review/actions.js\":\"fa60a05479cee153\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/srs-review/archive.js\":\"fdafb055f8d932bc\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/srs-review/dataExtension.js\":\"1a147fc2f682e2b9\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/srs-review/deck.js\":\"9753abc6844834e3\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/srs-review/dueQuery.js\":\"89fcf43e83ee6269\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/srs-review/gradeDecision.js\":\"2aed25336f964071\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/srs-review/index.js\":\"f9da2629ef8ed137\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/srs-review/keyHints.js\":\"718d92299464b5ef\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/srs-review/reviewCardLayout.js\":\"1b94ae3d8c323702\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/srs-review/reviewProgress.js\":\"8bd5c92346862146\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/srs-review/schema.js\":\"7518c203450c837e\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/srs-review/useDueCards.js\":\"7553fa4e8c716b0b\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/startup-metrics/index.js\":\"488129c40ccb8081\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/startup-metrics/record.js\":\"bc4729ee87c76dd4\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/storage-persistence/index.js\":\"fb54f1b404fa3995\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/storage-persistence/persistenceStatus.js\":\"5296d239e144a156\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/storage-persistence/requestAction.js\":\"9932249d3ff6803b\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/supertags/TypeChipsDecorator.js\":\"8fefb72f87285eef\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/supertags/codeMirrorExtensions.js\":\"8cf854cd58b253a7\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/supertags/index.js\":\"c5c42970366c8060\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/supertags/typeAutocomplete.js\":\"bdb54db03d9d30ac\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"398a32f635e68627\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/swipe-quick-actions/actions.js\":\"d9d5cd9fb9d584ec\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/swipe-quick-actions/anchor.js\":\"0bb81670fbbdc92e\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/swipe-quick-actions/events.js\":\"7f5c880cbeac21f0\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/swipe-quick-actions/gestureActions.js\":\"01df4fcf3d816b55\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/swipe-quick-actions/index.js\":\"307223eb527e2a1b\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"1f4ffadcec798c9b\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/sync-metrics/collect.js\":\"0d1f8f794e07a4b1\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/sync-metrics/index.js\":\"9ccea53f61ed3a2d\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/sync-metrics/record.js\":\"c5575b1e08194e65\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/system-status/RejectionDialog.js\":\"8dae3a408a62a371\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/system-status/SystemStatusHeaderItem.js\":\"9b0813091e66da89\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/system-status/index.js\":\"ddda7be68babf102\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/system-status/model.js\":\"a0ddde1c7b7f7adb\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/system-status/queueCounts.js\":\"80c378f2a9ce67c5\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/system-status/rejectedHelpers.js\":\"fb6689c0235ef39e\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/system-status/rematerializeAction.js\":\"eeef2ffe5d3a2efa\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/system-status/useHysteresis.js\":\"00996af4c597f7b2\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/tables/ColumnHeaders.js\":\"8f18839c326735c9\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/tables/QueryUi.js\":\"2030120d7adc43e9\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/tables/TableLayout.js\":\"9043cde1062b5ca5\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/tables/actions.js\":\"925c8d0a05ce63ec\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/tables/cellEdits.js\":\"7518140a4dea9330\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/tables/childrenViews.js\":\"287eb4414894715b\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/tables/columns.js\":\"f297d2c16cc6468f\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/tables/controller.js\":\"0e75948b6aa94be3\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/tables/convert.js\":\"a550b45d25ef76bb\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/tables/dataExtension.js\":\"102b7972b1eef625\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/tables/index.js\":\"2f719b0897513b38\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/tables/keys.js\":\"610053b7d696d6c5\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/tables/model.js\":\"10e873aac140f126\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/tables/query/QueryText.js\":\"b5d43738d05e208d\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/tables/query/backfill.js\":\"608ba789e91c20cb\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/tables/query/completion.js\":\"dfac19489afb71ee\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/tables/query/format.js\":\"072dd310389beab6\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/tables/query/parse.js\":\"bc27ba916a8daa53\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/tables/query/queryValue.js\":\"e37a0c84ab8f068a\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/tables/query/registrations.js\":\"e4425d449cf19a02\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/tables/query/source.js\":\"ea63766d2fc9dc97\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/tables/registry.js\":\"01e6fa1742184d4c\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/tables/rowGutter.js\":\"74b92cb450d41a19\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/tables/rowVerbs.js\":\"6de0532ea720c321\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/tables/schema.js\":\"2fbf878bb52f88fc\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/tables/sort.js\":\"ac042ee7c193987b\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/theme-toggle/effect.js\":\"0749e63c41fcac5e\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/theme-toggle/index.js\":\"6ac77e3d9d80cf6c\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/theme-toggle/theme.js\":\"11ef7924f4604d67\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/todo/actions.js\":\"941315a2938c0625\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/todo/dataExtension.js\":\"05fe92f221d08e99\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/todo/index.js\":\"f6ae92491b58f361\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/todo/schema.js\":\"bc007e441db5ecfb\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/touch-selection/TouchSelectionLayer.js\":\"fadd0beffa9ce8ce\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/touch-selection/actions.js\":\"ae9787b18d312793\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/touch-selection/defaultItems.js\":\"160c184cc2b35850\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/touch-selection/facet.js\":\"5ca003e96e5b7090\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/touch-selection/holdRecognizer.js\":\"c1763d41e38f3b6a\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/touch-selection/index.js\":\"13584e932c247b38\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/update-indicator/UpdateIndicator.js\":\"198e7a885a14797e\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/update-indicator/index.js\":\"123e1f668d69bc05\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/update-indicator/loadTimes.js\":\"f265f9659f63e037\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/video-player/VideoNotesRenderer.js\":\"e9b02ad7e68e7091\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/video-player/VideoPlayerRenderer.js\":\"f844b1a79938aca9\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/video-player/VideoTimeStamp.js\":\"94b3dc82f89ac326\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/video-player/actions.js\":\"17fe3c315c1a946b\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/video-player/index.js\":\"3ab023401c860ac1\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/video-player/markdown.js\":\"dc4b49c48b3d6349\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/video-player/notes.js\":\"05f618d7c089e735\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/video-player/registry.js\":\"6d8fd95b457de1e3\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/video-player/remark-timestamps.js\":\"f1b7edfacd84969b\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/video-player/view.js\":\"17b5fc42140c1030\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/vim-link-hints/LinkHints.js\":\"8f4f63be4d864f35\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/vim-link-hints/index.js\":\"93a1551580c6a812\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/vim-link-hints/model.js\":\"7decaee4a7cad35e\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/vim-link-hints/settings.js\":\"3495e038d8cb3532\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/vim-normal-mode/actions.js\":\"0ea22e5199e1c38e\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/vim-normal-mode/index.js\":\"648869e42c36edd2\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/vim-normal-mode/interactions.js\":\"56e56e312cf99183\",\"/knowledge-medium/pr-preview/pr-1933/src/plugins/workspace-header/index.js\":\"a3479f9101a543e4\",\"/knowledge-medium/pr-preview/pr-1933/src/registerServiceWorker.js\":\"071593a8edf47588\",\"/knowledge-medium/pr-preview/pr-1933/src/requestPersistentStorage.js\":\"12327c6a6d65a4eb\",\"/knowledge-medium/pr-preview/pr-1933/src/services/authRequestDeadline.js\":\"8a72a6029069b215\",\"/knowledge-medium/pr-preview/pr-1933/src/services/authStorage.js\":\"19677c342c86d2ce\",\"/knowledge-medium/pr-preview/pr-1933/src/services/powersync.js\":\"f08deb778701917e\",\"/knowledge-medium/pr-preview/pr-1933/src/services/supabase.js\":\"04c039a380f92b7d\",\"/knowledge-medium/pr-preview/pr-1933/src/services/uploadErrorClassifier.js\":\"ed9153c788eb2540\",\"/knowledge-medium/pr-preview/pr-1933/src/shortcuts/ActiveContexts.js\":\"099bc74c948b76a3\",\"/knowledge-medium/pr-preview/pr-1933/src/shortcuts/HotkeyReconciler.js\":\"f315ddb237603f22\",\"/knowledge-medium/pr-preview/pr-1933/src/shortcuts/WipeLocalDataDialog.js\":\"5491a57898fafb15\",\"/knowledge-medium/pr-preview/pr-1933/src/shortcuts/actionDispatch.js\":\"9009caca340d3e03\",\"/knowledge-medium/pr-preview/pr-1933/src/shortcuts/actionKeyHints.js\":\"72146698db04576a\",\"/knowledge-medium/pr-preview/pr-1933/src/shortcuts/actionRefItems.js\":\"c697a6ad2698064c\",\"/knowledge-medium/pr-preview/pr-1933/src/shortcuts/applyKeybindingOverrides.js\":\"6b169a1a1ef8e75c\",\"/knowledge-medium/pr-preview/pr-1933/src/shortcuts/blockActions.js\":\"587dbc54df927b07\",\"/knowledge-medium/pr-preview/pr-1933/src/shortcuts/blockMergeGesture.js\":\"4f064aa1c30b79c0\",\"/knowledge-medium/pr-preview/pr-1933/src/shortcuts/canonicalizeChord.js\":\"ece08f7829b37ec0\",\"/knowledge-medium/pr-preview/pr-1933/src/shortcuts/defaultContexts.js\":\"063d9f4fa2f22987\",\"/knowledge-medium/pr-preview/pr-1933/src/shortcuts/defaultShortcuts.js\":\"3563f938ff9266a3\",\"/knowledge-medium/pr-preview/pr-1933/src/shortcuts/effectiveActions.js\":\"d3530b3f2d69c1ab\",\"/knowledge-medium/pr-preview/pr-1933/src/shortcuts/formatChord.js\":\"12ac0a6efdbd2f2b\",\"/knowledge-medium/pr-preview/pr-1933/src/shortcuts/gestureAction.js\":\"a294602da7d1cac7\",\"/knowledge-medium/pr-preview/pr-1933/src/shortcuts/gestureBinding.js\":\"8a9a15cb00ab44a2\",\"/knowledge-medium/pr-preview/pr-1933/src/shortcuts/holdRegistry.js\":\"551d25705082c6fd\",\"/knowledge-medium/pr-preview/pr-1933/src/shortcuts/keybindingConflicts.js\":\"2e2f579014b7612d\",\"/knowledge-medium/pr-preview/pr-1933/src/shortcuts/keybindingOverrides.js\":\"2b107bbccebf701a\",\"/knowledge-medium/pr-preview/pr-1933/src/shortcuts/pointerAction.js\":\"ae980f5a757f981f\",\"/knowledge-medium/pr-preview/pr-1933/src/shortcuts/resolve.js\":\"37cd63fc7f7715eb\",\"/knowledge-medium/pr-preview/pr-1933/src/shortcuts/runAction.js\":\"34eaef8e3c6df7c9\",\"/knowledge-medium/pr-preview/pr-1933/src/shortcuts/sequenceMatcher.js\":\"fd70815098b1e46b\",\"/knowledge-medium/pr-preview/pr-1933/src/shortcuts/types.js\":\"f93e54a52970d48a\",\"/knowledge-medium/pr-preview/pr-1933/src/shortcuts/useActionContext.js\":\"4e6c15373f6c5e85\",\"/knowledge-medium/pr-preview/pr-1933/src/shortcuts/useActionDiscovery.js\":\"98ee32b169d2f520\",\"/knowledge-medium/pr-preview/pr-1933/src/shortcuts/utils.js\":\"36f0a0e0356418cb\",\"/knowledge-medium/pr-preview/pr-1933/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1933/src/sw/bootStore.js\":\"a98147afaf6636db\",\"/knowledge-medium/pr-preview/pr-1933/src/sw/previewDatabases.js\":\"b3c9764b60b9117c\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/byteTransform.js\":\"c3c5dd9a350572d9\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/conversion/attachmentCleaner.js\":\"dd3638b480c5325e\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/conversion/bundle/attachmentParts.js\":\"8382484ff3088671\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/conversion/bundle/bundleParts.js\":\"7fe2088804c49334\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/conversion/bundle/bundleRecord.js\":\"69817e1427131b09\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/conversion/bundle/manifest.js\":\"3cce11aef2dd3c70\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/conversion/bundle/takeBundle.js\":\"0aa6698084324ca1\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/conversion/bundle/verifyBundle.js\":\"b267667d91069d3a\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/conversion/cleaningStage.js\":\"15394f43c6a41437\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/conversion/conversionKey.js\":\"8f2e760f95a8ae87\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/conversion/conversionServer.js\":\"f9ffbd4af093c48d\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/conversion/flip.js\":\"9a0be1bbbcfae3eb\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/conversion/flipAttempts.js\":\"381aecd1c8c1354f\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/conversion/pages.js\":\"0724461b29af6b09\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/conversion/preflight.js\":\"55b9fc4f425faea4\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/conversion/reseal.js\":\"0bf9421dfecd9a08\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/conversion/runConversion.js\":\"a10156160d18871c\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/conversion/runLock.js\":\"4ad949e528da7f16\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/conversion/sealing.js\":\"ca54193769a7c6fc\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/conversion/sealingStage.js\":\"a2bcd11b1a7fe042\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/conversion/stage.js\":\"965d153187b180c8\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/conversion/verifyReseal.js\":\"c7daf31f12d78280\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/crypto/aad.js\":\"44be015a619182cc\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/crypto/aead.js\":\"c0f035232df5d662\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/crypto/base32.js\":\"11fe404cf4c8e41d\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/crypto/base64url.js\":\"d60259bcbab648ca\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/crypto/binaryEnvelope.js\":\"01597b51b2b74a9d\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/crypto/byteAead.js\":\"f1f439bcf9f4c0e9\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/crypto/canary.js\":\"7e3699ea80c2f1dc\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/crypto/contentHash.js\":\"fbfeb5c3adc3dfdc\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/crypto/contentKey.js\":\"69aabc9bf6671c6e\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/crypto/derivedIdNamespace.js\":\"6584b2941a755742\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/crypto/envelope.js\":\"d7c93b49869bda08\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/crypto/hex.js\":\"82fab8cd845febaf\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/crypto/sha256Hex.js\":\"2b3bf19ddee292c5\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/crypto/workspaceKey.js\":\"279e75310592ff67\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/keys/conversionState.js\":\"d2d76e5c17e4ee47\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/keys/flows/createEncryptedWorkspace.js\":\"2b7f452d71d076d8\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/keys/flows/pastedKey.js\":\"b6d7d0a9103ac168\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"a20942aade4805cf\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/keys/flows/upgradeWorkspacePin.js\":\"7f9935b5a9bbec29\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/keys/keyStore.js\":\"4f38479ac2960b6b\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/keys/mintWorkspaceKey.js\":\"2bea3af92be79c8a\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/keys/modePin.js\":\"51aa194fc84d41cf\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/keys/openWorkspaceKeys.js\":\"68ed39bce641678a\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/keys/resolveWorkspaceEntry.js\":\"4d9c6d3b3fa1dfdf\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/keys/resolver.js\":\"80d8094c3544835f\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/keys/workspaceAccess.js\":\"8aca45770654c13d\",\"/knowledge-medium/pr-preview/pr-1933/src/sync/transform.js\":\"7047b647d8fa5228\",\"/knowledge-medium/pr-preview/pr-1933/src/themeBootDefaults.js\":\"7bd826f093b64db7\",\"/knowledge-medium/pr-preview/pr-1933/src/types.js\":\"e4114b724c47ee31\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/ClientLocalSettings.js\":\"e12e2381d03efa3a\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/abortableSleep.js\":\"404ee39eacc2aba5\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/array.js\":\"9c7a847b20bc112e\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/backlinkAutocomplete.js\":\"e2233307507ec0b4\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/blockCrumbs.js\":\"7cdeba58f0bc31af\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/blockrefAutocomplete.js\":\"dcc8b433e34c1bbd\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/cadencedIdleJob.js\":\"14c1c053118eee24\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/callbackSet.js\":\"eb10c08d6bce3a39\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/clientId.js\":\"95ffa40ef3ac01b1\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/codemirror.js\":\"f5be88ae4cbb1f87\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/codemirrorCompletion.js\":\"823994384bd9d279\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/copy.js\":\"92782c6594330095\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/dailyPage.js\":\"c86ddace0255b435\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/dbForensics.js\":\"49a1785f652f0851\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/dbForensicsHooks.js\":\"79ad30f19d99a380\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/deleteBlockThroughUi.js\":\"c48508c940263204\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/dialogs.js\":\"8163cd8974066609\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/dom.js\":\"77325df9161859f5\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/downloadBlob.js\":\"8c8a0064059020bd\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/drawnWalk.js\":\"b559266b93844aa4\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/exportSqliteDb.js\":\"991f49d48ee6e12f\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/fileSystemAccess.js\":\"e6f47bd4bed7043a\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/flipSlide.js\":\"28af057ce84c7add\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/fnv1a.js\":\"24bf998e3b673b1b\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/formatBytes.js\":\"ebbb7285ef4c2f2a\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/fuzzyRank.js\":\"3c1c454d548ec8aa\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/idbKeyedStore.js\":\"bd6dbbec6c02f109\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/idleCallbackPolyfill.js\":\"bb07211aff654308\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/keyboardAwareScroll.js\":\"468860ba006ca8be\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/keyboardViewport.js\":\"9705cae55e40ca40\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/lastWorkspace.js\":\"08869358815b7038\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/layoutColumns.js\":\"a8e630410779074c\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/layoutSessionDom.js\":\"9286e5848110e4d1\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/layoutSessionId.js\":\"02112b44d2bad720\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/linkClickGestures.js\":\"08eaca0856009c0e\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/linkTargetAutocomplete.js\":\"2eb88012749bfef7\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/localDbCorruption.js\":\"ff061c592773d675\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/localDbRecovery.js\":\"e697318bbd322fda\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/markdownParser.js\":\"f48132bc85532c4a\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/memoize.js\":\"6a53470a73a4725d\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/nameFieldCommit.js\":\"63f5ea953785656d\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/nameList.js\":\"15904a4f4154a315\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/navigation.js\":\"2c6811742c80559b\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/omnilinerNamespace.js\":\"a2cce7ab243997ce\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/opfsPageScan.js\":\"a39e000d5f823ccb\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/panelClearance.js\":\"85e315706e20d4b5\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/panelHistory.js\":\"aef3dfa8c2d8ad9b\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/panelLanes.js\":\"3e9655100cb04058\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/panelLayoutProjection.js\":\"5109aa7302faea3e\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/panelScrollAnchor.js\":\"91d6e7e9483173e1\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/panelUrlFlags.js\":\"e3dce79dbe256e90\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/platform.js\":\"4e888d56ceb63fd4\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/pluralize.js\":\"ed93000b291973f1\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/propertyCreation.js\":\"70fac6380879281c\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/propertyNavigation.js\":\"90045a93600c4fe2\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/propertyValueContext.js\":\"872b622088111989\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/react.js\":\"49b126ca5648cb68\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/relativeDate.js\":\"4929b0d4b888077d\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/relativeTime.js\":\"547419af867e2959\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/renderScope.js\":\"87eb1f54c4077f13\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/resolvedThenable.js\":\"b727ab6631b5fb5b\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/routing.js\":\"bb5f7117aa4a05d5\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/safeMode.js\":\"7fe7a0fc26209bc2\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/scheduleIdle.js\":\"00385258c31b6b94\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/screenWakeLock.js\":\"7848800ec013b106\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/selection.js\":\"80470481ba5ab426\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/softKeyboardGrab.js\":\"f74eab9870f02797\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/startupTimeline.js\":\"f50ee5826ef993f2\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/state.js\":\"7f5b5ef98f5ce4ad\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/string.js\":\"85e1fe55479a6bf6\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/surfaceZoom.js\":\"1cee9a842a935c42\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/time.js\":\"a3dde701f100eaef\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/toast.js\":\"ada99a45652bf744\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/toggleStore.js\":\"89641b1a093c7959\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/untilStopped.js\":\"aa8899a02d2da58e\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/userActivity.js\":\"ba49435a42ad9948\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/viewTransition.js\":\"95d096401d1e144d\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/viewport.js\":\"8152ffcee53bacfc\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/webLock.js\":\"75f5ab1a6e4cc5e0\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/workspaceRecovery.js\":\"c4267bb87c0c5642\",\"/knowledge-medium/pr-preview/pr-1933/src/utils/workspaceSnapshotStore.js\":\"9577f96e57430808\",\"/knowledge-medium/pr-preview/pr-1933/src/vendor/react-compiler-runtime.js\":\"05eb11882cae9e03\",\"/knowledge-medium/pr-preview/pr-1933/src/vendor/react-dom-client.js\":\"477753da2e1c5495\",\"/knowledge-medium/pr-preview/pr-1933/src/vendor/react-dom-server-edge.js\":\"04e5a232405a2b2e\",\"/knowledge-medium/pr-preview/pr-1933/src/vendor/react-dom-server.js\":\"ed631a188ab768a5\",\"/knowledge-medium/pr-preview/pr-1933/src/vendor/react-dom-static-edge.js\":\"d17f5d1fb206e0b1\",\"/knowledge-medium/pr-preview/pr-1933/src/vendor/react-dom-static.js\":\"1008191d502525cf\",\"/knowledge-medium/pr-preview/pr-1933/src/vendor/react-dom-test-utils.js\":\"1625ec79116fdc15\",\"/knowledge-medium/pr-preview/pr-1933/src/vendor/react-dom.js\":\"66eeb10d1bb70a09\",\"/knowledge-medium/pr-preview/pr-1933/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1933/src/vendor/react-jsx-runtime.js\":\"ff21e7a8e5d869ed\",\"/knowledge-medium/pr-preview/pr-1933/src/vendor/react.js\":\"6022b695543476bf\",\"/knowledge-medium/pr-preview/pr-1933/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1933/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1933/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

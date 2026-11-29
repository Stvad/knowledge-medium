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
		buildId: "0106f60bec31-f96589f5",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1934/\":\"b738036f741c48d4\",\"/knowledge-medium/pr-preview/pr-1934/index.html\":\"b738036f741c48d4\",\"/knowledge-medium/pr-preview/pr-1934/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1934/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1934/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1934/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1934/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1934/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1934/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1934/assets/FacadeVFS-C3cTIhFN.js\":\"d4b68b9c7f137848\",\"/knowledge-medium/pr-preview/pr-1934/assets/OPFSCoopSyncVFS-CYVYWx77.js\":\"59e62b51158b9861\",\"/knowledge-medium/pr-preview/pr-1934/assets/OPFSWriteAheadVFS-DceVubME.js\":\"47a665ee57356978\",\"/knowledge-medium/pr-preview/pr-1934/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1934/assets/wa-sqlite-Dz2br0iQ.js\":\"16a5204a2b442e9b\",\"/knowledge-medium/pr-preview/pr-1934/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1934/assets/wa-sqlite-async-D1YCcDnx.js\":\"37c9a0bd978e5835\",\"/knowledge-medium/pr-preview/pr-1934/assets/worker-BcHX1FEA.js\":\"d71b588cd29a62c2\",\"/knowledge-medium/pr-preview/pr-1934/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1934/chunks/app-DOPVze0Y.js\":\"2a66ff37b05a16a2\",\"/knowledge-medium/pr-preview/pr-1934/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1934/index.js\":\"3609e9e32bc6b804\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1934/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1934/assets/AccessHandlePoolVFS-BhOZiJYx.js\":\"29429ae5fccd554b\",\"/knowledge-medium/pr-preview/pr-1934/assets/IDBBatchAtomicVFS-Cftt2TbG.js\":\"d31950817d27fc2c\",\"/knowledge-medium/pr-preview/pr-1934/assets/MemoryVFS-BNDCey0K.js\":\"562cc10b8f8e92b6\",\"/knowledge-medium/pr-preview/pr-1934/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1934/assets/mc-wa-sqlite-async-CcECh6jo.js\":\"9bbb877a08a872db\",\"/knowledge-medium/pr-preview/pr-1934/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1934/assets/mc-wa-sqlite-j9NhroeY.js\":\"127bc18ce39e9648\",\"/knowledge-medium/pr-preview/pr-1934/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1934/chunks/AccessHandlePoolVFS-DuR1uQSu.js\":\"cd65788962e098ac\",\"/knowledge-medium/pr-preview/pr-1934/chunks/FacadeVFS-ClpU9SPq.js\":\"3e66ad0da1d3ed77\",\"/knowledge-medium/pr-preview/pr-1934/chunks/IDBBatchAtomicVFS-CxhzO2JA.js\":\"9b0664e7e20cb12c\",\"/knowledge-medium/pr-preview/pr-1934/chunks/MemoryVFS-DdwtRumX.js\":\"486fa1c2a11bfa58\",\"/knowledge-medium/pr-preview/pr-1934/chunks/OPFSCoopSyncVFS-Be8UQe28.js\":\"abb2d43d109913f1\",\"/knowledge-medium/pr-preview/pr-1934/chunks/OPFSWriteAheadVFS-HplQJ6e_.js\":\"188fa09f03b4037f\",\"/knowledge-medium/pr-preview/pr-1934/chunks/Preview-CTuThMaL.js\":\"e8905b78b2410632\",\"/knowledge-medium/pr-preview/pr-1934/chunks/babel-BHJmTJNa.js\":\"e63d95d8ac2f299c\",\"/knowledge-medium/pr-preview/pr-1934/chunks/card-BLxusrjD.js\":\"83dafe053d36706f\",\"/knowledge-medium/pr-preview/pr-1934/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1934/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1934/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1934/chunks/dist-Diw5Fa-0.js\":\"b07e61d2fc8037fa\",\"/knowledge-medium/pr-preview/pr-1934/chunks/freezeExtensionImports-B15mnEo7.js\":\"f417b43d200c931f\",\"/knowledge-medium/pr-preview/pr-1934/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1934/chunks/lib-sLsWaEIT.js\":\"54ea87940a765649\",\"/knowledge-medium/pr-preview/pr-1934/chunks/mc-wa-sqlite-DV9Hp-kC.js\":\"73d6e4fe09c27c31\",\"/knowledge-medium/pr-preview/pr-1934/chunks/mc-wa-sqlite-async-Dk0C6EHl.js\":\"70a6cf5b05eb94ab\",\"/knowledge-medium/pr-preview/pr-1934/chunks/react-Bm9IW9bM.js\":\"f3459d95ae7230fe\",\"/knowledge-medium/pr-preview/pr-1934/chunks/react-CD-c69hR.js\":\"47ca02de35ff5656\",\"/knowledge-medium/pr-preview/pr-1934/chunks/react-CYmnUQuD.js\":\"e947db3c88ef3e66\",\"/knowledge-medium/pr-preview/pr-1934/chunks/react-DhX95Q9f.js\":\"7825a3f7140208b0\",\"/knowledge-medium/pr-preview/pr-1934/chunks/react-DiviF_9_.js\":\"66d658ff907b5794\",\"/knowledge-medium/pr-preview/pr-1934/chunks/react-DyeuurYr.js\":\"4990b2659af822da\",\"/knowledge-medium/pr-preview/pr-1934/chunks/react-dom-server-legacy.browser.production-t9JCLdhc.js\":\"ccc947cef25fea11\",\"/knowledge-medium/pr-preview/pr-1934/chunks/react-dom-server.browser.production-DCh9nQOb.js\":\"52d072aef4a646ed\",\"/knowledge-medium/pr-preview/pr-1934/chunks/react-dom-server.edge.production-YKQjSeOo.js\":\"8701d0c2e7cb95b2\",\"/knowledge-medium/pr-preview/pr-1934/chunks/react-qKSwIGhE.js\":\"23989f925b9b78ad\",\"/knowledge-medium/pr-preview/pr-1934/chunks/react-uVfmC4F3.js\":\"f05b05aec42c57a5\",\"/knowledge-medium/pr-preview/pr-1934/chunks/server.browser-BrtVfaCd.js\":\"8f56869d85002e8e\",\"/knowledge-medium/pr-preview/pr-1934/chunks/textarea-9WQeVjrO.js\":\"0dd838dc11289be5\",\"/knowledge-medium/pr-preview/pr-1934/chunks/ui-5_bcfQKG.js\":\"3c3b835c90b4dda5\",\"/knowledge-medium/pr-preview/pr-1934/chunks/wa-sqlite-Dt2kkhNL.js\":\"593ba44b4f94793e\",\"/knowledge-medium/pr-preview/pr-1934/chunks/wa-sqlite-async-C_BHaQ1b.js\":\"31ddf6b2c7987285\",\"/knowledge-medium/pr-preview/pr-1934/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1934/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1934/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1934/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1934/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1934/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1934/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1934/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1934/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1934/src/App.js\":\"bbb2058fae50c989\",\"/knowledge-medium/pr-preview/pr-1934/src/appUpdate.js\":\"72dc194efc7e9ac3\",\"/knowledge-medium/pr-preview/pr-1934/src/appVersion.js\":\"a4942ee7c5597430\",\"/knowledge-medium/pr-preview/pr-1934/src/bootstrap/initialLayout.js\":\"9c9cde7a0cea4c01\",\"/knowledge-medium/pr-preview/pr-1934/src/bootstrap/openWorkspaceData.js\":\"1c11d5951bd2d114\",\"/knowledge-medium/pr-preview/pr-1934/src/bootstrap/resolveWorkspace.js\":\"7416cb5ed32ed4bf\",\"/knowledge-medium/pr-preview/pr-1934/src/bootstrap/workspaceBootstrap.js\":\"b181adcbe71182a4\",\"/knowledge-medium/pr-preview/pr-1934/src/components/BlockComponent.js\":\"a85477e9db14bb50\",\"/knowledge-medium/pr-preview/pr-1934/src/components/BlockCrumbs.js\":\"770cee1adfb8cb99\",\"/knowledge-medium/pr-preview/pr-1934/src/components/BlockEditor.js\":\"9c6f453c289b153d\",\"/knowledge-medium/pr-preview/pr-1934/src/components/BlockLoadingPlaceholder.js\":\"a93d20e6cb816b6f\",\"/knowledge-medium/pr-preview/pr-1934/src/components/BlockProperties.js\":\"2ecc3c3ef9db692c\",\"/knowledge-medium/pr-preview/pr-1934/src/components/BlockSearchPicker.js\":\"065d5aba2094da4f\",\"/knowledge-medium/pr-preview/pr-1934/src/components/ConfirmBulkDeleteDialog.js\":\"7fbb08a6461ea7ff\",\"/knowledge-medium/pr-preview/pr-1934/src/components/DividerHandle.js\":\"59b53a606960870b\",\"/knowledge-medium/pr-preview/pr-1934/src/components/DraftEditor.js\":\"7bfba218f7977837\",\"/knowledge-medium/pr-preview/pr-1934/src/components/GutterPill.js\":\"2ab4815250a81560\",\"/knowledge-medium/pr-preview/pr-1934/src/components/Header.js\":\"1fe674617df22f1c\",\"/knowledge-medium/pr-preview/pr-1934/src/components/LazyBlockComponent.js\":\"b1a2f0cd057549e2\",\"/knowledge-medium/pr-preview/pr-1934/src/components/Login.js\":\"be2dddcd8cf786d5\",\"/knowledge-medium/pr-preview/pr-1934/src/components/ZoomableSurface.js\":\"7e87e712b645c6ea\",\"/knowledge-medium/pr-preview/pr-1934/src/components/editModeKeepalive.js\":\"6689c39965e89a99\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyDisplay/PropertyDisplayScope.js\":\"d5bb6f819c3f2af2\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"c72167696239536c\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyEditors/RefPropertyEditor.js\":\"c732f0896f4d3629\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyEditors/RefTargetTypePicker.js\":\"7a879b0808c1f0fd\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyEditors/SelectPropertyEditor.js\":\"8961f07540f0ba65\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyEditors/TypesPropertyEditor.js\":\"7f3d4a7659c1fe9b\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyEditors/defaults.js\":\"e068f4c8dfca6605\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyEditors/kernelValuePresets.js\":\"f43e3d2500f16d8b\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyEditors/selectablePresets.js\":\"c58fa78e1088c500\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyEditors/typesPropertyUi.js\":\"f228ec53080f8274\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyPanel/AddPropertyForm.js\":\"896ff1ca05e4457a\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyPanel/PropertyPicker.js\":\"4e038cf1117b7e1b\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyPanel/PropertyRow.js\":\"349a9c4f7b9a738a\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyPanel/Rows.js\":\"3cc3663046e0d2a8\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyPanel/actions.js\":\"9dda45909c35cb48\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyPanel/declarationOnly.js\":\"26fd32c267fd5ba4\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyPanel/layout.js\":\"ecfa64ef6a149e79\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyPanel/model.js\":\"11a6bab5efba441d\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyPanel/shapeUi.js\":\"10cfa167d78a53b4\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyPanel/shapes.js\":\"7130d713c88c9553\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyPanel/usePropertyEditingActivation.js\":\"cda20520e0742c4c\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyPanel/visibility.js\":\"e449c2cd455b9527\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyPanelSections.js\":\"7098074eefb815ac\",\"/knowledge-medium/pr-preview/pr-1934/src/components/references/BlockEmbed.js\":\"5c9415e5ff30c7c2\",\"/knowledge-medium/pr-preview/pr-1934/src/components/references/BlockLink.js\":\"b7aad3af9d869324\",\"/knowledge-medium/pr-preview/pr-1934/src/components/references/BlockRef.js\":\"b075462320b9d69b\",\"/knowledge-medium/pr-preview/pr-1934/src/components/references/CompactReferenceLink.js\":\"6139280a9b709396\",\"/knowledge-medium/pr-preview/pr-1934/src/components/references/ReferenceLink.js\":\"bc19c908574ad417\",\"/knowledge-medium/pr-preview/pr-1934/src/components/references/cycleGuard.js\":\"9d763acdbced20ad\",\"/knowledge-medium/pr-preview/pr-1934/src/components/references/cycleGuardContext.js\":\"c46e4ac1e693a892\",\"/knowledge-medium/pr-preview/pr-1934/src/components/references/linkInteraction.js\":\"537bf25f20523b9d\",\"/knowledge-medium/pr-preview/pr-1934/src/components/references/referenceLayout.js\":\"b0e0aefd9bf595ae\",\"/knowledge-medium/pr-preview/pr-1934/src/components/references/useBlockRefAncestors.js\":\"f764a8a5a4e0802a\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/BlockGutter.js\":\"2da1fa5d96161769\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/BlockInfoDialog.js\":\"95f72b391e586b03\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/BlockReadText.js\":\"bb9fac5de4a89bd4\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/BlockTypeBlockRenderer.js\":\"d8a380fc91e2938f\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/BulletHoverCard.js\":\"f5039d07b3f402eb\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/CodeMirrorContentRenderer.js\":\"b78444fc37866f5a\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"557c18e5e0ec7ccc\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/ColumnResizeHandles.js\":\"045095e2fe46b9ed\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"813259009bcfede0\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/DefaultBlockRenderer.js\":\"76768356b0166063\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/LayoutRenderer.js\":\"7e4ddc1f406ce446\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/MarkdownContentRenderer.js\":\"fb9dccbd611f695a\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/MissingDataRenderer.js\":\"fcada732fa45032e\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/PanelRenderer.js\":\"d9122d57289eb8f1\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/PropertySchemaBlockRenderer.js\":\"1cca6a2fe87f0e38\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/TopLevelRenderer.js\":\"568750100d715af3\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/blockGutterMode.js\":\"bbbbea51c7c60187\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/blockTitleText.js\":\"e1c3c0b15de010f4\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/fieldCreationKeydown.js\":\"117f8a026f4d05e9\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/layoutRootContext.js\":\"b9e8f05cda6790b2\",\"/knowledge-medium/pr-preview/pr-1934/src/components/typeChip/TypeChip.js\":\"8ac13896e8c835aa\",\"/knowledge-medium/pr-preview/pr-1934/src/components/typeChip/chipStyle.js\":\"686622e420fbe6d2\",\"/knowledge-medium/pr-preview/pr-1934/src/components/ui/anchored-floating.js\":\"a6ad66e83bd40dec\",\"/knowledge-medium/pr-preview/pr-1934/src/components/ui/button.js\":\"4be225b43b37f28e\",\"/knowledge-medium/pr-preview/pr-1934/src/components/ui/card.js\":\"499b6c3a797e349c\",\"/knowledge-medium/pr-preview/pr-1934/src/components/ui/checkbox.js\":\"9f9a0b8532a4bdc9\",\"/knowledge-medium/pr-preview/pr-1934/src/components/ui/collapsible.js\":\"3162e2561e9ade60\",\"/knowledge-medium/pr-preview/pr-1934/src/components/ui/command.js\":\"458eb6dbd7029713\",\"/knowledge-medium/pr-preview/pr-1934/src/components/ui/context-menu.js\":\"31f9683cb4e44bec\",\"/knowledge-medium/pr-preview/pr-1934/src/components/ui/dialog.js\":\"8964582389d196b4\",\"/knowledge-medium/pr-preview/pr-1934/src/components/ui/dropdown-menu.js\":\"3832524b47297835\",\"/knowledge-medium/pr-preview/pr-1934/src/components/ui/floating-listbox.js\":\"3703f0c7a781c2b6\",\"/knowledge-medium/pr-preview/pr-1934/src/components/ui/index.js\":\"aa626d456fe3658c\",\"/knowledge-medium/pr-preview/pr-1934/src/components/ui/input.js\":\"b8998ee0e24430ba\",\"/knowledge-medium/pr-preview/pr-1934/src/components/ui/kbd.js\":\"8328b37b9473fccf\",\"/knowledge-medium/pr-preview/pr-1934/src/components/ui/label.js\":\"2fe7324c32c02531\",\"/knowledge-medium/pr-preview/pr-1934/src/components/ui/textarea.js\":\"09efa79661fde240\",\"/knowledge-medium/pr-preview/pr-1934/src/components/useEditModeYieldKeepalive.js\":\"81a8b300d407e5bb\",\"/knowledge-medium/pr-preview/pr-1934/src/components/util/BootFallback.js\":\"fa3e8b89acb662d6\",\"/knowledge-medium/pr-preview/pr-1934/src/components/util/FocusedRowLazyMount.js\":\"eb2e2dbb055d7dc4\",\"/knowledge-medium/pr-preview/pr-1934/src/components/util/LazyViewportMount.js\":\"d12a53b71bb01d5f\",\"/knowledge-medium/pr-preview/pr-1934/src/components/util/LocalDbCorruptionFallback.js\":\"217e8066462b5d3b\",\"/knowledge-medium/pr-preview/pr-1934/src/components/util/error.js\":\"9406ef5b4e00c66b\",\"/knowledge-medium/pr-preview/pr-1934/src/components/util/lazyMountRegistry.js\":\"748551e3f5696f9d\",\"/knowledge-medium/pr-preview/pr-1934/src/components/util/suspense.js\":\"00bcd6c46ad51395\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/CreateWorkspaceDialog.js\":\"74f9687837dee67e\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/PendingInvitations.js\":\"228e5a09408ad8c0\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/SyncProgress.js\":\"967033626146eef3\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/UnlockProgress.js\":\"0c43601e6c7f1558\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/WorkspaceKeyGate.js\":\"d7a7203dd314efc5\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/WorkspaceSettingsDialog.js\":\"11deef8aa789181a\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/WorkspaceSwitcher.js\":\"e68b745e23e2d7dc\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/WorkspaceSyncGate.js\":\"e07dd9041bac6722\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/conversion/ConversionFlow.js\":\"59c3ad3753e3b995\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/conversion/ConversionFlowHost.js\":\"43ac48f3c7549703\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/conversion/EncryptionSection.js\":\"d7364f670fdfcc10\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/conversion/attachmentPrompts.js\":\"60390ecd63ab0719\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/conversion/bundleFolderPrompts.js\":\"12a20ccc17758a51\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/conversion/conversionFlowDeps.js\":\"f57d6945a97256bb\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/conversion/conversionFlowStore.js\":\"c14b8be8d1a90996\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/conversion/flowUi.js\":\"4c696a758facfa72\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/conversion/useConversionRun.js\":\"bcadcb0e7b0720db\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/keyUi.js\":\"be1b5629b946d462\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/useCloseOnKeyLoss.js\":\"69af6315ee5c30b2\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/useCloseOnServerE2ee.js\":\"4d658cee8d528aba\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/workspaceUnlocked.js\":\"677c9dbf79a52bd9\",\"/knowledge-medium/pr-preview/pr-1934/src/context/backgroundSubtree.js\":\"201dde2671c34e99\",\"/knowledge-medium/pr-preview/pr-1934/src/context/block.js\":\"a90a098ddcaec02b\",\"/knowledge-medium/pr-preview/pr-1934/src/context/layoutWsContext.js\":\"d56cfaa200bd16da\",\"/knowledge-medium/pr-preview/pr-1934/src/context/propertyDisplay.js\":\"e8b92948d26de7ac\",\"/knowledge-medium/pr-preview/pr-1934/src/context/repo.js\":\"d71d1d7b2ae19485\",\"/knowledge-medium/pr-preview/pr-1934/src/data/aliasClaim.js\":\"9cec02f69ff3d5f2\",\"/knowledge-medium/pr-preview/pr-1934/src/data/aliasSeatNamespace.js\":\"6ca6cd1ec8474f54\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/blockData.js\":\"22433b0b0c628006\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/blockType.js\":\"ba5245ce147ffbf9\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/changeScope.js\":\"36f2fc8ac0951664\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/codecs.js\":\"07a6fb00bf000549\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/derivedData.js\":\"048c9e3b84df46a5\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/errors.js\":\"7e5b3d71cde3e99a\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/events.js\":\"1d259046d44f86e6\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/handle.js\":\"8483e4163fd6ea6b\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/index.js\":\"db0f631db9c92d19\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/mutator.js\":\"f32fc80efbf5d332\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/processor.js\":\"4731cafb3c06fc7d\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/propertySchema.js\":\"ebb98a292db36dce\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/query.js\":\"799ca2d2ad08f1f7\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/sameTxProcessor.js\":\"d1582f02479f6370\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/schema.js\":\"8483e4163fd6ea6b\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/tx.js\":\"8483e4163fd6ea6b\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/typedBlockQuery.js\":\"0b956103c050450c\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/user.js\":\"d9fe73380637778d\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/valuePresetCore.js\":\"71ace8a2938fc0a5\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/valuePresets.js\":\"51821b3b0a72419a\",\"/knowledge-medium/pr-preview/pr-1934/src/data/attachmentCleanerIOVerb.js\":\"a009bc4ee5f5d33b\",\"/knowledge-medium/pr-preview/pr-1934/src/data/block.js\":\"ba100e2d4f9f9008\",\"/knowledge-medium/pr-preview/pr-1934/src/data/blockCache.js\":\"003e936658a9b4cf\",\"/knowledge-medium/pr-preview/pr-1934/src/data/blockId.js\":\"29cd6cdb75934e4c\",\"/knowledge-medium/pr-preview/pr-1934/src/data/blockLiveness.js\":\"3bdc1cbc7191d21d\",\"/knowledge-medium/pr-preview/pr-1934/src/data/blockMerge.js\":\"8097e4266a25bc58\",\"/knowledge-medium/pr-preview/pr-1934/src/data/blockSchema.js\":\"6c6546f89f8fd0a1\",\"/knowledge-medium/pr-preview/pr-1934/src/data/blockTypeLookup.js\":\"e0b42ff097f025b0\",\"/knowledge-medium/pr-preview/pr-1934/src/data/blockTypes.js\":\"0badc3468eaca2f4\",\"/knowledge-medium/pr-preview/pr-1934/src/data/childrenView.js\":\"87195c5fcca873e3\",\"/knowledge-medium/pr-preview/pr-1934/src/data/clientContext.js\":\"91188a05e5898733\",\"/knowledge-medium/pr-preview/pr-1934/src/data/dbFileSiblings.js\":\"0b4c73bf3f493cf3\",\"/knowledge-medium/pr-preview/pr-1934/src/data/definitionSeeds.js\":\"7432bc79e59fa161\",\"/knowledge-medium/pr-preview/pr-1934/src/data/derivedIds.js\":\"cb788ec5ab6ef7ac\",\"/knowledge-medium/pr-preview/pr-1934/src/data/drawnSubtree.js\":\"a41d86d44a605fc0\",\"/knowledge-medium/pr-preview/pr-1934/src/data/facetBridge.js\":\"cb3c9c69a2b26d25\",\"/knowledge-medium/pr-preview/pr-1934/src/data/facets.js\":\"7fc405ff2d8c42bf\",\"/knowledge-medium/pr-preview/pr-1934/src/data/globalState.js\":\"63584593c86de278\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/aliasClaimRederiveProcessor.js\":\"2501853fc0479c8b\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/ancestorBatch.js\":\"ba79b86e9922e4d0\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/blockTypeTypeifyProcessor.js\":\"97d998b47508adf6\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/clientSchema.js\":\"e44076827cfa6de0\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/commitPipeline.js\":\"77a8bcb92dc6d376\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/devAssertions.js\":\"61ec216e53cc4c90\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/firstSync.js\":\"d42b47fd2e0d19e6\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/freshInitialLoad.js\":\"68351f1e78afbc42\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/graphBackfillClaim.js\":\"54c24274171af668\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/handleStore.js\":\"e5e15bbc703f8424\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/idleMarkerJobs.js\":\"17c873f54d3e4716\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/initialDownload.js\":\"469c401aea6d273e\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/initializeClientDatabase.js\":\"e45d936bed61c277\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/jsonCanonical.js\":\"8d7dd553f145feb0\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/kernelInvalidation.js\":\"1002c3e45f670376\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/kernelProcessors.js\":\"f82f74e511a4f2a6\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/kernelQueries.js\":\"66307406e7019d8a\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/mergeTypeMembershipProcessor.js\":\"9cc7e48d7060e306\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/normalizeReferencesProcessor.js\":\"b8028a291023e9ff\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/poolInstrumentation.js\":\"8721faef34703223\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/processorRunner.js\":\"2dd9a28692c1a0c5\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/propertyCellBackfill.js\":\"a1cc6ba948080eda\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/propertyChildMint.js\":\"5d6694438463a58a\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/propertyChildrenProcessor.js\":\"f8230d080aa8f157\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/propertyDefinitionChangeProcessor.js\":\"92df3ec160d5e276\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/propertyDefinitionSynthesis.js\":\"a2e4dadf9ba8c91a\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/propertyKeyScan.js\":\"afce32ab48415d0f\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/propertySchemaResolution.js\":\"bf20e2d11491152c\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/propertyValueEdits.js\":\"5c956387ec461560\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/raiseProtocol.js\":\"97186b3211995c2c\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/readBatch.js\":\"81286bc5dbe8bf3c\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/refProjection.js\":\"590424786ac5a3a6\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/referenceTargetLookups.js\":\"156b8dc501aeadbe\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/referenceTargetProcessor.js\":\"ba942afe09384324\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/replayMerge.js\":\"c9ff5d7479728a2c\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/sqlBinds.js\":\"2994a5dd07b3b322\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"546440ebe9eacea3\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/syncObserver/arrivalProcessors.js\":\"6cd01e24325b3ad0\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/syncObserver/invalidate.js\":\"4dabf41f591eccce\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/syncObserver/materialize.js\":\"9aa9bd7b6c9d666f\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/syncObserver/observer.js\":\"9ad93a247b279e5b\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/syncObserver/reconcile.js\":\"c4c4986cdb579236\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/timingMetrics.js\":\"197f725cd6cccb72\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/treeQueries.js\":\"6554043421e57388\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/txEngine.js\":\"c333aa4412fb25b2\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/txSnapshots.js\":\"a901ec1a90c43bc3\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/typedBlockQuery.js\":\"e7d8d2fea229ee21\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/undoManager.js\":\"a982fde1286e76e5\",\"/knowledge-medium/pr-preview/pr-1934/src/data/invalidation.js\":\"a60fd14ad054bd4f\",\"/knowledge-medium/pr-preview/pr-1934/src/data/kernelDataExtension.js\":\"0f81fb4b05631a16\",\"/knowledge-medium/pr-preview/pr-1934/src/data/kernelPage.js\":\"c153163eebc3a29f\",\"/knowledge-medium/pr-preview/pr-1934/src/data/kernelValuePresetCores.js\":\"405fe69ec8d1c92c\",\"/knowledge-medium/pr-preview/pr-1934/src/data/localDbCorruptionSignal.js\":\"f22f9df3a7657cee\",\"/knowledge-medium/pr-preview/pr-1934/src/data/localDbStorage.js\":\"db8c0fc20519a3d3\",\"/knowledge-medium/pr-preview/pr-1934/src/data/localDbVfs.js\":\"61bd37d172f642b0\",\"/knowledge-medium/pr-preview/pr-1934/src/data/localSchema.js\":\"6750473784b38ae2\",\"/knowledge-medium/pr-preview/pr-1934/src/data/maintenance.js\":\"319e5784795ecee0\",\"/knowledge-medium/pr-preview/pr-1934/src/data/mergeProperties.js\":\"c4c4b38113b977b5\",\"/knowledge-medium/pr-preview/pr-1934/src/data/metricsConsoleHook.js\":\"43458d3476f321c4\",\"/knowledge-medium/pr-preview/pr-1934/src/data/migrationsPage.js\":\"55638fee695fbdae\",\"/knowledge-medium/pr-preview/pr-1934/src/data/mutators.js\":\"1d059a03e8ef8663\",\"/knowledge-medium/pr-preview/pr-1934/src/data/orderKey.js\":\"e529c67ef7f969b7\",\"/knowledge-medium/pr-preview/pr-1934/src/data/orderKeyPlacement.js\":\"528e3edfa56fe3d1\",\"/knowledge-medium/pr-preview/pr-1934/src/data/outlineSurface.js\":\"05adc3896bf57027\",\"/knowledge-medium/pr-preview/pr-1934/src/data/pendingEditorContent.js\":\"b155be050a18cc7e\",\"/knowledge-medium/pr-preview/pr-1934/src/data/pendingUploadsSql.js\":\"32b5a94b3221f92c\",\"/knowledge-medium/pr-preview/pr-1934/src/data/pluginStateExtensions.js\":\"aea8002a75e77ebc\",\"/knowledge-medium/pr-preview/pr-1934/src/data/powerSyncLogger.js\":\"ca1d3dbedb9a7d34\",\"/knowledge-medium/pr-preview/pr-1934/src/data/projectorRuntime.js\":\"41319007be936ef7\",\"/knowledge-medium/pr-preview/pr-1934/src/data/properties.js\":\"149c6deb3154d533\",\"/knowledge-medium/pr-preview/pr-1934/src/data/propertiesPage.js\":\"c914b901d9a7a0f4\",\"/knowledge-medium/pr-preview/pr-1934/src/data/propertyChildren.js\":\"e36a9ea40ad69227\",\"/knowledge-medium/pr-preview/pr-1934/src/data/propertyDefinitionFanout.js\":\"bced7967740857ba\",\"/knowledge-medium/pr-preview/pr-1934/src/data/propertyDefinitionMetadata.js\":\"78bf8a158f2f8ccf\",\"/knowledge-medium/pr-preview/pr-1934/src/data/propertyDefinitionRegistry.js\":\"f92e42598ec76ec7\",\"/knowledge-medium/pr-preview/pr-1934/src/data/propertyDisplayMode.js\":\"8080b669c9c22aed\",\"/knowledge-medium/pr-preview/pr-1934/src/data/propertyRowCreation.js\":\"b6abea326e1a079f\",\"/knowledge-medium/pr-preview/pr-1934/src/data/propertySchemaCreation.js\":\"82fce8c3385d3ce0\",\"/knowledge-medium/pr-preview/pr-1934/src/data/propertySeeds.js\":\"e16b55f6540b7dc7\",\"/knowledge-medium/pr-preview/pr-1934/src/data/recentsPage.js\":\"636b921fec109fbc\",\"/knowledge-medium/pr-preview/pr-1934/src/data/refTargetComparableProperty.js\":\"b4bb4acb57e8aaff\",\"/knowledge-medium/pr-preview/pr-1934/src/data/referenceBlock.js\":\"d2977dfe3b6cb92b\",\"/knowledge-medium/pr-preview/pr-1934/src/data/rejectedUploads.js\":\"b95b08bfb73c9b76\",\"/knowledge-medium/pr-preview/pr-1934/src/data/releasePowerSyncConnection.js\":\"ab470177dcadac35\",\"/knowledge-medium/pr-preview/pr-1934/src/data/repo.js\":\"7810ae4291150e2c\",\"/knowledge-medium/pr-preview/pr-1934/src/data/repoProvider.js\":\"ca5bb247ecfc5372\",\"/knowledge-medium/pr-preview/pr-1934/src/data/rowProperty.js\":\"05542cbf942e3e16\",\"/knowledge-medium/pr-preview/pr-1934/src/data/searchFilter.js\":\"7a8c2976958e43e2\",\"/knowledge-medium/pr-preview/pr-1934/src/data/seedIdentityLedger.js\":\"5c85836473081204\",\"/knowledge-medium/pr-preview/pr-1934/src/data/stateBlocks.js\":\"d19680881cded9ad\",\"/knowledge-medium/pr-preview/pr-1934/src/data/structuralEditPolicy.js\":\"435402f1ebab6969\",\"/knowledge-medium/pr-preview/pr-1934/src/data/structuralInsert.js\":\"d06c9d5baa4bd55e\",\"/knowledge-medium/pr-preview/pr-1934/src/data/subtreeDelete.js\":\"f4d8e97672e7022a\",\"/knowledge-medium/pr-preview/pr-1934/src/data/syncStreamLock.js\":\"7e3d7a5c0db56bfe\",\"/knowledge-medium/pr-preview/pr-1934/src/data/syncedTableSqlRecognizer.js\":\"17a0fc68d5e246e0\",\"/knowledge-medium/pr-preview/pr-1934/src/data/syncedTableWriteGuard.js\":\"9a364569917b6662\",\"/knowledge-medium/pr-preview/pr-1934/src/data/targets.js\":\"49e049f42f0d4239\",\"/knowledge-medium/pr-preview/pr-1934/src/data/typeColors.js\":\"d4e2457119323fac\",\"/knowledge-medium/pr-preview/pr-1934/src/data/typeDefinitionMetadata.js\":\"413ae708ae1d4d19\",\"/knowledge-medium/pr-preview/pr-1934/src/data/typeDefinitionRegistry.js\":\"e5f462860bc7edee\",\"/knowledge-medium/pr-preview/pr-1934/src/data/typeExtraction.js\":\"94812ab249cb0631\",\"/knowledge-medium/pr-preview/pr-1934/src/data/typeInitialValues.js\":\"09e530aa642b5ea4\",\"/knowledge-medium/pr-preview/pr-1934/src/data/typePropertyGroups.js\":\"b0f4368a88ec9f88\",\"/knowledge-medium/pr-preview/pr-1934/src/data/typeSeeds.js\":\"4284e2ca85da9648\",\"/knowledge-medium/pr-preview/pr-1934/src/data/typeTagger.js\":\"dcb6945e2a69a8f7\",\"/knowledge-medium/pr-preview/pr-1934/src/data/typedRecords.js\":\"486d82fb14d4eafb\",\"/knowledge-medium/pr-preview/pr-1934/src/data/typesPage.js\":\"92778fd94d0092cd\",\"/knowledge-medium/pr-preview/pr-1934/src/data/userPrefs.js\":\"82bd6baf7ff3123c\",\"/knowledge-medium/pr-preview/pr-1934/src/data/userSchemasService.js\":\"d30cc12a1c7cae07\",\"/knowledge-medium/pr-preview/pr-1934/src/data/userTypesService.js\":\"f8167594af7dd6f2\",\"/knowledge-medium/pr-preview/pr-1934/src/data/valuePresetRegistry.js\":\"ea7a2ea6460390f4\",\"/knowledge-medium/pr-preview/pr-1934/src/data/visibleChildren.js\":\"ebdff214f12f8501\",\"/knowledge-medium/pr-preview/pr-1934/src/data/workspaceConversion.js\":\"9b7c22a2925293d1\",\"/knowledge-medium/pr-preview/pr-1934/src/data/workspaceFirstSync.js\":\"80e4f504afa6291c\",\"/knowledge-medium/pr-preview/pr-1934/src/data/workspaceIdNamespace.js\":\"29e6abc7b9d850c1\",\"/knowledge-medium/pr-preview/pr-1934/src/data/workspaceSchema.js\":\"0ffd3d0b7c4ab6d3\",\"/knowledge-medium/pr-preview/pr-1934/src/data/workspaces.js\":\"2ac88c407995d8f3\",\"/knowledge-medium/pr-preview/pr-1934/src/data/writeAheadLog.js\":\"986c4170d901bb8f\",\"/knowledge-medium/pr-preview/pr-1934/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1934/src/editor/BlockPasteShellDecorator.js\":\"b0adad8042601b5f\",\"/knowledge-medium/pr-preview/pr-1934/src/editor/atTrigger.js\":\"29b143167193542e\",\"/knowledge-medium/pr-preview/pr-1934/src/editor/autocomplete.js\":\"2d869ca1385a7d37\",\"/knowledge-medium/pr-preview/pr-1934/src/editor/codeMirrorExtensions.js\":\"4612b41cb75080d7\",\"/knowledge-medium/pr-preview/pr-1934/src/editor/contentFlush.js\":\"23359604dbca8865\",\"/knowledge-medium/pr-preview/pr-1934/src/editor/defaultInteractions.js\":\"e4712e678f9edab4\",\"/knowledge-medium/pr-preview/pr-1934/src/editor/editSettleSignal.js\":\"8f4f04efe7867bd1\",\"/knowledge-medium/pr-preview/pr-1934/src/editor/insertImage.js\":\"73d70cc583b0106d\",\"/knowledge-medium/pr-preview/pr-1934/src/editor/referenceCompletionRange.js\":\"a52fc24c35c321c9\",\"/knowledge-medium/pr-preview/pr-1934/src/editor/referenceTargetTypes.js\":\"e6bae23ca7f369af\",\"/knowledge-medium/pr-preview/pr-1934/src/editor/syntaxContext.js\":\"2108e44f58af5fde\",\"/knowledge-medium/pr-preview/pr-1934/src/editor/triggerMatch.js\":\"f38b43cd7103e409\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/AppRuntimeProvider.js\":\"78813c16f99ef9e2\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/BlockFocusShellDecorator.js\":\"66af8779b948c257\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/ExtensionRenderBoundary.js\":\"9de6a4bf811582bd\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/PanelContentRecovery.js\":\"10d5059d4a4ec06a\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/apiCatalog.js\":\"3392c4880c1a5e0d\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/appRuntimeController.js\":\"fc4fab62a6097125\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/approveExtensionHere.js\":\"7c5f06c4e435e128\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/armedCutAppMount.js\":\"4d111496f54fc937\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/batchableKeyedStore.js\":\"2dcc733dc03dee4f\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/blockInteraction.js\":\"fb38c6df4ba1beec\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/blockSelectionAction.js\":\"27f84a5d51430605\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/buildApprovalRecord.js\":\"6bff3d3a70171aeb\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/compileExtensionModule.js\":\"7a604c45b8d93e39\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/compiledModuleCache.js\":\"25647e7aeb18f653\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/continuousGestures.js\":\"4084bf5df83c414c\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/core.js\":\"a707205614660844\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/defaultRenderers.js\":\"21db6d2fad1bac48\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/definitionFanoutAppMount.js\":\"372ca46d529c2e6d\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/dialogAppMount.js\":\"674ba78ceee548fd\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/dynamicExtensionSeeds.js\":\"df7833b89497d3c3\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/dynamicExtensions.js\":\"86fa158071a315d6\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/exampleExtensions.js\":\"cd4bd87b6fc87f3d\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/extensionApprovalStatus.js\":\"7d59a7fccaa90af6\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/extensionImportPolicy.js\":\"90ec9f73ac964261\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/extensionLoadErrorToast.js\":\"e77ff2d3f10ff85d\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/extensionLoadErrors.js\":\"0ea666e787b9a9f9\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/extensionLookup.js\":\"281b6fba681388c6\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/extensionToggles.js\":\"2f9a6f7cf671f44c\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/extensionUtilitiesCss.js\":\"a14735798d02c8d7\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/kernelPageDeletionGuard.js\":\"df3c2ac386cb4fe2\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/liveRuntime.js\":\"9654e5547ed80b8d\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/normalizeExtensionSource.js\":\"887d2c9887b9d11a\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/openExtensionsSettings.js\":\"434a3bf12399f4ac\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/overridesCache.js\":\"94e738ec60b3f9ac\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/pluginIds.js\":\"7a0016f9edb3cbd1\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/processorRejectionToast.js\":\"93dc920adaf3224c\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/runtimeActions.js\":\"012952d413419ea9\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/runtimeContext.js\":\"852b4b7bef8f69ae\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/staticAppExtensions.js\":\"0937d4097f8b0938\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/staticDataExtensions.js\":\"532775e4c03bcecf\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/toastAppMount.js\":\"4e81ae3ab88b1c9b\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/transpileExtension.js\":\"0130b953090868e4\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/useOverrides.js\":\"4c2c84af1eeedbc4\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/useShortcutSurfaceActivations.js\":\"e09e71fd29325859\",\"/knowledge-medium/pr-preview/pr-1934/src/facets/discoverToggleTree.js\":\"2acdb9b8dec9c4f2\",\"/knowledge-medium/pr-preview/pr-1934/src/facets/facet.js\":\"6dd23f9556aaf311\",\"/knowledge-medium/pr-preview/pr-1934/src/facets/resolveAppRuntime.js\":\"ddb9c67bf5c326e3\",\"/knowledge-medium/pr-preview/pr-1934/src/facets/runtimeEvents.js\":\"d5b7603bc289f369\",\"/knowledge-medium/pr-preview/pr-1934/src/facets/togglable.js\":\"49d774d683bcbbd9\",\"/knowledge-medium/pr-preview/pr-1934/src/facets/variantFacet.js\":\"e8bd699564eeccf6\",\"/knowledge-medium/pr-preview/pr-1934/src/facets/verbFacet.js\":\"f7b0bef8efb976bf\",\"/knowledge-medium/pr-preview/pr-1934/src/hooks/block.js\":\"e994dd5ac00b6df7\",\"/knowledge-medium/pr-preview/pr-1934/src/hooks/focusedChild.js\":\"00e829a9184de06e\",\"/knowledge-medium/pr-preview/pr-1934/src/hooks/propertySchemas.js\":\"f3fe8e97516790be\",\"/knowledge-medium/pr-preview/pr-1934/src/hooks/typeRegistry.js\":\"1924fa60c18bdf3d\",\"/knowledge-medium/pr-preview/pr-1934/src/hooks/useAncestorCrumbs.js\":\"c3d1f8a97d5fc543\",\"/knowledge-medium/pr-preview/pr-1934/src/hooks/useAutocompleteListbox.js\":\"ac5acb0db5a461ca\",\"/knowledge-medium/pr-preview/pr-1934/src/hooks/useDebouncedSearch.js\":\"3d6173ee7f9791c4\",\"/knowledge-medium/pr-preview/pr-1934/src/hooks/useDebouncedValue.js\":\"1b7365f06af73b55\",\"/knowledge-medium/pr-preview/pr-1934/src/hooks/useFacetValue.js\":\"23d9757a5ed5376b\",\"/knowledge-medium/pr-preview/pr-1934/src/hooks/useIsFocalRender.js\":\"453c7926b6159b7c\",\"/knowledge-medium/pr-preview/pr-1934/src/hooks/useIsReadOnly.js\":\"14aa87ed9df38aba\",\"/knowledge-medium/pr-preview/pr-1934/src/hooks/useMaterializeBacklog.js\":\"8655bf1de0d3f1d4\",\"/knowledge-medium/pr-preview/pr-1934/src/hooks/useMinuteClock.js\":\"d37821ebc6eaf1b6\",\"/knowledge-medium/pr-preview/pr-1934/src/hooks/usePanelLayoutProjection.js\":\"eefe7b0c1c90e729\",\"/knowledge-medium/pr-preview/pr-1934/src/hooks/usePendingInvitations.js\":\"385d9fabc108c7cc\",\"/knowledge-medium/pr-preview/pr-1934/src/hooks/useRendererRegistry.js\":\"82d1e8e6d8543824\",\"/knowledge-medium/pr-preview/pr-1934/src/hooks/useRetainedFieldRows.js\":\"8144c14737826cfb\",\"/knowledge-medium/pr-preview/pr-1934/src/hooks/useWorkspaces.js\":\"17cc97c6063436df\",\"/knowledge-medium/pr-preview/pr-1934/src/lib/utils.js\":\"0bd60ccc74e90ba7\",\"/knowledge-medium/pr-preview/pr-1934/src/main.js\":\"bfd0c92315c6a5ab\",\"/knowledge-medium/pr-preview/pr-1934/src/markdown/MarkdownImage.js\":\"0f0ae7823c334fb1\",\"/knowledge-medium/pr-preview/pr-1934/src/markdown/blockSeparators.js\":\"47c3a92825d031a8\",\"/knowledge-medium/pr-preview/pr-1934/src/markdown/context.js\":\"85c3cb017829e6a1\",\"/knowledge-medium/pr-preview/pr-1934/src/markdown/defaultMarkdownExtension.js\":\"e4ed92c06f696319\",\"/knowledge-medium/pr-preview/pr-1934/src/markdown/extensions.js\":\"8e00c391d51fad64\",\"/knowledge-medium/pr-preview/pr-1934/src/markdown/renderMarkdownHtml.js\":\"1ccaae56ffd6c25a\",\"/knowledge-medium/pr-preview/pr-1934/src/minimal-editor.js\":\"5304c3c904f90a4d\",\"/knowledge-medium/pr-preview/pr-1934/src/paste/armedCut.js\":\"60a5d49e1615c0b1\",\"/knowledge-medium/pr-preview/pr-1934/src/paste/captureMediaVerb.js\":\"a6ef897ffe530ad1\",\"/knowledge-medium/pr-preview/pr-1934/src/paste/clipboard.js\":\"4419fed73f99d912\",\"/knowledge-medium/pr-preview/pr-1934/src/paste/decision.js\":\"d0243d16790d951b\",\"/knowledge-medium/pr-preview/pr-1934/src/paste/operations.js\":\"ecf6c5387834fb69\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/account-header/AccountHeaderItem.js\":\"10a63eb03218cd36\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/account-header/index.js\":\"e4464d92272f85ce\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"f2f087ed5164dbbd\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-dispatch-companion/askAgent.js\":\"8417eb994bb8649c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-dispatch-companion/askedStore.js\":\"ae674003c1723ad3\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"9e286a1cef2c6f2f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-dispatch-companion/chipState.js\":\"3bea7bd921286538\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-dispatch-companion/dataExtension.js\":\"9dbedb808872b022\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-dispatch-companion/index.js\":\"f5699da00708814d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"af6fd255358dc83c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-dispatch-companion/retryAgent.js\":\"a147f41763d7e7d6\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-dispatch-companion/schema.js\":\"34caef4b486d5cdd\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/AgentTokensDialog.js\":\"0f3b6bbf14ca0af7\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/BridgePairingDialog.js\":\"124d44ccec381206\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/addMedia.js\":\"517134c0447ed29f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/agentViews/backlinks.js\":\"a0a77809fe3d6c71\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/agentViews/block.js\":\"bb4c33cfb86c4edf\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/agentViews/context.js\":\"43840886187778d6\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/agentViews/displayIds.js\":\"b80837553d77478b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/agentViews/index.js\":\"09c1109bf6381f5f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/agentViews/outline.js\":\"462b02d9faa1dad8\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/agentViews/properties.js\":\"f1494e903e2f3a0c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/agentViews/refs.js\":\"0ceef09091ea56f9\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"c4d2cff46f59d4c9\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/agentViews/search.js\":\"9a3d9bcc6805f813\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/agentViews/shared.js\":\"7fca3c910768f471\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"1cc18725a9482049\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/agentViews/text.js\":\"c4fc12e840c428fc\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/agentWrites.js\":\"e4f5cda439dcc45f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/authoringCatalog.js\":\"52e61320a9bc9e94\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/blockRefTargets.js\":\"439d4814d934ec4a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/bridge.js\":\"7a1bb6489675df6c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/bridgeLoop.js\":\"0cbca1f3242d2221\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/changeHistory.js\":\"cbdaae2dd7cda3a3\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/commands.js\":\"48954fe8a0ab5a43\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/commentsCommands.js\":\"3996f9109e9812f7\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/dataExtension.js\":\"e21c4c9bf77c5ba0\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/dataModelGuide.js\":\"71af623b91f588c9\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/dayPropertyInputs.js\":\"e807cd1e90940be3\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/describeRuntime.js\":\"ec8a3f4ded04a037\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/extensionLint.js\":\"393a9fbcd48c2531\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/grainAudit.js\":\"9029ed85120167ad\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/healthCommand.js\":\"75cf459676e0b6dd\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/index.js\":\"e7e32cbde7ed1562\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/presetIdentity.js\":\"0fd58b220d35c950\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"af1ce9b94cbbc189\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/readMedia.js\":\"f09427fa2d3d3be5\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/schema.js\":\"7a2c400187c9bd4a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/serialization.js\":\"a94e83b5b525b84b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/targets.js\":\"0166b60c0ca7ed05\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/tokens.js\":\"a963d816aa67a9e0\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/watchEvents.js\":\"3e5f1f04e7d73317\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/workspaceGuard.js\":\"8a11a61cd1d81870\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/writeCommands.js\":\"8347ce0fb9dc0390\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/alias/AliasCollisionToast.js\":\"9256331917ab7647\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/alias/DuplicateNameBanner.js\":\"681a6297c0845d0e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/alias/collisionMerge.js\":\"e5d0cda835b297db\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/alias/dataExtension.js\":\"f519fda34d116973\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/alias/index.js\":\"e1632a6ad53435b7\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/alias/mergeCollisionAction.js\":\"4adbe0cb929bf461\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/alias/pageStyling.js\":\"220af5f33ae93e9c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/alias/rejectionToast.js\":\"f5fffc2ffdb106cf\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/alias/syncProcessor.js\":\"a7e993d7c75a69c5\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/actions.js\":\"c16cb00c3afff181\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/addComment.js\":\"688c2ea7af0a3923\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/anchor.js\":\"48e28fb1108be24d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/anchorState.js\":\"15e4541693a0263a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/commentCard.js\":\"4212c014f95a0c08\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/commentLinks.js\":\"6d5860975f795d1d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/commentMoveActions.js\":\"25b3f22aeaf0e439\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/commentTargetPicker.js\":\"7537d07b51c6086d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/confirmThreadDeletion.js\":\"15bf2bf45d62285a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/container.js\":\"414b87d6fe5aa375\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/dataExtension.js\":\"c2d45d32e1fbc93e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/deleteComment.js\":\"3e4708775276c41b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/highlights.js\":\"e1bd99565abc9d60\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/index.js\":\"583613dbfb582dcf\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/linkedCommentsPill.js\":\"059c75d7826afdff\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/margin.js\":\"4c580318d28e5046\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/marginAnchorLinks.js\":\"36b98b0e57007c1f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/marginSchema.js\":\"2366351e8dd91193\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/newComment.js\":\"23579fc5fc5fee10\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/placement.js\":\"88b65b370b48c718\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/queries.js\":\"b0e481f729630b4e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/quotePosition.js\":\"3f5f2fd7f0b056d1\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/quotedIn.js\":\"3af67c4fee369b3e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/quotedRange.js\":\"0629a15f4c5a6ecb\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/rangeRefs.js\":\"359274568c742ba2\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/readHighlights.js\":\"f8cf83599fd3e498\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/readSelection.js\":\"942d7d3bb769a705\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/readSelectionUi.js\":\"15747a0b9c952d45\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/reanchor.js\":\"09bbe8dbb7240c75\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/schema.js\":\"5c97fe42cb311e13\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/scope.js\":\"9c07e0cfc64ae546\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/scopeThreads.js\":\"d19b514d98a77d8e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/splitRetarget.js\":\"98455bfbcebb822a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/suggestionCard.js\":\"cdc82bfc7d0680fe\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/suggestions.js\":\"7c5820488b7cdb3c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/summaries.js\":\"4d9a9d5708c7bea3\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/summaryBatch.js\":\"68f81f6bae911eb5\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/surface.js\":\"06b299d4cf65af2e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/threadNavigation.js\":\"90809e43d8ac9ce8\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/threads.js\":\"875c150e7e7dd6b5\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/ui.js\":\"61806ed36c9329fe\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/uiStore.js\":\"632363d487a0f760\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/app-intents/appIntents.js\":\"87ff821c19d9577d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/app-intents/index.js\":\"bafcae328d07780b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/app-update-prompt/index.js\":\"ff01bbbc2cd1b951\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/app-update-prompt/status.js\":\"9becfea016e979b5\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"6cbaa307db3e8513\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/MediaBlockRenderer.js\":\"aff6ddf928d1993a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/MediaDownLaneReplicator.js\":\"80e1f54fa91c4492\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/MediaUploadReconciler.js\":\"2bb0cf4ffe54e551\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/assetDownLane.js\":\"6789f19e249df730\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/assetResolver.js\":\"ff000713efcdacac\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/assetUpload.js\":\"98587bc0f8d1314d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/attachmentCleanerIO.js\":\"4ec78ee294cad3bb\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/audit/supabaseAuditIO.js\":\"1b5a610be88bf525\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/blobStore.js\":\"696bc71999e0145a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/browserMedia.js\":\"fb6956db7cef0d40\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/byteStore.js\":\"0a7877a51d91b6dd\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/cleanerIO.js\":\"df69ebb15a3e862f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/cleanupAttachments.js\":\"4dca9bee8bd4fd50\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/dataExtension.js\":\"96aa85be51bdde38\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/downLane.js\":\"2b7b655e67e71cd5\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/index.js\":\"d4ddef42419248a8\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/insertImageContribution.js\":\"d3b58dc6fb5d4fbc\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/laneArming.js\":\"bd4c1e96ae98d020\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/laneLock.js\":\"60fa97d3c2e84acc\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/mediaBlock.js\":\"770093841a034734\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/mediaCapture.js\":\"cc05e3d87e88655c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/mediaLanes.js\":\"bad1084d389f8bfe\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/mediaViewers.js\":\"636771577428d280\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/mediaViewersFacet.js\":\"f202452e8ab80a78\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/pasteCapture.js\":\"335c6c6d8e7cb252\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/resolver.js\":\"77fd6143e17fbcef\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/retryUploadsAction.js\":\"5250ee5aa1af7f67\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/storagePaths.js\":\"1f92b1e5416b47db\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/uploadDrain.js\":\"4699997bfe90bd53\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/uploadLaneStatus.js\":\"68c831876bfc0fae\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/uploadReconcile.js\":\"aaf6f51062798b4b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/uploadRecovery.js\":\"5f7dd87e88acdc96\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/uploadStore.js\":\"58a5d36a2a36c3bb\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/useAssetObjectUrl.js\":\"12b867c4c3f83b74\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"1d05ccc33dd4fed9\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks-view/BacklinksViewSection.js\":\"cd11a87ccf846689\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks-view/facet.js\":\"7e7db474a4fc3b3f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks-view/index.js\":\"46d439b8fe247344\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks-view/prop.js\":\"fafeea28286f0578\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/BacklinkFilters.js\":\"25abb5aee716172a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"972d1a6a9d5886cb\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/BlockEntry.js\":\"38b5a36066befc7f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/LinkedReferences.js\":\"1aadfa6a6fa91b3f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"507ea5d16a110207\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/dailyNoteDefaults.js\":\"b85ba17de1fbb7df\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/dataExtension.js\":\"410f7a382e0f322f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/edgeExclusions.js\":\"416dd2c774715937\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/filterProperty.js\":\"deee3d55a58b6bb8\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/index.js\":\"e1043c2e3e5c5be7\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"232c9a52d86e7db8\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/inline-counts/applies.js\":\"19614066ade098f7\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/inline-counts/countQuery.js\":\"633a87e7f855a31a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/inline-counts/expansionStore.js\":\"3f40e45446227926\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/inline-counts/index.js\":\"345839928f8fcd96\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"6ee05ed2ddead087\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/presentationInvalidation.js\":\"4ff47f2a87c29e7b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/propertyEditorOverride.js\":\"ba35ebe800d12cae\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/propertyFilter.js\":\"71c60f2ad52e4b5a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/query.js\":\"39d00b8bf99ec7f7\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/resolveFilter.js\":\"2844a5323c457f89\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/sourceBatch.js\":\"82870aa7a1b08e0b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/sources.js\":\"9d55a09ff7c68936\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/useBacklinks.js\":\"4a74d4641707aac0\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"ef7d2be43f68e45f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/birthday/BirthdayCelebration.js\":\"3916a75bb9a015e3\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/birthday/BirthdayOverlay.js\":\"0d4fb9258f2d4458\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/birthday/gate.js\":\"1a58df48286b0005\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/birthday/index.js\":\"eb40f044bb650729\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/birthday/wolfTheme.js\":\"87b4337892151d65\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/block-drag/BlockDragLayer.js\":\"03a7256f0f7c7712\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/block-drag/dragController.js\":\"a0b287350c751904\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/block-drag/dropTarget.js\":\"8cc2b05e73fe2b41\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/block-drag/index.js\":\"6680d5a58236d267\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/block-drag/projection.js\":\"b4b782e5c04dd55b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/block-info/BlockMetaCard.js\":\"3d3f7bee8675c110\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/block-info/index.js\":\"02ee38279282ad2c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/block-tagging/AddTagDialog.js\":\"181574ae52623f62\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"83e6df06124f27a7\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/block-tagging/TagNameIssueHint.js\":\"8ffc54e85b6cdd95\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/block-tagging/addTagAction.js\":\"79a2d3179b05da85\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/block-tagging/appendTag.js\":\"9d90a588a4681463\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/block-tagging/config.js\":\"b7f38f1fa05878de\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/block-tagging/dataExtension.js\":\"ebc7872e130c50a6\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/block-tagging/index.js\":\"45d0a770eca31245\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/block-tagging/propertyEditorOverride.js\":\"006794c39d1ec2d2\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/breadcrumbs/BreadcrumbList.js\":\"3b07d734985990d8\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"a0baa4ba1ef0e7d0\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/breadcrumbs/Breadcrumbs.js\":\"52f331a8a8c89e60\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"1bb2b25b1aa89b81\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"65a00e69fd253153\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/breadcrumbs/index.js\":\"d1384b98b11acc19\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"07c1f5359bfcf49c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/character-counter/CharacterCountItem.js\":\"315ec94efb06a2bb\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/character-counter/ProfilePropertyEditor.js\":\"47052df1b82d355d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/character-counter/actions.js\":\"6bb9992e62ad8c90\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/character-counter/blockType.js\":\"e1e65db461d64a86\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/character-counter/charCount.js\":\"5c4aeab83a84fbc8\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/character-counter/dataExtension.js\":\"8a20624da48df0bc\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/character-counter/index.js\":\"9a76dde92fb43e4b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/character-counter/profiles.js\":\"d828c780150d8b67\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/character-counter/properties.js\":\"3ca8fc88d8d34501\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/character-counter/subtree.js\":\"6963b6f966f6ea8f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/character-counter/textCounts.js\":\"0b1461c9c0159145\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/colemak-keybindings/index.js\":\"98b740120be90c9f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/command-palette/CommandPalette.js\":\"878b6d203f6b44e1\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/command-palette/HeaderItem.js\":\"82e244dfd07fd5af\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/command-palette/context.js\":\"982a2f853c97b9f8\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/command-palette/index.js\":\"a521a037922f677d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/command-palette/selection.js\":\"642b43c1d89b076a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/command-palette/toggleStore.js\":\"98441d8d78d0f7e0\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/command-palette/useCommandPaletteActions.js\":\"6220a825c6671920\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/contributors/ContributorBadges.js\":\"57f5222ff50d46d0\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/contributors/ProfilePicture.js\":\"67470bed5f10833f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/contributors/author.js\":\"0ca1a31965892d94\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/contributors/codeMirrorExtensions.js\":\"84e28c350e015bde\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/contributors/dataExtension.js\":\"544accc1a739b6ab\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/contributors/index.js\":\"3734e3db39540daa\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/contributors/mentionAutocomplete.js\":\"234fcab6daba579f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/contributors/processor.js\":\"9dcf60b1cdaf8adc\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/contributors/profiles.js\":\"589fdb5912ce156a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/contributors/queries.js\":\"96da860ffb93403e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/contributors/schema.js\":\"c3951e79c09b75fa\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/contributors/useCommentAuthor.js\":\"0c56ae9476b7a01d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"070f3c85fc79e7e5\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/cursor-follows-scroll/followOrigin.js\":\"93f010fa22ea152e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/cursor-follows-scroll/index.js\":\"9645a3169cf835fe\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"81377fbfe0786327\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"972960c241bce0f1\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/CalendarGrid.js\":\"10d121cbdc45ee71\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/DailyNotePicker.js\":\"eaacbd7a83201291\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"5e4ea464f3f7a359\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/DateNavDecorator.js\":\"84175fde08d6def1\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/DateScrubOverlay.js\":\"01e33eab3b6ff119\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/DayPropertyControl.js\":\"a23c298dc80b4ed8\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/DayValueReferenceControl.js\":\"d52d58a4bf4015ad\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/HeaderItem.js\":\"37246b9d1d07e09f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/ReschedulePicker.js\":\"7b8400976635e205\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/SpreadDatesDialog.js\":\"6e1e0571bd3e03ef\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/actions.js\":\"c858d8ffa8da9e42\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/blockDateAdapter.js\":\"67f2b71d6541a268\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/calendar.js\":\"ac73905e5bfa0201\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/dailyNotes.js\":\"8cb2036f06d25fa8\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/dataExtension.js\":\"0ce8599869b89263\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/dateScrubActions.js\":\"526c1a16ce0ad4c2\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/dateScrubGesture.js\":\"e0c609a250a366d3\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/dateScrubGestureActions.js\":\"232546cb574c7ffe\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/dateScrubRecognizer.js\":\"3ee66de45b2741c0\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/dayProperty.js\":\"ed9856328c6aeb0c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"91eab347b23ef8ae\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/deletionGuard.js\":\"6075ee4c158d60c2\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/dueQuery.js\":\"9e8a6906a022a69e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/index.js\":\"cd309e8ccdef0dcf\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/landing.js\":\"013c7ea51722d8fe\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/localSchema.js\":\"96a978d8343e61a2\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/referenceDateAdapter.js\":\"348699c57317deef\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/rescheduleAction.js\":\"08d71350768d6451\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/schema.js\":\"2aec6952854faf2c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/spreadBlockDates.js\":\"5527cfdd88a96501\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/spreadDatesAction.js\":\"33d36f5d00e16807\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/today.js\":\"3463746b78e02b3c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"cfeece98e67e440c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"34b78f90c8698e6f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/data-integrity/audit.js\":\"71091d2cd2bc863a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/data-integrity/auditAction.js\":\"a322903fbb596f4c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/data-integrity/auditRanges.js\":\"bfec87953e9c06d0\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/data-integrity/diagnosticsSource.js\":\"0c98b1aae9e73c1d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/data-integrity/divergenceScan.js\":\"7a5d1ffdced5450c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/data-integrity/index.js\":\"f882dab62183b66b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/data-integrity/propertyChildrenChecks.js\":\"ae8ab3c10d22e035\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/data-integrity/referencesMirror.js\":\"875d6558c5527d39\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/data-integrity/rowJson.js\":\"c7e771485759b644\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/data-integrity/schedule.js\":\"89a80cda3cd47d5e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/data-integrity/store.js\":\"136b118fce7ae83b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/db-maintenance/action.js\":\"0202bfefec098382\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/db-maintenance/index.js\":\"e57bf857a7ef5051\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/db-maintenance/plugin.js\":\"557ed653db4bd358\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"87bcdf396f359e37\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/db-mirror/actions.js\":\"642d90fce59031bd\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/db-mirror/changeMarker.js\":\"83c22578a57a1987\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/db-mirror/diagnostics.js\":\"13669bd1d4dd84bb\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/db-mirror/fileSystemAccess.js\":\"78ea9f3cd648f1a1\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/db-mirror/filenames.js\":\"3804891d396ddc76\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/db-mirror/index.js\":\"88471123677f3c1a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/db-mirror/mirror.js\":\"56abe148c6a895d1\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/db-mirror/runLock.js\":\"056c1b1c7fe9e232\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/db-mirror/runtimeHealth.js\":\"115771adb6f7d1f4\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/db-mirror/schedule.js\":\"0b8e34656a07f8c4\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/db-mirror/store.js\":\"a904eb67b60e8dbe\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/default-themes/index.js\":\"492b4812e033b49e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/default-themes/themes.js\":\"e2a9629f52af9bca\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/diagnostics/facet.js\":\"454f7acac00a1ce0\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/diagnostics/useDiagnostics.js\":\"96ce818b182a9562\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/extension-prompts/dismissals.js\":\"0bd8ced4d2c62863\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/extension-prompts/index.js\":\"8bd77e11c59e7cc0\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/extension-prompts/status.js\":\"85a8087c62724e87\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/extension-prompts/store.js\":\"4a0b407cd4c3a6be\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"6a37e06c13bba32b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/extensions-settings/ExtensionsSettings.js\":\"f21c2870eefd9a40\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/extensions-settings/actions.js\":\"a1f2a758eb260feb\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/extensions-settings/config.js\":\"194ef757c41d6318\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/extensions-settings/dataExtension.js\":\"2fa79026463951e3\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/extensions-settings/effect.js\":\"feb4d777ec31458d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/extensions-settings/index.js\":\"ee67a49cff10051d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/extensions-settings/propertyEditorOverride.js\":\"530bcbcb9a624c2f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/extensions-settings/useToggleTree.js\":\"f557860fac22c7a0\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/extract-type/ExtractTypeDialog.js\":\"d5b6bd3ca2ed2624\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"9a9116d25991768f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/extract-type/PropertyShapePicker.js\":\"6eb78a06ea821923\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/extract-type/action.js\":\"fd6d34a30d101d64\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/extract-type/index.js\":\"f1138debd3712d2f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/find-replace/FindReplaceDialog.js\":\"f42950334b16ece1\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/find-replace/HeaderItem.js\":\"a631a026c9845edf\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/find-replace/dataExtension.js\":\"3a0a426d84099ba5\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/find-replace/index.js\":\"2214f3bf3dbd32a5\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/find-replace/search.js\":\"4a43063d9c89c038\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/find-replace/toggleStore.js\":\"81e52f446daa35e6\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/LocationPropertyEditor.js\":\"8a81b231458ef218\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/MapView.js\":\"8cbfa1cd2c9cd257\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/blockTypes.js\":\"5ce39096e7453c38\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/codeMirrorExtensions.js\":\"5f06effc5fba1fe6\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/createOrFindPlace.js\":\"5f6319e1986873aa\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/currentLocation.js\":\"7558abb963df1f2d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/dataExtension.js\":\"ed73e76f15febd8b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/geoContentDecorator.js\":\"bf724fae1073673a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/googlePlacesClient.js\":\"c8356581f4f1906b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/index.js\":\"3e912f78a6d65596\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/locationsPage.js\":\"35d9cb2716e16bea\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/mapViewport.js\":\"9cf4bdc433346ef6\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/pickCurrentLocation.js\":\"8e1f1e5e39d8de1f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/placeAutocomplete.js\":\"3618ff0f302b8574\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/placeNameCollision.js\":\"2d9df550baaa1ff8\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/properties.js\":\"7b5083e8505f904f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/propertyEditorOverrides.js\":\"f41207fcf8795cab\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/query.js\":\"00de791604650922\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/usePlaceSearch.js\":\"027f2bfd9c5473ac\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"16e6ba4efebcdf5c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"441e1fda72133fbb\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"037cd88d391ca17f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/grouped-backlinks/config.js\":\"a8fac9993664d974\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/grouped-backlinks/dataExtension.js\":\"556bdaaa6f144787\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/grouped-backlinks/facet.js\":\"1cee7cbe71bbd1b0\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/grouped-backlinks/grouping.js\":\"9b9d6b05e335cce1\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/grouped-backlinks/index.js\":\"c60e0bdbc1084eb5\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"f3e537fbaafab4c0\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/grouped-backlinks/query.js\":\"b1bab9a556dd035c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/grouped-backlinks/resolveConfig.js\":\"cd7b976342599984\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"c6f0e6368c45e650\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"92e6dd26272841a8\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/html-document/HtmlDocumentContent.js\":\"f6422f6c1171cf4f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/html-document/HtmlFrame.js\":\"4ed9713c2485dd03\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/html-document/actions.js\":\"ceb5f9692a67e3a8\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/html-document/blockType.js\":\"4fdda6b75bb6cc83\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/html-document/confirmRunScripts.js\":\"664278452d2c5abc\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/html-document/dataExtension.js\":\"9101354c0cfcbc45\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/html-document/frameAnnotations.js\":\"e6c6c6585015cfe3\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/html-document/frameDocument.js\":\"c507189925a0a123\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/html-document/frameTheme.js\":\"05b301ae4c914dae\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/html-document/index.js\":\"dd30a1b51b3d6c3b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/html-document/scriptConsent.js\":\"a54f384da47287b5\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/html-document/sourceMap.js\":\"1709bf3477bf3fa2\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/html-document/useDocumentScripts.js\":\"3aad7197ea800052\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/interaction-metrics/index.js\":\"7888ff78744d69ab\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/interaction-metrics/record.js\":\"a85b9d5361e9993e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/interaction-metrics/recordStore.js\":\"4c1a4de6c3ae08e4\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/interaction-metrics/responsiveness.js\":\"3eab45faa3c29d6a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/interaction-metrics/schedule.js\":\"fb2d797328818b01\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/interaction-metrics/sessionContext.js\":\"40643081d536dcd3\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"14f0b793b26c94e6\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"6bfdf88446c3e031\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/keybindings-settings/actions.js\":\"d2050e301c90bf45\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/keybindings-settings/config.js\":\"c0ea502be9bf8f22\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/keybindings-settings/dataExtension.js\":\"63de8c5bf13170e9\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/keybindings-settings/effect.js\":\"0cf747b861fddcff\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/keybindings-settings/index.js\":\"46b919173e49fbf8\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/keybindings-settings/keyCapture.js\":\"1ec56379bdcf3a90\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/keybindings-settings/overrideStore.js\":\"a6aad07788f4081b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"1ff5339f4303f248\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/left-sidebar/HeaderItem.js\":\"bb026714dcdd7658\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/left-sidebar/LeftSidebar.js\":\"7b314cbf65c46c69\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/left-sidebar/actions.js\":\"9b46323315cf8c04\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/left-sidebar/facet.js\":\"2711d8caa1e7b7e0\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/left-sidebar/index.js\":\"cc088a3eae57af45\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/left-sidebar/shortcuts.js\":\"bc60f50b3408cda9\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/left-sidebar/toggleStore.js\":\"39d5e9c0381538ee\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/merge-blocks/MergePicker.js\":\"070f1f5fd418b929\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/merge-blocks/index.js\":\"7b86edb4df1dd686\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/merge-blocks/mergeAction.js\":\"7d6a140719bd3dee\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/merge-blocks/strategy.js\":\"fd600770c8852f4a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/mobile-bottom-nav/Button.js\":\"4ba38ea1fe94c037\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"cd995bc7f18185ab\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/mobile-bottom-nav/defaultItems.js\":\"37039360a97b7e95\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/mobile-bottom-nav/facet.js\":\"575dc87fc0a647e4\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/mobile-bottom-nav/index.js\":\"4e22fdb3b2077ae5\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"a422b479057f7e76\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/mobile-keyboard-toolbar/actions.js\":\"3c7f54d29b2ae792\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"8e191e7a2e489f07\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/mobile-keyboard-toolbar/facet.js\":\"d0f32d3a9016031e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/mobile-keyboard-toolbar/index.js\":\"23804f73e4ff8c8f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/move-blocks/MoveDestinationPicker.js\":\"54cb81449405e925\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/move-blocks/blockSubtreeMembership.js\":\"c9d4ab50e464adee\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/move-blocks/contextMenuItem.js\":\"8f17e0beda66342b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/move-blocks/index.js\":\"0490a6ec53773853\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/move-blocks/moveAction.js\":\"47dd929baa672e9e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/move-blocks/moveBlocks.js\":\"14883909dbad5a42\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/move-blocks/selectionAfterMove.js\":\"46a5d05cd9dec65a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/onboarding/TutorialBanner.js\":\"8a286bf43d893a3f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/onboarding/action.js\":\"260a376466987134\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/onboarding/bannerDismissal.js\":\"5f9fec1223516212\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/onboarding/documents/cheatSheet.js\":\"63b8229717ede1ee\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/onboarding/index.js\":\"d55aa9a81fe7bbf6\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/onboarding/keys.js\":\"8c2fb9ebc89aca03\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/onboarding/landing.js\":\"7f35c66677fc876c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/onboarding/outline.js\":\"0e3b2c0a17f7f1d9\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/onboarding/seed.js\":\"00d526814d7955df\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/perf-monitor/PerfTrendDialog.js\":\"bbe9919a81b52299\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/perf-monitor/analyze.js\":\"e80dc193df4f7ede\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/perf-monitor/diagnosticsSource.js\":\"523d265501dc72a3\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/perf-monitor/index.js\":\"5e5662b5e91ba016\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/perf-monitor/load.js\":\"59c4a5ea0f3b9f6b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/perf-monitor/monitorRun.js\":\"c08f46ec495971e5\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/perf-monitor/schedule.js\":\"aac3bff427c827c4\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/perf-monitor/series.js\":\"a035e42a7f67fdb5\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/perf-monitor/store.js\":\"a20ca7c8c89b10c2\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/perf-monitor/trendAction.js\":\"fce8fadf544a0394\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/perf-monitor/verdict.js\":\"dd820eb4fabe4b70\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/plain-outliner/clickToEditAction.js\":\"73d848f06c3d0e30\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/plain-outliner/index.js\":\"111e72e7933db6c2\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/plain-outliner/interactions.js\":\"8ba5b4f3c70d6af7\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"50d3e132f3f423d2\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/properties-migration/MigrationGate.js\":\"d227c714daf0e2ea\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/properties-migration/MigrationGateDialog.js\":\"4db9a09a3223483a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/properties-migration/action.js\":\"22815b57ab889cd5\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/properties-migration/index.js\":\"5fa5c8e172336f4d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/properties-migration/localRunMessage.js\":\"2df328f790eaac46\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/properties-migration/plugin.js\":\"dbbc86d61b727376\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/properties-migration/progressReport.js\":\"b9fac0a5b082f3a6\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/properties-migration/sweepProgress.js\":\"a4733156bd3d7713\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/property-rows/FieldRowRenderer.js\":\"5e6e6cb4a9f34e57\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/property-rows/ValueRowRenderer.js\":\"ca57ab2c9da9681e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/property-rows/actions.js\":\"58e5590cbeba493f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/property-rows/autocomplete.js\":\"88bfc89d6c62118b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/property-rows/fieldRow.js\":\"37785cf8587248f4\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/property-rows/index.js\":\"1b1d2fc89d02ad9f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/property-rows/referenceWarning.js\":\"d6e2aa2f68e70228\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/property-rows/valueAutocomplete.js\":\"579ca52aaf598e0b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/property-rows/valueSchema.js\":\"9a3d8b28cc682ef4\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/quick-find/HeaderItem.js\":\"7d56665c8a8a2bef\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/quick-find/QuickFind.js\":\"ea604645a44ce889\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/quick-find/index.js\":\"f3022d3592ee04e5\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/quick-find/recents.js\":\"2986c9fe206fd7cf\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/quick-find/resultItems.js\":\"d150925c1d148be2\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/quick-find/selection.js\":\"cb5f5bdc8cd5c385\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/quick-find/toggleStore.js\":\"539c7d1a9ac2452d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/recents/HeaderItem.js\":\"a40c1930a094573f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/recents/RecentsPageBlockRenderer.js\":\"2125d382f8412621\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/recents/grouping.js\":\"0d5805c393167c68\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/recents/index.js\":\"9038d568966e693a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/recents/target.js\":\"241c81b37c6d5de5\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/codeMirrorExtensions.js\":\"7674e2c8dba65d98\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/contentPrefill.js\":\"d66262ef2069835b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/dataExtension.js\":\"9c2b34bae89b60a1\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/index.js\":\"7ed42d6191f676c1\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"d4a1a8f99fda5472\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/invalidation.js\":\"d0776419a13fcc24\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/localSchema.js\":\"a2e920d7c9d3567c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/markdown/blockrefs/index.js\":\"4e88627d37443007\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"043207c1694e3cc9\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/markdown/index.js\":\"e632d0272a66f007\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/markdown/referenceNode.js\":\"0edac2fcf92d24cc\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/markdown/remark-reference-occurrences.js\":\"c0c05b7d4949230f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"541e5941f9b7a131\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/markdown/wikilinks/index.js\":\"3c023962eedd915f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"a678d45d0f188061\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"5b1f0c151284944c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/mergeRetargetProcessor.js\":\"c90299409cea8cf2\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/parseFence.js\":\"57f190df7b1e2658\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/referenceParser.js\":\"649f2dd810bdced8\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/referenceProjection.js\":\"669901abd93bb799\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/referencesProcessor.js\":\"e4ec90370e61f863\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/renameProcessor.js\":\"dd67d75f0b499afc\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/spanReplacement.js\":\"a0b028f4a9bf4bbe\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/rich-paste/htmlToOutline.js\":\"c293224125ef6c0a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/rich-paste/index.js\":\"84f82a5befed69c4\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/rich-paste/normalizeClipboardDom.js\":\"eca6fe43bc9b4785\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/rich-paste/pasteDecision.js\":\"a89c8d90dd7384bc\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/action.js\":\"68d56deaf8395a6f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/blockIds.js\":\"847652522dc0055d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/content.js\":\"1bfc3989ff31630e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/effect.js\":\"761e9e0710a8a386\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/ids.js\":\"f5c42ab0fa75d66e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/import.js\":\"3fad39c702c359a2\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/index.js\":\"dbf67075e105b53c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/plan.js\":\"999064c210386b10\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/plugin.js\":\"c43a12f83f8c87e3\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/promotion.js\":\"82b152eb6e47d93b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/properties.js\":\"7ac019acecd67487\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/references.js\":\"883e8eabbd32ceef\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/report.js\":\"8d3f67d2268ca08e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/roamMemo.js\":\"0948b265741a6867\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/runtime.js\":\"84f47a8ca55f0782\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/schemaReconciliation.js\":\"167742402b5f54c8\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/srsMarkers.js\":\"5213cafccd57b71d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/todo.js\":\"4ceaae45fae940d0\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/typeCandidates.js\":\"a8e204b869dc7d35\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/types.js\":\"69fafa2b02452e4a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/search-health/index.js\":\"e2d6fa0fc857ae5d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/search-health/store.js\":\"9933c1a5816ee174\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/shortcut-help/HeaderItem.js\":\"4d6b656582246a8f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"4342af8e7b858a67\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/shortcut-help/index.js\":\"03957fc10ab99653\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/shortcut-help/model.js\":\"7067f3ceace076be\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/shortcut-help/toggleStore.js\":\"d5932632b2b53a4a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/shortcut-help/useKeyInspector.js\":\"3c66d096df2b65d6\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"d5ef501b3df89e4d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/spatial-navigation/ShellDecorator.js\":\"f7de260d3bc198b9\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/spatial-navigation/actions.js\":\"18e6fd39aec61b34\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/spatial-navigation/exclusionsFacet.js\":\"76b539841f782659\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/spatial-navigation/index.js\":\"dd1f415eb4a22022\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/spatial-navigation/shell.js\":\"fb3b1e69fe148d30\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/spatial-navigation/surface.js\":\"6ef472456c9b07de\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/spatial-navigation/walker.js\":\"b55b91351e85cb16\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-rescheduling/RescheduleToast.js\":\"7a0332ddacc01d6d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-rescheduling/dataExtension.js\":\"f5efb8bb1b316b7b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-rescheduling/index.js\":\"467f1b0f31fe55fe\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-rescheduling/indicator.js\":\"c6142d4c37836741\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-rescheduling/moveSrsState.js\":\"c6c79a99db82789e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"fee270a6de2bccf6\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-rescheduling/scheduler.js\":\"10ba4e222e89169c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-rescheduling/schema.js\":\"2d27700a71d88c3c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"0be0a1716a6ba318\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-rescheduling/srsClipboard.js\":\"48231866ca7ad6f5\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"a5ca48d9d6cecff1\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-review/DailyNoteReviewHint.js\":\"99b2f6ad8f089d96\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-review/DeckPicker.js\":\"743655f404de2007\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-review/ReviewControls.js\":\"e6bffb48387b3b48\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-review/ReviewDeckRenderer.js\":\"94b3710fabfffb1c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-review/ReviewSession.js\":\"676a35a1d083b080\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-review/actions.js\":\"59985fdebaa83b84\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-review/archive.js\":\"7948f530b4ebb166\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-review/dataExtension.js\":\"2a2fb32b26ad80cb\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-review/deck.js\":\"8fcca7f09f45757a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-review/dueQuery.js\":\"ede24f9e73c03e57\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-review/gradeDecision.js\":\"b24da901ef55e832\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-review/index.js\":\"fe42302b5871d0f5\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-review/keyHints.js\":\"edcdaa5305316117\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-review/reviewCardLayout.js\":\"96cf5fcec11c6ffa\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-review/reviewProgress.js\":\"a09bd3442a8170ae\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-review/schema.js\":\"c2e1253791bc4b54\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-review/useDueCards.js\":\"f89237d5758f1967\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/startup-metrics/index.js\":\"c87676b162cf3ecf\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/startup-metrics/record.js\":\"1a5f510295f8e714\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/storage-persistence/index.js\":\"bf8556dc7485e358\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/storage-persistence/persistenceStatus.js\":\"d8a18b6aaedafa21\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/storage-persistence/requestAction.js\":\"447518a65b8cbceb\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/supertags/TypeChipsDecorator.js\":\"1f56b1500c3beeed\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/supertags/codeMirrorExtensions.js\":\"869795e0f07d74b4\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/supertags/index.js\":\"7ebb6d9325241c9a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/supertags/typeAutocomplete.js\":\"67a2c3404f655b0c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"241e7c0fa0e170ed\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/swipe-quick-actions/actions.js\":\"3e8d1c9421d7f494\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/swipe-quick-actions/anchor.js\":\"8a4069f57dc7eb2e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/swipe-quick-actions/events.js\":\"4101816c682fcfdf\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/swipe-quick-actions/gestureActions.js\":\"0a4e1f11cfadfba6\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/swipe-quick-actions/index.js\":\"6895d259667f8974\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"60fe8c4da41722e1\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/sync-metrics/collect.js\":\"56b4ff8a9041a5bd\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/sync-metrics/index.js\":\"31c04f57f15313c1\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/sync-metrics/record.js\":\"ec49ee0aa76df70a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/system-status/RejectionDialog.js\":\"4936857e9567b78a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/system-status/SystemStatusHeaderItem.js\":\"66819962e0f9be4d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/system-status/index.js\":\"4613bb71d0a85a35\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/system-status/model.js\":\"0a20cd5dde820afb\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/system-status/queueCounts.js\":\"375f12f5f1040523\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/system-status/rejectedHelpers.js\":\"1a95c644ca021f5f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/system-status/rematerializeAction.js\":\"7708bbc9d9991fdd\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/system-status/useHysteresis.js\":\"a016a95fdc66a503\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/ColumnHeaders.js\":\"a5d1cb43ee591158\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/QueryUi.js\":\"c859e4e01bf1717b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/TableLayout.js\":\"b1b1dcd38a8f8198\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/actions.js\":\"f7287b67abeb37ea\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/cellEdits.js\":\"c80bd361ca99ef44\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/childrenViews.js\":\"ef66aaeeac8fa6cb\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/columns.js\":\"00cc2b4973a065c6\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/controller.js\":\"01ce18d26ef76eb8\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/convert.js\":\"a5ae57836aad40f2\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/dataExtension.js\":\"cc44b46f3eb1ab61\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/index.js\":\"35a6335fe8f9ba93\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/keys.js\":\"27e2cb157f9a6aa9\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/model.js\":\"b68d1eed7f2fdde0\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/query/QueryText.js\":\"d8d001145d68bd3d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/query/backfill.js\":\"c256f818cb8d96aa\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/query/completion.js\":\"d3bf75fafbd9175c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/query/format.js\":\"1e380d107484377f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/query/parse.js\":\"0ba3fbb22b3fe547\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/query/queryValue.js\":\"ecca3e80541690da\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/query/registrations.js\":\"7588945b2b071c2a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/query/source.js\":\"214e0835dfa15e8d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/registry.js\":\"19e4451eb911f8c1\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/rowGutter.js\":\"9fb7d780a1fb9751\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/rowVerbs.js\":\"839e6ce72501d015\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/schema.js\":\"619ea60a5422d949\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/sort.js\":\"0a3522a770e2af57\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/theme-toggle/effect.js\":\"aafc9389bf9a462b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/theme-toggle/index.js\":\"6c53856391e5af50\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/theme-toggle/theme.js\":\"b7c5ae210400d67d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/todo/actions.js\":\"44201f208426c23e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/todo/dataExtension.js\":\"faeb9f3ca3d8249a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/todo/index.js\":\"9ffe4a75e48bc6b7\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/todo/schema.js\":\"9df4cc9d90bfe7d9\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/touch-selection/TouchSelectionLayer.js\":\"7740fd277740f473\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/touch-selection/actions.js\":\"5bf131d67cfa8992\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/touch-selection/defaultItems.js\":\"4424f0750d24c6bc\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/touch-selection/facet.js\":\"152df0cc0cb6458b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/touch-selection/holdRecognizer.js\":\"e15c42f67d30e373\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/touch-selection/index.js\":\"58a0af657185acc5\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/update-indicator/UpdateIndicator.js\":\"c3f2f1c9d15a2ea5\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/update-indicator/index.js\":\"a09ecb7ae259bfcf\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/update-indicator/loadTimes.js\":\"73f28078b0dca22f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/video-player/VideoNotesRenderer.js\":\"868b8c8e2d096ac5\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/video-player/VideoPlayerRenderer.js\":\"554bf2260484ad0d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/video-player/VideoTimeStamp.js\":\"f0729bf11ea6ea83\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/video-player/actions.js\":\"a38a2caf093926a7\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/video-player/index.js\":\"6e11c4ed66c805f2\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/video-player/markdown.js\":\"776cecd460e985eb\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/video-player/notes.js\":\"1344429da9fe2df7\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/video-player/registry.js\":\"3580df87e182c23d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/video-player/remark-timestamps.js\":\"1bd23ec1e2e6daf4\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/video-player/view.js\":\"2c4cdbd39abb7ab2\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/vim-link-hints/LinkHints.js\":\"1833e8f705e9ce25\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/vim-link-hints/index.js\":\"e065292e602675bf\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/vim-link-hints/model.js\":\"498bf61360497aea\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/vim-link-hints/settings.js\":\"4a8e9d8f798dde1d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/vim-normal-mode/actions.js\":\"833841b860d45080\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/vim-normal-mode/index.js\":\"f2c03654582b0175\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/vim-normal-mode/interactions.js\":\"98657ac72e3e5d51\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/workspace-header/index.js\":\"87bc583ae8be2339\",\"/knowledge-medium/pr-preview/pr-1934/src/registerServiceWorker.js\":\"e0cdd06541a1dcdc\",\"/knowledge-medium/pr-preview/pr-1934/src/requestPersistentStorage.js\":\"9548bb9724c57bd0\",\"/knowledge-medium/pr-preview/pr-1934/src/services/authRequestDeadline.js\":\"823d01068cd1ca43\",\"/knowledge-medium/pr-preview/pr-1934/src/services/authStorage.js\":\"4d7a254191dd9412\",\"/knowledge-medium/pr-preview/pr-1934/src/services/powersync.js\":\"2bab6ff831cef4bc\",\"/knowledge-medium/pr-preview/pr-1934/src/services/supabase.js\":\"d0bbb758f3895f8c\",\"/knowledge-medium/pr-preview/pr-1934/src/services/uploadErrorClassifier.js\":\"4bab35e47d606639\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/ActiveContexts.js\":\"855f61b1830d4482\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/HotkeyReconciler.js\":\"efb6746d09f3dada\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/WipeLocalDataDialog.js\":\"8a2dfb8673974e2c\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/actionDispatch.js\":\"a1e56cd3f0f35fd9\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/actionKeyHints.js\":\"96a65f2b295e75e1\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/actionRefItems.js\":\"b87497b5dcfc7f29\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/applyKeybindingOverrides.js\":\"66b7708d1db28145\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/blockActions.js\":\"ee6b573f0893bdb7\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/blockMergeGesture.js\":\"62a4df0a468ccddb\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/canonicalizeChord.js\":\"d5784d2345eddcf3\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/defaultContexts.js\":\"fbf25e611e1f1647\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/defaultShortcuts.js\":\"33966c7683263d5f\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/effectiveActions.js\":\"6f15f087c2635d07\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/formatChord.js\":\"0c738dcba639949b\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/gestureAction.js\":\"fc52e97e43212796\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/gestureBinding.js\":\"5d8df473eeddc348\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/holdRegistry.js\":\"e4d55ff614f9acc7\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/keybindingConflicts.js\":\"654034a21da5db6b\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/keybindingOverrides.js\":\"7bdbabcedea9138d\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/pointerAction.js\":\"b1192716e6940c6a\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/resolve.js\":\"f830be2dc79c6d83\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/runAction.js\":\"9fc42b23795069b5\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/sequenceMatcher.js\":\"2e65c7e15acc6d26\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/types.js\":\"4d53941eb7499f07\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/useActionContext.js\":\"35a1a5cc17d04db4\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/useActionDiscovery.js\":\"bfc64401b4f037ce\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/utils.js\":\"92c38127c98d06ee\",\"/knowledge-medium/pr-preview/pr-1934/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1934/src/sw/bootStore.js\":\"d8cd154f10d17ccd\",\"/knowledge-medium/pr-preview/pr-1934/src/sw/previewDatabases.js\":\"115f63c667ad9e39\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/byteTransform.js\":\"5902a4bfd0b1b921\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/attachmentCleaner.js\":\"f45abcacec03cde4\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/bundle/attachmentParts.js\":\"c67daab6f4f44b73\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/bundle/bundleParts.js\":\"d8313c291a101848\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/bundle/bundleRecord.js\":\"c7ee8c47570036fb\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/bundle/manifest.js\":\"f694ab76378518b9\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/bundle/takeBundle.js\":\"7313975e5cba42e5\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/bundle/verifyBundle.js\":\"455004f735c83781\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/cleaningStage.js\":\"7b2ce963059d9e33\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/conversionKey.js\":\"1fe6d4207373d819\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/conversionServer.js\":\"232457f0a3abd51a\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/flip.js\":\"d8323dd67f5566e6\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/flipAttempts.js\":\"3a0c0abe44217dbc\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/pages.js\":\"cb1b026106826976\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/preflight.js\":\"924f32990035f758\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/reseal.js\":\"da38861543b56bd5\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/runConversion.js\":\"d95b76cf7e893add\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/runLock.js\":\"700c527193306fd3\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/sealing.js\":\"b543cfba28cda7b0\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/sealingStage.js\":\"7ed8f1016ecc5a11\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/stage.js\":\"fcc0df305c9f404a\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/verifyReseal.js\":\"96165c511280249b\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/crypto/aad.js\":\"ad0add2913451d65\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/crypto/aead.js\":\"0a6c2a8dd13da147\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/crypto/base32.js\":\"1a166d8f6362bd11\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/crypto/base64url.js\":\"68f2df51bc752073\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/crypto/binaryEnvelope.js\":\"84dad36d62426925\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/crypto/byteAead.js\":\"57eb0cc3048760b4\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/crypto/canary.js\":\"00ee53b3a651e55d\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/crypto/contentHash.js\":\"9befe5e8a06dd03a\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/crypto/contentKey.js\":\"6d8acd9cf54db770\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/crypto/derivedIdNamespace.js\":\"549e04d2c4283c69\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/crypto/envelope.js\":\"6d4044d7619b6a81\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/crypto/hex.js\":\"e96177a17bcf0d87\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/crypto/sha256Hex.js\":\"57ae99e0d504d226\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/crypto/workspaceKey.js\":\"1c68748e734297a4\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/keys/conversionState.js\":\"1925e89a8537e85c\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/keys/flows/createEncryptedWorkspace.js\":\"7eb7a3e3792c90ca\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/keys/flows/pastedKey.js\":\"ba1a58457f89ba26\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"c676fd7e66736d56\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/keys/flows/upgradeWorkspacePin.js\":\"74e8bce447b73789\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/keys/keyStore.js\":\"355c4451be04d8c1\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/keys/mintWorkspaceKey.js\":\"a74baf16b94cdfb9\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/keys/modePin.js\":\"9dcfe435f20218e2\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/keys/openWorkspaceKeys.js\":\"d177ec6b42af4432\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/keys/resolveWorkspaceEntry.js\":\"9098052280540f3a\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/keys/resolver.js\":\"77ebed9470f028a2\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/keys/workspaceAccess.js\":\"f0beff3e4f595973\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/transform.js\":\"94413a58f79c5325\",\"/knowledge-medium/pr-preview/pr-1934/src/themeBootDefaults.js\":\"9fbddf6177a47b38\",\"/knowledge-medium/pr-preview/pr-1934/src/types.js\":\"c6e23359342a3744\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/ClientLocalSettings.js\":\"2acdcc6453842487\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/abortableSleep.js\":\"956ff30e24ebf6fa\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/array.js\":\"cbd029cae5963624\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/backlinkAutocomplete.js\":\"eec89c82f3ab89bd\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/blockCrumbs.js\":\"24e6fd8d6933dba1\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/blockrefAutocomplete.js\":\"242ca72917cb191f\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/cadencedIdleJob.js\":\"6b0070fce4a0bedd\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/callbackSet.js\":\"f73fad5dbbfb30ba\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/clientId.js\":\"141d3c8a448571cd\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/codemirror.js\":\"c2db46ca0576ba66\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/codemirrorCompletion.js\":\"36e20962707ada44\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/copy.js\":\"c43f49e14988e3b8\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/dailyPage.js\":\"ee7ea82c972ca5d9\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/dbForensics.js\":\"a024fb3ca804ae2c\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/dbForensicsHooks.js\":\"c9ea3e813999763a\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/deleteBlockThroughUi.js\":\"52c72a061ca35245\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/dialogs.js\":\"fd87259d0274066b\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/dom.js\":\"be8d3bb7cd857359\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/downloadBlob.js\":\"931a5882eb094d4b\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/drawnWalk.js\":\"e721b827b96e3c7d\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/exportSqliteDb.js\":\"f395708762fa8160\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/fileSystemAccess.js\":\"295fd183f74196d7\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/flipSlide.js\":\"7085b508693f583d\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/fnv1a.js\":\"37a9b2ce0a5b25f8\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/formatBytes.js\":\"7f7b64353f61467a\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/fuzzyRank.js\":\"2e82771d37e57cae\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/idbKeyedStore.js\":\"bb85a97c81c89182\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/idleCallbackPolyfill.js\":\"5eda2084f8432a61\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/keyboardAwareScroll.js\":\"009057ab00188111\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/keyboardViewport.js\":\"4153ba309341b211\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/lastWorkspace.js\":\"62126718f1ff4e4b\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/layoutColumns.js\":\"e50f23eefb30d25d\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/layoutSessionDom.js\":\"4e7a8bd2de277459\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/layoutSessionId.js\":\"74c1e664f3713479\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/linkClickGestures.js\":\"ae5049f1701848af\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/linkTargetAutocomplete.js\":\"3ea1548781cfcbb5\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/localDbCorruption.js\":\"b4878a270dc450b5\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/localDbRecovery.js\":\"8897e18e5bc0d588\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/markdownParser.js\":\"abf665a125e19dc9\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/memoize.js\":\"2b88984ebd39092d\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/nameFieldCommit.js\":\"6519d89ae7f799a8\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/nameList.js\":\"1f22bfedfe32c0e3\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/navigation.js\":\"64ad7b724dc0e67f\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/omnilinerNamespace.js\":\"26c6e980f5a0660b\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/opfsPageScan.js\":\"d896415922ef4fb1\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/panelClearance.js\":\"9d39b3584a20cda6\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/panelHistory.js\":\"0ff34ab797754193\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/panelLanes.js\":\"93d225ba4b20dddb\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/panelLayoutProjection.js\":\"4eea6d32015f2810\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/panelScrollAnchor.js\":\"838a554b52480657\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/panelUrlFlags.js\":\"011cdcd424c83ddd\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/platform.js\":\"22ce0ef18693d92d\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/pluralize.js\":\"c9c7452023a326b9\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/propertyCreation.js\":\"3109a0cba34b5e45\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/propertyNavigation.js\":\"ff7a06b797d66234\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/propertyValueContext.js\":\"a1794be5354b0234\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/react.js\":\"82b7f46066641635\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/relativeDate.js\":\"a8d642ded08986d3\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/relativeTime.js\":\"c4005ea4c74b1e63\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/renderScope.js\":\"dbce9ac39c98c695\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/resolvedThenable.js\":\"a1320e2a75fbb860\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/routing.js\":\"7c30a9c0f614c641\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/safeMode.js\":\"6625d5682ab15555\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/scheduleIdle.js\":\"fe8bc0970780741a\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/screenWakeLock.js\":\"e49016b7228edef1\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/selection.js\":\"75bb52ff42268f75\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/softKeyboardGrab.js\":\"10dcba580f1f00c0\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/startupTimeline.js\":\"1f04abd76b64c4d6\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/state.js\":\"431e824ffc2e0071\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/string.js\":\"092358693b9c5800\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/surfaceZoom.js\":\"844377813c91b83b\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/time.js\":\"a38e8550d37f4c5f\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/toast.js\":\"8e16063f77e9822b\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/toggleStore.js\":\"2992bc19ee70fc91\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/untilStopped.js\":\"c87f683ce4d938d2\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/userActivity.js\":\"e4493b5c7a35e112\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/viewTransition.js\":\"97489813ee83f71d\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/viewport.js\":\"3c8054c318ffc762\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/webLock.js\":\"1d2a76f58ce273dd\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/workspaceRecovery.js\":\"2beed399ba9e41df\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/workspaceSnapshotStore.js\":\"c07e7ad33d6f9c6e\",\"/knowledge-medium/pr-preview/pr-1934/src/vendor/react-compiler-runtime.js\":\"bb17472628b27449\",\"/knowledge-medium/pr-preview/pr-1934/src/vendor/react-dom-client.js\":\"bccce89319475b54\",\"/knowledge-medium/pr-preview/pr-1934/src/vendor/react-dom-server-edge.js\":\"3a7e8d70defae787\",\"/knowledge-medium/pr-preview/pr-1934/src/vendor/react-dom-server.js\":\"3bc42a9119d2d611\",\"/knowledge-medium/pr-preview/pr-1934/src/vendor/react-dom-static-edge.js\":\"aa1c98c4faff650e\",\"/knowledge-medium/pr-preview/pr-1934/src/vendor/react-dom-static.js\":\"361c64631fae6af0\",\"/knowledge-medium/pr-preview/pr-1934/src/vendor/react-dom-test-utils.js\":\"5e08141bf31dad3d\",\"/knowledge-medium/pr-preview/pr-1934/src/vendor/react-dom.js\":\"7c14abfb91e5dbf2\",\"/knowledge-medium/pr-preview/pr-1934/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1934/src/vendor/react-jsx-runtime.js\":\"88eafa0fe18dda59\",\"/knowledge-medium/pr-preview/pr-1934/src/vendor/react.js\":\"ab1f3d8acc8fe383\",\"/knowledge-medium/pr-preview/pr-1934/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1934/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1934/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

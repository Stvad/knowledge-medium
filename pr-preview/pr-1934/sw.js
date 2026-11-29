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
		buildId: "2b05d7e7a2c3-c6ccd3ba",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1934/\":\"86cf9c748366cb97\",\"/knowledge-medium/pr-preview/pr-1934/index.html\":\"86cf9c748366cb97\",\"/knowledge-medium/pr-preview/pr-1934/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1934/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1934/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1934/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1934/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1934/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1934/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1934/assets/FacadeVFS-C3cTIhFN.js\":\"d4b68b9c7f137848\",\"/knowledge-medium/pr-preview/pr-1934/assets/OPFSCoopSyncVFS-CYVYWx77.js\":\"59e62b51158b9861\",\"/knowledge-medium/pr-preview/pr-1934/assets/OPFSWriteAheadVFS-DceVubME.js\":\"47a665ee57356978\",\"/knowledge-medium/pr-preview/pr-1934/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1934/assets/wa-sqlite-Dz2br0iQ.js\":\"16a5204a2b442e9b\",\"/knowledge-medium/pr-preview/pr-1934/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1934/assets/wa-sqlite-async-D1YCcDnx.js\":\"37c9a0bd978e5835\",\"/knowledge-medium/pr-preview/pr-1934/assets/worker-BcHX1FEA.js\":\"d71b588cd29a62c2\",\"/knowledge-medium/pr-preview/pr-1934/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1934/chunks/app-NXUTazVq.js\":\"5cddf276680b9955\",\"/knowledge-medium/pr-preview/pr-1934/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1934/index.js\":\"0c9df066f5721609\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1934/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1934/assets/AccessHandlePoolVFS-BhOZiJYx.js\":\"29429ae5fccd554b\",\"/knowledge-medium/pr-preview/pr-1934/assets/IDBBatchAtomicVFS-Cftt2TbG.js\":\"d31950817d27fc2c\",\"/knowledge-medium/pr-preview/pr-1934/assets/MemoryVFS-BNDCey0K.js\":\"562cc10b8f8e92b6\",\"/knowledge-medium/pr-preview/pr-1934/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1934/assets/mc-wa-sqlite-async-CcECh6jo.js\":\"9bbb877a08a872db\",\"/knowledge-medium/pr-preview/pr-1934/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1934/assets/mc-wa-sqlite-j9NhroeY.js\":\"127bc18ce39e9648\",\"/knowledge-medium/pr-preview/pr-1934/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1934/chunks/AccessHandlePoolVFS-CM_h8ZBA.js\":\"ee48e93b545d7162\",\"/knowledge-medium/pr-preview/pr-1934/chunks/FacadeVFS-aUWtX0w7.js\":\"23ddf03c38b8c053\",\"/knowledge-medium/pr-preview/pr-1934/chunks/IDBBatchAtomicVFS-BhI3gZ4O.js\":\"cba726c44e011692\",\"/knowledge-medium/pr-preview/pr-1934/chunks/MemoryVFS-DFLmt4Wm.js\":\"c8ff5a09bf8d4a0d\",\"/knowledge-medium/pr-preview/pr-1934/chunks/OPFSCoopSyncVFS-DPEEwNCl.js\":\"f5cdbdeef291c0f8\",\"/knowledge-medium/pr-preview/pr-1934/chunks/OPFSWriteAheadVFS-CwdpKjPt.js\":\"d6411d170f2bb668\",\"/knowledge-medium/pr-preview/pr-1934/chunks/Preview-DNjlv69_.js\":\"9866c00ab167d326\",\"/knowledge-medium/pr-preview/pr-1934/chunks/babel-BHJmTJNa.js\":\"e63d95d8ac2f299c\",\"/knowledge-medium/pr-preview/pr-1934/chunks/card-DLA9H0sO.js\":\"12aa4e362c99fc0b\",\"/knowledge-medium/pr-preview/pr-1934/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1934/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1934/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1934/chunks/dist-Cp38cFB2.js\":\"68d10a39b12dcb0e\",\"/knowledge-medium/pr-preview/pr-1934/chunks/freezeExtensionImports-BrVywiCU.js\":\"58cf60756bfdc09f\",\"/knowledge-medium/pr-preview/pr-1934/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1934/chunks/lib-sLsWaEIT.js\":\"54ea87940a765649\",\"/knowledge-medium/pr-preview/pr-1934/chunks/mc-wa-sqlite-DV9Hp-kC.js\":\"73d6e4fe09c27c31\",\"/knowledge-medium/pr-preview/pr-1934/chunks/mc-wa-sqlite-async-Dk0C6EHl.js\":\"70a6cf5b05eb94ab\",\"/knowledge-medium/pr-preview/pr-1934/chunks/react-BIPUIMPA.js\":\"f22bb42526d7d6d5\",\"/knowledge-medium/pr-preview/pr-1934/chunks/react-BJLesOM9.js\":\"fbbe28d368e6dfcb\",\"/knowledge-medium/pr-preview/pr-1934/chunks/react-BOUZbTjS.js\":\"2eaf7e3625e21027\",\"/knowledge-medium/pr-preview/pr-1934/chunks/react-BxR5Vtau.js\":\"49a3a52518fcc31a\",\"/knowledge-medium/pr-preview/pr-1934/chunks/react-C--UVsHK.js\":\"21b7855aab7ec417\",\"/knowledge-medium/pr-preview/pr-1934/chunks/react-CnAxlnSE.js\":\"bbb00b6a6b03cdb1\",\"/knowledge-medium/pr-preview/pr-1934/chunks/react-DFwY81DS.js\":\"cdda982f52af9244\",\"/knowledge-medium/pr-preview/pr-1934/chunks/react-bgE6pa4i.js\":\"d5d0c55c4b1d02ea\",\"/knowledge-medium/pr-preview/pr-1934/chunks/react-dom-server-legacy.browser.production-C-vJLvfJ.js\":\"8af54f351870d3aa\",\"/knowledge-medium/pr-preview/pr-1934/chunks/react-dom-server.browser.production-Dj-UrTsn.js\":\"3eac295e74352599\",\"/knowledge-medium/pr-preview/pr-1934/chunks/react-dom-server.edge.production-Bl6ZyTx-.js\":\"0c295049ec4fe0b2\",\"/knowledge-medium/pr-preview/pr-1934/chunks/server.browser-CT9RurM-.js\":\"ee1c46586c254abf\",\"/knowledge-medium/pr-preview/pr-1934/chunks/textarea--GZpKRv7.js\":\"f25c37b620d2c01b\",\"/knowledge-medium/pr-preview/pr-1934/chunks/ui-QJWaHC6Q.js\":\"549f33398080dcb0\",\"/knowledge-medium/pr-preview/pr-1934/chunks/wa-sqlite-Dt2kkhNL.js\":\"593ba44b4f94793e\",\"/knowledge-medium/pr-preview/pr-1934/chunks/wa-sqlite-async-C_BHaQ1b.js\":\"31ddf6b2c7987285\",\"/knowledge-medium/pr-preview/pr-1934/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1934/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1934/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1934/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1934/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1934/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1934/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1934/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1934/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1934/src/App.js\":\"1d5c7df87fec10b4\",\"/knowledge-medium/pr-preview/pr-1934/src/appUpdate.js\":\"679ca055b706f12d\",\"/knowledge-medium/pr-preview/pr-1934/src/appVersion.js\":\"bbbd9c3df07749df\",\"/knowledge-medium/pr-preview/pr-1934/src/bootstrap/initialLayout.js\":\"ab244969f6f24490\",\"/knowledge-medium/pr-preview/pr-1934/src/bootstrap/openWorkspaceData.js\":\"8726bb2db4fb935f\",\"/knowledge-medium/pr-preview/pr-1934/src/bootstrap/resolveWorkspace.js\":\"fa73628f6d45c9d8\",\"/knowledge-medium/pr-preview/pr-1934/src/bootstrap/workspaceBootstrap.js\":\"9ee4833dd07a8b3c\",\"/knowledge-medium/pr-preview/pr-1934/src/components/BlockComponent.js\":\"f5488cdfc0698f71\",\"/knowledge-medium/pr-preview/pr-1934/src/components/BlockCrumbs.js\":\"f53e34c1dfad0747\",\"/knowledge-medium/pr-preview/pr-1934/src/components/BlockEditor.js\":\"7e6305bf4c52f431\",\"/knowledge-medium/pr-preview/pr-1934/src/components/BlockLoadingPlaceholder.js\":\"78fde02c31144b91\",\"/knowledge-medium/pr-preview/pr-1934/src/components/BlockProperties.js\":\"ebed4afd0b6d0b34\",\"/knowledge-medium/pr-preview/pr-1934/src/components/BlockSearchPicker.js\":\"76367120d57d4996\",\"/knowledge-medium/pr-preview/pr-1934/src/components/ConfirmBulkDeleteDialog.js\":\"a886c9f40aa9df4a\",\"/knowledge-medium/pr-preview/pr-1934/src/components/DividerHandle.js\":\"ee8bbfc9c7140521\",\"/knowledge-medium/pr-preview/pr-1934/src/components/DraftEditor.js\":\"5c38647f0c6cc3d1\",\"/knowledge-medium/pr-preview/pr-1934/src/components/GutterPill.js\":\"c08a621b2f79e6ec\",\"/knowledge-medium/pr-preview/pr-1934/src/components/Header.js\":\"1e28f42f5d717f0d\",\"/knowledge-medium/pr-preview/pr-1934/src/components/LazyBlockComponent.js\":\"3f793f4f2edd38df\",\"/knowledge-medium/pr-preview/pr-1934/src/components/Login.js\":\"bca1c309ef86e2ee\",\"/knowledge-medium/pr-preview/pr-1934/src/components/ZoomableSurface.js\":\"e64b3a827b035e81\",\"/knowledge-medium/pr-preview/pr-1934/src/components/editModeKeepalive.js\":\"229c2d98bddd17c8\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyDisplay/PropertyDisplayScope.js\":\"ba0436f2d72445ad\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"b8cf4bf0295e9957\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyEditors/RefPropertyEditor.js\":\"ff349ec0fbe2a327\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyEditors/RefTargetTypePicker.js\":\"8d3cf6a2ea33b3b6\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyEditors/SelectPropertyEditor.js\":\"0656e2c4943c9136\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyEditors/TypesPropertyEditor.js\":\"fbae42fd1a88133a\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyEditors/defaults.js\":\"27b4eb5d08580711\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyEditors/kernelValuePresets.js\":\"7e3059972f86bc15\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyEditors/selectablePresets.js\":\"faad702f12fe1dd1\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyEditors/typesPropertyUi.js\":\"5326bbc145c906f2\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyPanel/AddPropertyForm.js\":\"6b3968e80d139079\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyPanel/PropertyPicker.js\":\"6c7bf6899687a5d2\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyPanel/PropertyRow.js\":\"afebc968389d66e3\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyPanel/Rows.js\":\"74f3809b830c4e2e\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyPanel/actions.js\":\"9eeb0a5ec9765fe8\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyPanel/declarationOnly.js\":\"14811b138a5ddd5e\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyPanel/layout.js\":\"5ba2df0fbe5ca6c5\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyPanel/model.js\":\"9996c470b4fce0fd\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyPanel/shapeUi.js\":\"e2a4303424c5a1ce\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyPanel/shapes.js\":\"79122cbae50d145a\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyPanel/usePropertyEditingActivation.js\":\"0028137543184fdb\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyPanel/visibility.js\":\"152e225d706b6b13\",\"/knowledge-medium/pr-preview/pr-1934/src/components/propertyPanelSections.js\":\"d132545b95855bc8\",\"/knowledge-medium/pr-preview/pr-1934/src/components/references/BlockEmbed.js\":\"04180f2ef2f0ba3c\",\"/knowledge-medium/pr-preview/pr-1934/src/components/references/BlockLink.js\":\"a9a821d33c99941c\",\"/knowledge-medium/pr-preview/pr-1934/src/components/references/BlockRef.js\":\"03c77289f39be97c\",\"/knowledge-medium/pr-preview/pr-1934/src/components/references/CompactReferenceLink.js\":\"8abe21925aa97d8f\",\"/knowledge-medium/pr-preview/pr-1934/src/components/references/ReferenceLink.js\":\"76f60771b66bf0c3\",\"/knowledge-medium/pr-preview/pr-1934/src/components/references/cycleGuard.js\":\"9650078239fc4b34\",\"/knowledge-medium/pr-preview/pr-1934/src/components/references/cycleGuardContext.js\":\"4167465bb2937b5c\",\"/knowledge-medium/pr-preview/pr-1934/src/components/references/linkInteraction.js\":\"6b2c636c0a164787\",\"/knowledge-medium/pr-preview/pr-1934/src/components/references/referenceLayout.js\":\"9a610c3f8e041891\",\"/knowledge-medium/pr-preview/pr-1934/src/components/references/useBlockRefAncestors.js\":\"ea0c7144ed44ee5e\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/BlockGutter.js\":\"e42940004951bb56\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/BlockInfoDialog.js\":\"b764855e695e700a\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/BlockReadText.js\":\"8e32db0f91f5acf9\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/BlockTypeBlockRenderer.js\":\"d97159c396f18e83\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/BulletHoverCard.js\":\"4eaa94cc3a614685\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/CodeMirrorContentRenderer.js\":\"08bac031ebfb0a22\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"a8d082b0bf51c6af\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/ColumnResizeHandles.js\":\"601b559083fde8ba\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"dccf562b42b6887e\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/DefaultBlockRenderer.js\":\"854680a18345f916\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/LayoutRenderer.js\":\"c991620976440248\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/MarkdownContentRenderer.js\":\"d09185d19445aff8\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/MissingDataRenderer.js\":\"6f07cef940510621\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/PanelRenderer.js\":\"2a225d0a691dd30f\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/PropertySchemaBlockRenderer.js\":\"a68c9bf329f749d6\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/TopLevelRenderer.js\":\"3895bb9ee73e4de7\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/blockGutterMode.js\":\"6cc4f76cfada5c27\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/blockTitleText.js\":\"3d6999b179bb7fca\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/fieldCreationKeydown.js\":\"ea3e16988bca4eb6\",\"/knowledge-medium/pr-preview/pr-1934/src/components/renderer/layoutRootContext.js\":\"85b1fd91474d168e\",\"/knowledge-medium/pr-preview/pr-1934/src/components/typeChip/TypeChip.js\":\"2d16b45e3bedc05b\",\"/knowledge-medium/pr-preview/pr-1934/src/components/typeChip/chipStyle.js\":\"39f7c153dcb4ca51\",\"/knowledge-medium/pr-preview/pr-1934/src/components/ui/anchored-floating.js\":\"1a0b735a05e347ea\",\"/knowledge-medium/pr-preview/pr-1934/src/components/ui/button.js\":\"472722ba1fc49da4\",\"/knowledge-medium/pr-preview/pr-1934/src/components/ui/card.js\":\"3fdc95b134de826f\",\"/knowledge-medium/pr-preview/pr-1934/src/components/ui/checkbox.js\":\"5cad2c721d82021f\",\"/knowledge-medium/pr-preview/pr-1934/src/components/ui/collapsible.js\":\"20fbfb5c35929ad8\",\"/knowledge-medium/pr-preview/pr-1934/src/components/ui/command.js\":\"bca7e37f72bbb8c5\",\"/knowledge-medium/pr-preview/pr-1934/src/components/ui/context-menu.js\":\"a710f4b290342d66\",\"/knowledge-medium/pr-preview/pr-1934/src/components/ui/dialog.js\":\"3b582add5e56a8d5\",\"/knowledge-medium/pr-preview/pr-1934/src/components/ui/dropdown-menu.js\":\"c848106d29a1accc\",\"/knowledge-medium/pr-preview/pr-1934/src/components/ui/floating-listbox.js\":\"ee8030f370bdee92\",\"/knowledge-medium/pr-preview/pr-1934/src/components/ui/index.js\":\"3a09bee720101d4e\",\"/knowledge-medium/pr-preview/pr-1934/src/components/ui/input.js\":\"5a76547147450c53\",\"/knowledge-medium/pr-preview/pr-1934/src/components/ui/kbd.js\":\"c331564afd5d473c\",\"/knowledge-medium/pr-preview/pr-1934/src/components/ui/label.js\":\"63ac2e7460c16d78\",\"/knowledge-medium/pr-preview/pr-1934/src/components/ui/textarea.js\":\"db16e2812dd5254b\",\"/knowledge-medium/pr-preview/pr-1934/src/components/useEditModeYieldKeepalive.js\":\"6ca44e5e8a0ba962\",\"/knowledge-medium/pr-preview/pr-1934/src/components/util/BootFallback.js\":\"66785e395a66b730\",\"/knowledge-medium/pr-preview/pr-1934/src/components/util/FocusedRowLazyMount.js\":\"ed27276b93177415\",\"/knowledge-medium/pr-preview/pr-1934/src/components/util/LazyViewportMount.js\":\"4e2ab7e69f546427\",\"/knowledge-medium/pr-preview/pr-1934/src/components/util/LocalDbCorruptionFallback.js\":\"2b4bfd7912cfa14c\",\"/knowledge-medium/pr-preview/pr-1934/src/components/util/error.js\":\"bd2b4975c1311fd7\",\"/knowledge-medium/pr-preview/pr-1934/src/components/util/lazyMountRegistry.js\":\"bfe8106026b59647\",\"/knowledge-medium/pr-preview/pr-1934/src/components/util/suspense.js\":\"ce3404fc385df06d\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/CreateWorkspaceDialog.js\":\"51a02caf9395465a\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/PendingInvitations.js\":\"5559c1643130a591\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/SyncProgress.js\":\"9b19b8617e0eca22\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/UnlockProgress.js\":\"369641ce17707c54\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/WorkspaceKeyGate.js\":\"eb495b98799271db\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/WorkspaceSettingsDialog.js\":\"b91d167a934be78b\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/WorkspaceSwitcher.js\":\"1d286a74fd6a8c08\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/WorkspaceSyncGate.js\":\"f12eb20a710a8cbd\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/conversion/ConversionFlow.js\":\"6a9019a400b1eefb\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/conversion/ConversionFlowHost.js\":\"59fef3f7c708b501\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/conversion/EncryptionSection.js\":\"792f7309ea6fcd91\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/conversion/attachmentPrompts.js\":\"f26d1d1bb6ef8f62\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/conversion/bundleFolderPrompts.js\":\"f55e400b4325ca2c\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/conversion/conversionFlowDeps.js\":\"521137e1e9704d7b\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/conversion/conversionFlowStore.js\":\"623112ab8e81a72b\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/conversion/flowUi.js\":\"53e308765b9ec1c1\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/conversion/useConversionRun.js\":\"924eae3da392d16a\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/keyUi.js\":\"14fa645c5c6e3f93\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/useCloseOnKeyLoss.js\":\"7739162f5401378f\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/useCloseOnServerE2ee.js\":\"0deb6902b03f0d14\",\"/knowledge-medium/pr-preview/pr-1934/src/components/workspace/workspaceUnlocked.js\":\"c735dd7cfc7c2c7b\",\"/knowledge-medium/pr-preview/pr-1934/src/context/backgroundSubtree.js\":\"0f152fec00d682a0\",\"/knowledge-medium/pr-preview/pr-1934/src/context/block.js\":\"4fcba18e5824c90e\",\"/knowledge-medium/pr-preview/pr-1934/src/context/layoutWsContext.js\":\"16e7e407fab9e426\",\"/knowledge-medium/pr-preview/pr-1934/src/context/propertyDisplay.js\":\"aae7e36f13307e29\",\"/knowledge-medium/pr-preview/pr-1934/src/context/repo.js\":\"d0dd05ce8e326606\",\"/knowledge-medium/pr-preview/pr-1934/src/data/aliasClaim.js\":\"f16a4407e0c03f84\",\"/knowledge-medium/pr-preview/pr-1934/src/data/aliasSeatNamespace.js\":\"c66826eb6f07beb5\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/blockData.js\":\"b707add074ef2343\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/blockType.js\":\"c5ddad22355956fe\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/changeScope.js\":\"4636db45c284af31\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/codecs.js\":\"76dea24da49e8018\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/derivedData.js\":\"aa20828c1c15a686\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/errors.js\":\"3c40363a5455e53b\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/events.js\":\"873d7565505c23f5\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/handle.js\":\"f325e08bf35892fd\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/index.js\":\"9a4604d1cb1c6585\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/mutator.js\":\"1a920051802c3d53\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/processor.js\":\"9df2fa85345e6595\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/propertySchema.js\":\"4f87826055c6f204\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/query.js\":\"cc001b7da5186412\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/sameTxProcessor.js\":\"7b7c78222e2a9d45\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/schema.js\":\"f325e08bf35892fd\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/tx.js\":\"f325e08bf35892fd\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/typedBlockQuery.js\":\"16c5348245b5dd4b\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/user.js\":\"a31f4e23246aa114\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/valuePresetCore.js\":\"a296e153551377dc\",\"/knowledge-medium/pr-preview/pr-1934/src/data/api/valuePresets.js\":\"21db310a6b24aa0e\",\"/knowledge-medium/pr-preview/pr-1934/src/data/attachmentCleanerIOVerb.js\":\"67bbc4b333cbb5bc\",\"/knowledge-medium/pr-preview/pr-1934/src/data/block.js\":\"3c5880c91bbe269d\",\"/knowledge-medium/pr-preview/pr-1934/src/data/blockCache.js\":\"dabbfcb67de23d87\",\"/knowledge-medium/pr-preview/pr-1934/src/data/blockId.js\":\"5f3ae035f492d434\",\"/knowledge-medium/pr-preview/pr-1934/src/data/blockLiveness.js\":\"c42f594c3ed95d5c\",\"/knowledge-medium/pr-preview/pr-1934/src/data/blockMerge.js\":\"fb75a341b97bad1d\",\"/knowledge-medium/pr-preview/pr-1934/src/data/blockSchema.js\":\"febb4d5d8b146ea0\",\"/knowledge-medium/pr-preview/pr-1934/src/data/blockTypeLookup.js\":\"4bff5cd7cd2ff29d\",\"/knowledge-medium/pr-preview/pr-1934/src/data/blockTypes.js\":\"94ca399f6444ea0d\",\"/knowledge-medium/pr-preview/pr-1934/src/data/childrenView.js\":\"299ab3a0c87618f4\",\"/knowledge-medium/pr-preview/pr-1934/src/data/clientContext.js\":\"3d92cae30ad5861a\",\"/knowledge-medium/pr-preview/pr-1934/src/data/dbFileSiblings.js\":\"4e6534a840dfe8f9\",\"/knowledge-medium/pr-preview/pr-1934/src/data/definitionSeeds.js\":\"b0cdbb18346658d4\",\"/knowledge-medium/pr-preview/pr-1934/src/data/derivedIds.js\":\"2612cb64b70ffafa\",\"/knowledge-medium/pr-preview/pr-1934/src/data/drawnSubtree.js\":\"f1e47ec3b60793b1\",\"/knowledge-medium/pr-preview/pr-1934/src/data/facetBridge.js\":\"5509e906d6c14131\",\"/knowledge-medium/pr-preview/pr-1934/src/data/facets.js\":\"e75643254975bdfb\",\"/knowledge-medium/pr-preview/pr-1934/src/data/globalState.js\":\"17b36f753fd5d776\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/aliasClaimRederiveProcessor.js\":\"fa406b9215f885bb\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/ancestorBatch.js\":\"c526b0290803f701\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/blockTypeTypeifyProcessor.js\":\"3a9b78d81b5a14d6\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/clientSchema.js\":\"53e17f5c86e6e64f\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/commitPipeline.js\":\"53e013d1ccfec609\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/devAssertions.js\":\"f845b3bf81179215\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/firstSync.js\":\"8039d7ac768c0533\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/freshInitialLoad.js\":\"7fe6e5b4e920b612\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/graphBackfillClaim.js\":\"504d96f51f44b74f\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/handleStore.js\":\"1be13c1e3531340c\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/idleMarkerJobs.js\":\"1ca17e1a3c657993\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/initialDownload.js\":\"d2eea3e907c116b4\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/initializeClientDatabase.js\":\"f03069a513cdc325\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/jsonCanonical.js\":\"b3e6e487ebed5063\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/kernelInvalidation.js\":\"f0a0a1c6d81c3c01\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/kernelProcessors.js\":\"8d2bf8c7b3d011e4\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/kernelQueries.js\":\"172f562e439895f0\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/mergeTypeMembershipProcessor.js\":\"2149d39ea05023ea\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/normalizeReferencesProcessor.js\":\"a6957cbe9c3d2dd4\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/poolInstrumentation.js\":\"d7189c6d31ec734f\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/processorRunner.js\":\"0c44d24219e395e7\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/propertyCellBackfill.js\":\"c515412574a7f2ce\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/propertyChildMint.js\":\"aa3294772ce85a8f\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/propertyChildrenProcessor.js\":\"c230d576f502075f\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/propertyDefinitionChangeProcessor.js\":\"80ade24fc81b2cee\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/propertyDefinitionSynthesis.js\":\"f98a02cd2c8a61a3\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/propertyKeyScan.js\":\"55edcbfc0f37b4ce\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/propertySchemaResolution.js\":\"050b329bd75fc0c4\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/propertyValueEdits.js\":\"a6d0b70cc979d7ca\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/raiseProtocol.js\":\"aaa26a846e6770ff\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/readBatch.js\":\"2ec6c40458f0ddc2\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/refProjection.js\":\"a9ab816d3eb65c5c\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/referenceTargetLookups.js\":\"a175cdd9c6006823\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/referenceTargetProcessor.js\":\"5fdfbaef8541b972\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/replayMerge.js\":\"86f62222d8536fec\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/sqlBinds.js\":\"b9a2d7b8b947f139\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"cdd323575db158da\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/syncObserver/arrivalProcessors.js\":\"7e927c398d7186c5\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/syncObserver/invalidate.js\":\"3f2e5a4b59ed4eb3\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/syncObserver/materialize.js\":\"20cf68be582d3095\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/syncObserver/observer.js\":\"efe3717ce279b98e\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/syncObserver/reconcile.js\":\"f56efe96e627ccce\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/timingMetrics.js\":\"1be9b4dfbfdda3ef\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/treeQueries.js\":\"b703b8c1d6b39871\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/txEngine.js\":\"d45314b30adf8aa8\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/txSnapshots.js\":\"12f92bdae57849aa\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/typedBlockQuery.js\":\"578439b92996a05f\",\"/knowledge-medium/pr-preview/pr-1934/src/data/internals/undoManager.js\":\"204901987db2bb53\",\"/knowledge-medium/pr-preview/pr-1934/src/data/invalidation.js\":\"5bc75049e8b091c8\",\"/knowledge-medium/pr-preview/pr-1934/src/data/kernelDataExtension.js\":\"bc91dacd12acd131\",\"/knowledge-medium/pr-preview/pr-1934/src/data/kernelPage.js\":\"5ed8250b330f5d5c\",\"/knowledge-medium/pr-preview/pr-1934/src/data/kernelValuePresetCores.js\":\"8aded467409b764f\",\"/knowledge-medium/pr-preview/pr-1934/src/data/localDbCorruptionSignal.js\":\"0c27cecc4db9f7f3\",\"/knowledge-medium/pr-preview/pr-1934/src/data/localDbStorage.js\":\"92817bd20b18c0a5\",\"/knowledge-medium/pr-preview/pr-1934/src/data/localDbVfs.js\":\"ab4ce213bb96e202\",\"/knowledge-medium/pr-preview/pr-1934/src/data/localSchema.js\":\"6c95ee28ace0f91d\",\"/knowledge-medium/pr-preview/pr-1934/src/data/maintenance.js\":\"23e278078c7a0ade\",\"/knowledge-medium/pr-preview/pr-1934/src/data/mergeProperties.js\":\"653d581dedb0fa01\",\"/knowledge-medium/pr-preview/pr-1934/src/data/metricsConsoleHook.js\":\"ad0758e4e55cde09\",\"/knowledge-medium/pr-preview/pr-1934/src/data/migrationsPage.js\":\"b33ac1b40f700291\",\"/knowledge-medium/pr-preview/pr-1934/src/data/mutators.js\":\"ef34e43e2f80a1bd\",\"/knowledge-medium/pr-preview/pr-1934/src/data/orderKey.js\":\"7d34c1b48dc2ae34\",\"/knowledge-medium/pr-preview/pr-1934/src/data/orderKeyPlacement.js\":\"adbed6c40593aea6\",\"/knowledge-medium/pr-preview/pr-1934/src/data/outlineSurface.js\":\"f58de0bd34c94d41\",\"/knowledge-medium/pr-preview/pr-1934/src/data/pendingEditorContent.js\":\"0f1aac0451b5633f\",\"/knowledge-medium/pr-preview/pr-1934/src/data/pendingUploadsSql.js\":\"3a1af76e40be040b\",\"/knowledge-medium/pr-preview/pr-1934/src/data/pluginStateExtensions.js\":\"8cd9b6e3a847c12c\",\"/knowledge-medium/pr-preview/pr-1934/src/data/powerSyncLogger.js\":\"3a033be00dedb87e\",\"/knowledge-medium/pr-preview/pr-1934/src/data/projectorRuntime.js\":\"a03c54a083fd5732\",\"/knowledge-medium/pr-preview/pr-1934/src/data/properties.js\":\"cf3cc22ac3daecc4\",\"/knowledge-medium/pr-preview/pr-1934/src/data/propertiesPage.js\":\"13ca575349138b26\",\"/knowledge-medium/pr-preview/pr-1934/src/data/propertyChildren.js\":\"e1561d19af6f54fc\",\"/knowledge-medium/pr-preview/pr-1934/src/data/propertyDefinitionFanout.js\":\"47617ac8014971a6\",\"/knowledge-medium/pr-preview/pr-1934/src/data/propertyDefinitionMetadata.js\":\"153c54547ef4d6da\",\"/knowledge-medium/pr-preview/pr-1934/src/data/propertyDefinitionRegistry.js\":\"63d289707d7fc4ec\",\"/knowledge-medium/pr-preview/pr-1934/src/data/propertyDisplayMode.js\":\"fe2264072f516bb5\",\"/knowledge-medium/pr-preview/pr-1934/src/data/propertyRowCreation.js\":\"cca3e5219f493ae0\",\"/knowledge-medium/pr-preview/pr-1934/src/data/propertySchemaCreation.js\":\"0c6573bcfa79c542\",\"/knowledge-medium/pr-preview/pr-1934/src/data/propertySeeds.js\":\"4c50590a23c20463\",\"/knowledge-medium/pr-preview/pr-1934/src/data/recentsPage.js\":\"f42afe52617205fc\",\"/knowledge-medium/pr-preview/pr-1934/src/data/refTargetComparableProperty.js\":\"0ec5854ef62e711b\",\"/knowledge-medium/pr-preview/pr-1934/src/data/referenceBlock.js\":\"cdb3bab9c6ff950f\",\"/knowledge-medium/pr-preview/pr-1934/src/data/rejectedUploads.js\":\"61c0355adb9c6115\",\"/knowledge-medium/pr-preview/pr-1934/src/data/releasePowerSyncConnection.js\":\"9297b9acd5828157\",\"/knowledge-medium/pr-preview/pr-1934/src/data/repo.js\":\"5f6ffc986b894898\",\"/knowledge-medium/pr-preview/pr-1934/src/data/repoProvider.js\":\"dda19c4f4b47cd35\",\"/knowledge-medium/pr-preview/pr-1934/src/data/rowProperty.js\":\"48129dca31185134\",\"/knowledge-medium/pr-preview/pr-1934/src/data/searchFilter.js\":\"71b4cbd91a2d038b\",\"/knowledge-medium/pr-preview/pr-1934/src/data/seedIdentityLedger.js\":\"385a899f28825b08\",\"/knowledge-medium/pr-preview/pr-1934/src/data/stateBlocks.js\":\"5e7032a8d0ff52d8\",\"/knowledge-medium/pr-preview/pr-1934/src/data/structuralEditPolicy.js\":\"9cb6ea453d8f1498\",\"/knowledge-medium/pr-preview/pr-1934/src/data/structuralInsert.js\":\"322b3b6ceb66f02b\",\"/knowledge-medium/pr-preview/pr-1934/src/data/subtreeDelete.js\":\"d08e86a2e3017b15\",\"/knowledge-medium/pr-preview/pr-1934/src/data/syncStreamLock.js\":\"f9748ebc51a5c178\",\"/knowledge-medium/pr-preview/pr-1934/src/data/syncedTableSqlRecognizer.js\":\"88498895f7e7160a\",\"/knowledge-medium/pr-preview/pr-1934/src/data/syncedTableWriteGuard.js\":\"cc1db94da15aa3b9\",\"/knowledge-medium/pr-preview/pr-1934/src/data/targets.js\":\"cfb0034d80a92871\",\"/knowledge-medium/pr-preview/pr-1934/src/data/typeColors.js\":\"379568599c8fe391\",\"/knowledge-medium/pr-preview/pr-1934/src/data/typeDefinitionMetadata.js\":\"38ed87bd4347af35\",\"/knowledge-medium/pr-preview/pr-1934/src/data/typeDefinitionRegistry.js\":\"fe8ef8722a01141a\",\"/knowledge-medium/pr-preview/pr-1934/src/data/typeExtraction.js\":\"0f204598c7e7c561\",\"/knowledge-medium/pr-preview/pr-1934/src/data/typeInitialValues.js\":\"31e222096cbb56ae\",\"/knowledge-medium/pr-preview/pr-1934/src/data/typePropertyGroups.js\":\"7c08eb11f08585d2\",\"/knowledge-medium/pr-preview/pr-1934/src/data/typeSeeds.js\":\"62c4bf4c722969a4\",\"/knowledge-medium/pr-preview/pr-1934/src/data/typeTagger.js\":\"5d4ed23903f40718\",\"/knowledge-medium/pr-preview/pr-1934/src/data/typedRecords.js\":\"b6ee748e062aa785\",\"/knowledge-medium/pr-preview/pr-1934/src/data/typesPage.js\":\"dfc101872d1c3d68\",\"/knowledge-medium/pr-preview/pr-1934/src/data/userPrefs.js\":\"d39ebc4186c43ec6\",\"/knowledge-medium/pr-preview/pr-1934/src/data/userSchemasService.js\":\"31a7f7eeb0945c1b\",\"/knowledge-medium/pr-preview/pr-1934/src/data/userTypesService.js\":\"9de7ca0fbd1b39c8\",\"/knowledge-medium/pr-preview/pr-1934/src/data/valuePresetRegistry.js\":\"864f991be0fee001\",\"/knowledge-medium/pr-preview/pr-1934/src/data/visibleChildren.js\":\"4b27f491be1d49d6\",\"/knowledge-medium/pr-preview/pr-1934/src/data/workspaceConversion.js\":\"ddff1e9727da36c4\",\"/knowledge-medium/pr-preview/pr-1934/src/data/workspaceFirstSync.js\":\"0dea8807338ce319\",\"/knowledge-medium/pr-preview/pr-1934/src/data/workspaceIdNamespace.js\":\"0f5d19f9e38fff75\",\"/knowledge-medium/pr-preview/pr-1934/src/data/workspaceSchema.js\":\"71c1885b3726be73\",\"/knowledge-medium/pr-preview/pr-1934/src/data/workspaces.js\":\"7347f94af0d92c9b\",\"/knowledge-medium/pr-preview/pr-1934/src/data/writeAheadLog.js\":\"a4fe9e35f75c00b2\",\"/knowledge-medium/pr-preview/pr-1934/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1934/src/editor/BlockPasteShellDecorator.js\":\"60c0dc685f457cce\",\"/knowledge-medium/pr-preview/pr-1934/src/editor/atTrigger.js\":\"4f444353c4a88616\",\"/knowledge-medium/pr-preview/pr-1934/src/editor/autocomplete.js\":\"64a974a5b55ab374\",\"/knowledge-medium/pr-preview/pr-1934/src/editor/codeMirrorExtensions.js\":\"482bc57e826fc440\",\"/knowledge-medium/pr-preview/pr-1934/src/editor/contentFlush.js\":\"83b8fd7ea47acd11\",\"/knowledge-medium/pr-preview/pr-1934/src/editor/defaultInteractions.js\":\"23451876756ef6b7\",\"/knowledge-medium/pr-preview/pr-1934/src/editor/editSettleSignal.js\":\"5fc0d363dc70f13d\",\"/knowledge-medium/pr-preview/pr-1934/src/editor/insertImage.js\":\"bc0fe6ab5b594e54\",\"/knowledge-medium/pr-preview/pr-1934/src/editor/referenceCompletionRange.js\":\"73314dba9d87a4cc\",\"/knowledge-medium/pr-preview/pr-1934/src/editor/referenceTargetTypes.js\":\"562b69550b9ac6ee\",\"/knowledge-medium/pr-preview/pr-1934/src/editor/syntaxContext.js\":\"9af21aed44365ed6\",\"/knowledge-medium/pr-preview/pr-1934/src/editor/triggerMatch.js\":\"026a2314e4f18087\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/AppRuntimeProvider.js\":\"4a0af6e8c48bc7a7\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/BlockFocusShellDecorator.js\":\"87180695643bf45c\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/ExtensionRenderBoundary.js\":\"e8ba4cbc2b8107ce\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/PanelContentRecovery.js\":\"2e3c15f20225ed7d\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/apiCatalog.js\":\"3e1542761bb7aad2\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/appRuntimeController.js\":\"ab54615caa383e1d\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/approveExtensionHere.js\":\"1a518d8a976902d9\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/armedCutAppMount.js\":\"c057c696f6894760\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/batchableKeyedStore.js\":\"d36e502e0c0f7583\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/blockInteraction.js\":\"880f25729aed0090\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/blockSelectionAction.js\":\"013407fd09ef7d9f\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/buildApprovalRecord.js\":\"dc474899d9082a4d\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/compileExtensionModule.js\":\"447b388295944c39\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/compiledModuleCache.js\":\"ef390d2bac33c62a\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/continuousGestures.js\":\"debc70a9df9438f0\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/core.js\":\"764d62b3a243f9f0\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/defaultRenderers.js\":\"8d49c270579a7492\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/definitionFanoutAppMount.js\":\"7fc3b1d5f3440619\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/dialogAppMount.js\":\"82e8ae30d46981d6\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/dynamicExtensionSeeds.js\":\"260d04334ddfc4ce\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/dynamicExtensions.js\":\"388dd35e4dd1c25d\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/exampleExtensions.js\":\"d901e3d9ee690224\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/extensionApprovalStatus.js\":\"9c00580b59ab0a3b\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/extensionImportPolicy.js\":\"a8d40f9fe8438f9d\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/extensionLoadErrorToast.js\":\"c40cb90b3e13675a\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/extensionLoadErrors.js\":\"176b9a1e44cf8a37\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/extensionLookup.js\":\"9d2e0d037f3ded75\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/extensionToggles.js\":\"5a0e9ae01479aac8\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/extensionUtilitiesCss.js\":\"df59c3ee12543a8c\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/kernelPageDeletionGuard.js\":\"81dc76ad98c34386\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/liveRuntime.js\":\"e4c7fa32bac07fea\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/normalizeExtensionSource.js\":\"0902f8a0750eae83\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/openExtensionsSettings.js\":\"a9a4ef8c5f8b4bbd\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/overridesCache.js\":\"2dccaf5ff8aeee39\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/pluginIds.js\":\"e894151d4531b2dd\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/processorRejectionToast.js\":\"18993af5e5a76993\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/runtimeActions.js\":\"7b2ed1a607f98253\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/runtimeContext.js\":\"1a7b8bfd1d03d9cc\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/staticAppExtensions.js\":\"60739c11a8dde7f8\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/staticDataExtensions.js\":\"e15cd77e404abfac\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/toastAppMount.js\":\"1960328bb31d31b5\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/transpileExtension.js\":\"c7bccdd8bc2a8488\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/useOverrides.js\":\"652438f267a7e841\",\"/knowledge-medium/pr-preview/pr-1934/src/extensions/useShortcutSurfaceActivations.js\":\"d700c5354d308f47\",\"/knowledge-medium/pr-preview/pr-1934/src/facets/discoverToggleTree.js\":\"c8c6a3a6f71bfc36\",\"/knowledge-medium/pr-preview/pr-1934/src/facets/facet.js\":\"a9e8ed7ef0acb47e\",\"/knowledge-medium/pr-preview/pr-1934/src/facets/resolveAppRuntime.js\":\"3d5e7a396c8c5e31\",\"/knowledge-medium/pr-preview/pr-1934/src/facets/runtimeEvents.js\":\"054ab66b55e02c43\",\"/knowledge-medium/pr-preview/pr-1934/src/facets/togglable.js\":\"d87f8a06a35303b5\",\"/knowledge-medium/pr-preview/pr-1934/src/facets/variantFacet.js\":\"46d7c3b715e117ea\",\"/knowledge-medium/pr-preview/pr-1934/src/facets/verbFacet.js\":\"953a48a68d702382\",\"/knowledge-medium/pr-preview/pr-1934/src/hooks/block.js\":\"b81045622337737c\",\"/knowledge-medium/pr-preview/pr-1934/src/hooks/focusedChild.js\":\"7234163287a6bd7b\",\"/knowledge-medium/pr-preview/pr-1934/src/hooks/propertySchemas.js\":\"d5601c010615813c\",\"/knowledge-medium/pr-preview/pr-1934/src/hooks/typeRegistry.js\":\"4ecd1740c4fd2b54\",\"/knowledge-medium/pr-preview/pr-1934/src/hooks/useAncestorCrumbs.js\":\"2b9b2a2651b13bca\",\"/knowledge-medium/pr-preview/pr-1934/src/hooks/useAutocompleteListbox.js\":\"fe0d6d9047b1fbe4\",\"/knowledge-medium/pr-preview/pr-1934/src/hooks/useDebouncedSearch.js\":\"13591b80508576a8\",\"/knowledge-medium/pr-preview/pr-1934/src/hooks/useDebouncedValue.js\":\"4d50a580c2d2957c\",\"/knowledge-medium/pr-preview/pr-1934/src/hooks/useFacetValue.js\":\"887971bab3eb5e84\",\"/knowledge-medium/pr-preview/pr-1934/src/hooks/useIsFocalRender.js\":\"21ac309eb79fcc6d\",\"/knowledge-medium/pr-preview/pr-1934/src/hooks/useIsReadOnly.js\":\"74aa4ee9abbf6b58\",\"/knowledge-medium/pr-preview/pr-1934/src/hooks/useMaterializeBacklog.js\":\"5a1937bf9b978b06\",\"/knowledge-medium/pr-preview/pr-1934/src/hooks/useMinuteClock.js\":\"e65c93875fc8d6b1\",\"/knowledge-medium/pr-preview/pr-1934/src/hooks/usePanelLayoutProjection.js\":\"1fb043df79820042\",\"/knowledge-medium/pr-preview/pr-1934/src/hooks/usePendingInvitations.js\":\"63a4a6b49b3ac4c6\",\"/knowledge-medium/pr-preview/pr-1934/src/hooks/useRendererRegistry.js\":\"7009c87c7f51a341\",\"/knowledge-medium/pr-preview/pr-1934/src/hooks/useRetainedFieldRows.js\":\"59dbc252424a8490\",\"/knowledge-medium/pr-preview/pr-1934/src/hooks/useWorkspaces.js\":\"66cdb7f32ff8dc3a\",\"/knowledge-medium/pr-preview/pr-1934/src/lib/utils.js\":\"aef216fb994283bc\",\"/knowledge-medium/pr-preview/pr-1934/src/main.js\":\"da7dde61d1d320ff\",\"/knowledge-medium/pr-preview/pr-1934/src/markdown/MarkdownImage.js\":\"851d4619c176a6a0\",\"/knowledge-medium/pr-preview/pr-1934/src/markdown/blockSeparators.js\":\"02f295203f7d9f97\",\"/knowledge-medium/pr-preview/pr-1934/src/markdown/context.js\":\"6b45bddc2e796ba1\",\"/knowledge-medium/pr-preview/pr-1934/src/markdown/defaultMarkdownExtension.js\":\"982104369b317684\",\"/knowledge-medium/pr-preview/pr-1934/src/markdown/extensions.js\":\"714943d7c1c6e63f\",\"/knowledge-medium/pr-preview/pr-1934/src/markdown/renderMarkdownHtml.js\":\"65065d6255383c69\",\"/knowledge-medium/pr-preview/pr-1934/src/minimal-editor.js\":\"99f4292c758f91fb\",\"/knowledge-medium/pr-preview/pr-1934/src/paste/armedCut.js\":\"6cb617a4bb4d856a\",\"/knowledge-medium/pr-preview/pr-1934/src/paste/captureMediaVerb.js\":\"4477bad17b352b9f\",\"/knowledge-medium/pr-preview/pr-1934/src/paste/clipboard.js\":\"0102068120261276\",\"/knowledge-medium/pr-preview/pr-1934/src/paste/decision.js\":\"97b1c920b0ef17c4\",\"/knowledge-medium/pr-preview/pr-1934/src/paste/operations.js\":\"ce0dec3a9390eba7\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/account-header/AccountHeaderItem.js\":\"1f41b55daeb64629\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/account-header/index.js\":\"b02881aa5879f97d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"a1c51a1ffea404b2\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-dispatch-companion/askAgent.js\":\"b7caad555cbca0d8\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-dispatch-companion/askedStore.js\":\"a675d60e412496f6\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"d49dc592314d9040\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-dispatch-companion/chipState.js\":\"d87798c649fb3b9e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-dispatch-companion/dataExtension.js\":\"54578d7a04479224\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-dispatch-companion/index.js\":\"82c31d470daa9353\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"e420372668b27a22\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-dispatch-companion/retryAgent.js\":\"53698b555e22fcbd\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-dispatch-companion/schema.js\":\"cfb09a20fdad9f2a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/AgentTokensDialog.js\":\"5a56f510fcd71882\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/BridgePairingDialog.js\":\"679b118cd17b1d0c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/addMedia.js\":\"25ec7551f2ee3b31\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/agentViews/backlinks.js\":\"4a5b7f0f09fee822\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/agentViews/block.js\":\"6682162829bcff7e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/agentViews/context.js\":\"2b405bd8e5a2421a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/agentViews/displayIds.js\":\"3d5af6fc7dc0c818\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/agentViews/index.js\":\"048117d0354553e9\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/agentViews/outline.js\":\"80747309c705d50e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/agentViews/properties.js\":\"944ad9f7b6e98118\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/agentViews/refs.js\":\"401280a9b5c2395a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"bcbe04ec2039bbd6\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/agentViews/search.js\":\"9588d2d03c78803e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/agentViews/shared.js\":\"322bfa1147fd0639\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"39240d57d2b39232\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/agentViews/text.js\":\"e14a7b32482f7d63\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/agentWrites.js\":\"b7e038d5288265cf\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/authoringCatalog.js\":\"6200b085ea8ba20c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/blockRefTargets.js\":\"76b132c70af3e5ea\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/bridge.js\":\"49d230944c746c34\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/bridgeLoop.js\":\"890a70e229a11bc1\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/changeHistory.js\":\"8adef9c4540ff243\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/commands.js\":\"e604a0157faed3ea\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/commentsCommands.js\":\"f1e23112c74107c9\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/dataExtension.js\":\"23ab2d4c5e3e708e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/dataModelGuide.js\":\"49769120d0064c1e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/dayPropertyInputs.js\":\"ec6bf39110a025f3\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/describeRuntime.js\":\"5962b53932b4f560\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/extensionLint.js\":\"c12add63cb046caf\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/grainAudit.js\":\"d9f72d7c67aca30e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/healthCommand.js\":\"530f7d2214cd865a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/index.js\":\"f2c55f28a8170e95\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/presetIdentity.js\":\"6a20305ea24e1958\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"3fc0683b70041f1b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/readMedia.js\":\"021a9e2582a92e1f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/schema.js\":\"9ac43460eaf42404\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/serialization.js\":\"b5beaadcba6bbd96\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/targets.js\":\"c43d6d56b9605d67\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/tokens.js\":\"d28f55a540c8e042\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/watchEvents.js\":\"a6a19f013231b517\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/workspaceGuard.js\":\"97703e9d5ab8afc7\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/agent-runtime/writeCommands.js\":\"9e305f10e97f3550\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/alias/AliasCollisionToast.js\":\"21a3a38bf849bc35\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/alias/DuplicateNameBanner.js\":\"dbacfd992481da55\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/alias/collisionMerge.js\":\"39b567db6e28e01f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/alias/dataExtension.js\":\"6c97d78752f2a016\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/alias/index.js\":\"e5230e167ca5c818\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/alias/mergeCollisionAction.js\":\"e3be7033361549aa\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/alias/pageStyling.js\":\"e43f5530e5444dfa\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/alias/rejectionToast.js\":\"a7eed0a174f0998e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/alias/syncProcessor.js\":\"5d6e97b2379e7b86\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/actions.js\":\"d5a03bdc092a0255\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/addComment.js\":\"a86ad731bec98b1d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/anchor.js\":\"39e956c067cbeeef\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/anchorState.js\":\"f18e6c8372878806\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/commentCard.js\":\"c5cc57184b2a0278\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/commentLinks.js\":\"8a5d07d8ab110aa4\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/commentMoveActions.js\":\"07b53a94eaf58a6f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/commentTargetPicker.js\":\"02ae3816ebd838ec\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/confirmThreadDeletion.js\":\"2f7a4299ae6097bd\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/container.js\":\"e62fd119588ba01d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/dataExtension.js\":\"3058cfe81df81e29\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/deleteComment.js\":\"1413166b643ff652\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/highlights.js\":\"31f91442a65f0104\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/index.js\":\"e39799dbe80a1f37\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/linkedCommentsPill.js\":\"1d66b3c2f6e9dde9\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/margin.js\":\"eeda8ae1fbaa6fdd\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/marginAnchorLinks.js\":\"f9f437f3134e9249\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/marginSchema.js\":\"6395b1e119136644\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/newComment.js\":\"d13baf9387868c3a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/placement.js\":\"00688d7029020667\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/queries.js\":\"6ce61738e2a02918\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/quotePosition.js\":\"4ccd29c49a1fda9b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/quotedIn.js\":\"9e75d97518b2a042\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/quotedRange.js\":\"8dfc3234dd9e7101\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/rangeRefs.js\":\"aeea3d18806f7aaa\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/readHighlights.js\":\"1685c7068971e772\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/readSelection.js\":\"0d2e0e481c3a8c68\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/readSelectionUi.js\":\"94eaaab20c15f910\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/reanchor.js\":\"ade51159203a4538\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/schema.js\":\"b16c28f7019a47ab\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/scope.js\":\"8356d4a7586e1fd3\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/scopeThreads.js\":\"756ef2a266907094\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/splitRetarget.js\":\"a8c2db748758050a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/suggestionCard.js\":\"76760aa054cc5c09\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/suggestions.js\":\"51cae0d34b3a6c1d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/summaries.js\":\"5dd019d6af1be52c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/summaryBatch.js\":\"1c320be5f2dcdd09\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/surface.js\":\"1c6adfb5e114f98d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/threadNavigation.js\":\"4771ea59d691d8b7\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/threads.js\":\"c13ceb35f99ed3f1\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/ui.js\":\"1e49b493e3361821\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/annotations/uiStore.js\":\"b96f7aa4470cdbfd\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/app-intents/appIntents.js\":\"275c42a28050ac24\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/app-intents/index.js\":\"b42543453df82429\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/app-update-prompt/index.js\":\"06f14c9b75b34508\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/app-update-prompt/status.js\":\"87066af6c69b9297\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"0f154bee1eb66ef3\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/MediaBlockRenderer.js\":\"1c83a0ee3709a754\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/MediaDownLaneReplicator.js\":\"7eb60bd8073e025e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/MediaUploadReconciler.js\":\"4ffd0817457c7ec5\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/assetDownLane.js\":\"68019218a98aedcf\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/assetResolver.js\":\"2640f6a9c0af9e7c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/assetUpload.js\":\"d954c02b853df76d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/attachmentCleanerIO.js\":\"609b0b33394fe05c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/audit/supabaseAuditIO.js\":\"a2b8b8233bdfbee4\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/blobStore.js\":\"e8b24acb224129bc\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/browserMedia.js\":\"2534d9e9f945d3c4\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/byteStore.js\":\"d91db9b85e00e527\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/cleanerIO.js\":\"543628ebefe58214\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/cleanupAttachments.js\":\"5655a4835620e2a9\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/dataExtension.js\":\"73078cc4d78d5b87\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/downLane.js\":\"0e36af120b9aa694\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/index.js\":\"600fa0542606428d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/insertImageContribution.js\":\"47ea6c0e2bc0ae25\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/laneArming.js\":\"1a44eea79e4404da\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/laneLock.js\":\"f6de367faac54de6\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/mediaBlock.js\":\"bbe9c8297516fda2\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/mediaCapture.js\":\"a29cf928eef5c1f0\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/mediaLanes.js\":\"6bf4618c9af6c55f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/mediaViewers.js\":\"cc6fe7a553f1c7dc\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/mediaViewersFacet.js\":\"8551247e0395bed8\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/pasteCapture.js\":\"d9967241d9317be6\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/resolver.js\":\"ac34f8bdff63d7c5\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/retryUploadsAction.js\":\"13cb3db1215270c3\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/storagePaths.js\":\"f3782a0d46c90557\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/uploadDrain.js\":\"33b1dcbdbfa53de9\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/uploadLaneStatus.js\":\"67aaea23981702e6\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/uploadReconcile.js\":\"80e55d48ce88d90e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/uploadRecovery.js\":\"17d4eb35c9b56c96\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/uploadStore.js\":\"31b291bcb1b7379f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/attachments/useAssetObjectUrl.js\":\"4abf446a4e82d492\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"4382db3f9c30d0bc\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks-view/BacklinksViewSection.js\":\"f9ecc19b6a067401\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks-view/facet.js\":\"8b6a98fbfb2ae4aa\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks-view/index.js\":\"eb28b79272f50540\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks-view/prop.js\":\"c0929a3a96ac4f57\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/BacklinkFilters.js\":\"f529e8c39c932d79\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"827a8605658ef469\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/BlockEntry.js\":\"1f5301601e51dfee\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/LinkedReferences.js\":\"a27bf1f3316097b5\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"017b865ece92abcd\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/dailyNoteDefaults.js\":\"f6db2f40b6f98a85\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/dataExtension.js\":\"85b0d67191f5d30a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/edgeExclusions.js\":\"e8e06dac021fd591\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/filterProperty.js\":\"21e4792ea67af2aa\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/index.js\":\"784ac1a22644b3f5\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"77f3382fe7eb5df3\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/inline-counts/applies.js\":\"fb3f4c43e00d77d3\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/inline-counts/countQuery.js\":\"62974e6a4ab7f06b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/inline-counts/expansionStore.js\":\"36a0abe54221fc83\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/inline-counts/index.js\":\"fb5aaceee62bdd41\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"1a006ae58afff0e1\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/presentationInvalidation.js\":\"fbe12e729191e36c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/propertyEditorOverride.js\":\"b1661486762d9e2e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/propertyFilter.js\":\"c95307e282f3317d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/query.js\":\"506f8954759ac3b4\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/resolveFilter.js\":\"76506a2289e6d9d2\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/sourceBatch.js\":\"670b6558779d21ad\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/sources.js\":\"7f02be0bab0b1671\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/useBacklinks.js\":\"6e0195bff689f72f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"201b64623d8fcbac\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/birthday/BirthdayCelebration.js\":\"7d96de9f1bbe78e3\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/birthday/BirthdayOverlay.js\":\"e1f868f2eebd6d63\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/birthday/gate.js\":\"f5030be074bf5e54\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/birthday/index.js\":\"ec114ced0df38f43\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/birthday/wolfTheme.js\":\"4c0540dcd18a3e27\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/block-drag/BlockDragLayer.js\":\"c1dcfb293bd6447a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/block-drag/dragController.js\":\"318beaa3285d83a2\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/block-drag/dropTarget.js\":\"739e785cd03333d9\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/block-drag/index.js\":\"d04ddee96bee2c80\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/block-drag/projection.js\":\"8e3d0da908b9a9a4\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/block-info/BlockMetaCard.js\":\"ce5752e21208c711\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/block-info/index.js\":\"502ddbe1f1ee7beb\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/block-tagging/AddTagDialog.js\":\"e3c9d4a87b606405\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"df6056dcbb3dab47\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/block-tagging/TagNameIssueHint.js\":\"ec75aa87acdf37f7\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/block-tagging/addTagAction.js\":\"84896a166e822bac\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/block-tagging/appendTag.js\":\"bbd9b83c1547af7e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/block-tagging/config.js\":\"740df576402682bd\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/block-tagging/dataExtension.js\":\"a373eadfeb62c3f8\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/block-tagging/index.js\":\"8ba41ba65cc24fae\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/block-tagging/propertyEditorOverride.js\":\"bdaf41d4e230ed40\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/breadcrumbs/BreadcrumbList.js\":\"2d0ba7b9863d1810\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"8b425018d089928c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/breadcrumbs/Breadcrumbs.js\":\"c1870b71097bc350\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"a6b61bc10c646f2a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"4f9c8f8f7e861cae\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/breadcrumbs/index.js\":\"572b47b36333bb8e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"40fb706afdb05412\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/character-counter/CharacterCountItem.js\":\"b4389e8e639b83cc\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/character-counter/ProfilePropertyEditor.js\":\"b6ee7b20d9967c48\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/character-counter/actions.js\":\"dd08f024099ce2c0\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/character-counter/blockType.js\":\"7108c047bbed3dea\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/character-counter/charCount.js\":\"cec6927780905662\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/character-counter/dataExtension.js\":\"12b3c0f6a5547529\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/character-counter/index.js\":\"ea54b22298f201fe\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/character-counter/profiles.js\":\"027f3252422d1643\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/character-counter/properties.js\":\"7e07712e9de8639f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/character-counter/subtree.js\":\"4e42d045a53c5519\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/character-counter/textCounts.js\":\"7f2cec8f6d8fe2eb\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/colemak-keybindings/index.js\":\"0f11508062d13b63\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/command-palette/CommandPalette.js\":\"91121d45ed4f7c7f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/command-palette/HeaderItem.js\":\"1f6fa50ebe2c591c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/command-palette/context.js\":\"66ce504a52a70ab5\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/command-palette/index.js\":\"cde4cfbaea8bee9b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/command-palette/selection.js\":\"f2693cc380008c4f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/command-palette/toggleStore.js\":\"66df0fbce3f238d3\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/command-palette/useCommandPaletteActions.js\":\"000612387a6f2c5a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/contributors/ContributorBadges.js\":\"95206d7c5ae472a9\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/contributors/ProfilePicture.js\":\"861c369349d92412\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/contributors/author.js\":\"c8901d46b513fa3e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/contributors/codeMirrorExtensions.js\":\"61789c25fd319043\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/contributors/dataExtension.js\":\"049712ee7e9c1dc5\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/contributors/index.js\":\"c6a6a7e9e6df9882\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/contributors/mentionAutocomplete.js\":\"c1744c8daf8d41de\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/contributors/processor.js\":\"1018400949a4a31f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/contributors/profiles.js\":\"d989d1cecdfae3fe\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/contributors/queries.js\":\"5437dd51a9794e9f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/contributors/schema.js\":\"71901d67a1116f93\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/contributors/useCommentAuthor.js\":\"86fd6de2b49b6191\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"dd53d0dcf278843e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/cursor-follows-scroll/followOrigin.js\":\"066a1cf3b0c0747a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/cursor-follows-scroll/index.js\":\"1e3ad9af6b591065\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"39fedba13a57b6fa\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"bea288277d06756f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/CalendarGrid.js\":\"48a037b76eaa4b03\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/DailyNotePicker.js\":\"a63e4bad3317e2c9\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"4ff191b8d85948c7\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/DateNavDecorator.js\":\"6d7f168ff7da8d89\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/DateScrubOverlay.js\":\"66ee4e8564163d90\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/DayPropertyControl.js\":\"050aeeda15abe39d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/DayValueReferenceControl.js\":\"005c4c24e947269e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/HeaderItem.js\":\"fb71424c62895de2\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/ReschedulePicker.js\":\"e4339e8f9e9bf160\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/SpreadDatesDialog.js\":\"6be8868d77f58936\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/actions.js\":\"1d3cca55a69a658e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/blockDateAdapter.js\":\"320b404e70537542\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/calendar.js\":\"ce777dd7d227b53a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/dailyNotes.js\":\"0e345fcd62a219c2\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/dataExtension.js\":\"d32bbab972af3872\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/dateScrubActions.js\":\"18d01faf416daf5a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/dateScrubGesture.js\":\"005cc1ceb401e6cb\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/dateScrubGestureActions.js\":\"edec1540d9dfb2e5\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/dateScrubRecognizer.js\":\"3206334f2ef7dc27\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/dayProperty.js\":\"826b86db61623f38\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"a1a7535363b01d51\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/deletionGuard.js\":\"062e69ffad164ba5\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/dueQuery.js\":\"9cd13213c863aff6\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/index.js\":\"5f6980a4b27c9ec0\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/landing.js\":\"9fa487ef7339d56c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/localSchema.js\":\"fd401ff998688071\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/referenceDateAdapter.js\":\"2cd68b94f2f583dc\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/rescheduleAction.js\":\"664deb56d6014334\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/schema.js\":\"bff305c921132d17\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/spreadBlockDates.js\":\"62ab6fbbd0127d67\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/spreadDatesAction.js\":\"aaf4ba714fdfabe3\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/today.js\":\"c11b1d5204f222a4\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"bb6f79c2c94bab8b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"5c4704f0933fbd49\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/data-integrity/audit.js\":\"c60db23103fa7e02\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/data-integrity/auditAction.js\":\"a36cbef85d3c6660\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/data-integrity/auditRanges.js\":\"4357c63af5e5a8f1\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/data-integrity/diagnosticsSource.js\":\"1e3de6fec8cda827\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/data-integrity/divergenceScan.js\":\"711aabcd705f00f8\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/data-integrity/index.js\":\"684cab7b67e08717\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/data-integrity/propertyChildrenChecks.js\":\"6eb9efd58eb26c7c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/data-integrity/referencesMirror.js\":\"9dfa7cee70ff3889\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/data-integrity/rowJson.js\":\"471c61a69e46c84d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/data-integrity/schedule.js\":\"b9f2f8382f483087\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/data-integrity/store.js\":\"362ddda6a9ff5018\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/db-maintenance/action.js\":\"e6be168cec9b4634\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/db-maintenance/index.js\":\"9cbef1ae36900eff\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/db-maintenance/plugin.js\":\"770f6b36bc1adb3c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"7e983ef1d943a905\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/db-mirror/actions.js\":\"9d11831a7425691a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/db-mirror/changeMarker.js\":\"b1194ed60a2baffa\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/db-mirror/diagnostics.js\":\"101293ab97333d53\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/db-mirror/fileSystemAccess.js\":\"d3be00e0397e9037\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/db-mirror/filenames.js\":\"0cae7b2adb67f0fe\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/db-mirror/index.js\":\"170fc5c2a1fef50d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/db-mirror/mirror.js\":\"3c4969e6a37949c7\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/db-mirror/runLock.js\":\"3c100b834b40379a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/db-mirror/runtimeHealth.js\":\"1937c1f9e741c895\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/db-mirror/schedule.js\":\"7ddb069c4d08d8c8\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/db-mirror/store.js\":\"46f554afeb446b55\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/default-themes/index.js\":\"390d04ca788d8ec0\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/default-themes/themes.js\":\"b2d055e1301492ff\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/diagnostics/facet.js\":\"1de0cca640555981\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/diagnostics/useDiagnostics.js\":\"7955e0ba4b25ecff\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/extension-prompts/dismissals.js\":\"0f17740be96d5cad\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/extension-prompts/index.js\":\"1f7cb21d22f715aa\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/extension-prompts/status.js\":\"f01f029e501c5058\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/extension-prompts/store.js\":\"31129cfc6a95190f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"25d85baddda63575\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/extensions-settings/ExtensionsSettings.js\":\"b54611b29478b398\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/extensions-settings/actions.js\":\"50e84530f2469a17\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/extensions-settings/config.js\":\"c0dbb28813395d18\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/extensions-settings/dataExtension.js\":\"4d95241be7697521\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/extensions-settings/effect.js\":\"840ca2e67d9c5372\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/extensions-settings/index.js\":\"d3a7d062928a5511\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/extensions-settings/propertyEditorOverride.js\":\"94a3c8182a6a2fc6\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/extensions-settings/useToggleTree.js\":\"8d0921a42d1c41af\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/extract-type/ExtractTypeDialog.js\":\"7a00a7b9f68e3bb2\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"451707ea3eec70f7\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/extract-type/PropertyShapePicker.js\":\"8ec3bdb0c60f632e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/extract-type/action.js\":\"0ecb4f5cd080a132\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/extract-type/index.js\":\"d8351dfaaa6874a9\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/find-replace/FindReplaceDialog.js\":\"7b473dca9578f6f2\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/find-replace/HeaderItem.js\":\"b424cd89067500cd\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/find-replace/dataExtension.js\":\"50dfcb88d103a615\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/find-replace/index.js\":\"3cd681ed7b508e77\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/find-replace/search.js\":\"4fd7e79395cd9097\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/find-replace/toggleStore.js\":\"4dbc52c8f2c5a9f7\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/LocationPropertyEditor.js\":\"040f24e07bd86564\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/MapView.js\":\"446bf508124fe6ee\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/blockTypes.js\":\"f378e9ec151c11ff\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/codeMirrorExtensions.js\":\"595f2009d0d735e7\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/createOrFindPlace.js\":\"b85dc14405452d7a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/currentLocation.js\":\"d12bf4af4c11f565\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/dataExtension.js\":\"22934de0389e3b85\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/geoContentDecorator.js\":\"2af91e85097114c8\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/googlePlacesClient.js\":\"74213c3f34e7a5ec\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/index.js\":\"15c8f83678db2be5\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/locationsPage.js\":\"4325527bf6c1f8fd\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/mapViewport.js\":\"78523f2367f5dbfe\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/pickCurrentLocation.js\":\"b0baca8e8975c509\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/placeAutocomplete.js\":\"b6206cad7d1d6a48\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/placeNameCollision.js\":\"6babffff17534dbf\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/properties.js\":\"25a28da51bbbee65\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/propertyEditorOverrides.js\":\"921c08a7ce6c9ffd\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/query.js\":\"7ad806ee5d52f3f3\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/geo/usePlaceSearch.js\":\"fcdc34598d49f6db\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"3e39cdaecaaac245\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"8f25ab54084a8ed0\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"fe05f6bb8d14abe0\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/grouped-backlinks/config.js\":\"5562ea9d4c5a97c3\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/grouped-backlinks/dataExtension.js\":\"c26cb12c45f19f63\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/grouped-backlinks/facet.js\":\"3cc4fec23451c629\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/grouped-backlinks/grouping.js\":\"323b9a31caf6f9e5\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/grouped-backlinks/index.js\":\"71a1b44f4fc9f893\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"e0b5a409f73eafe2\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/grouped-backlinks/query.js\":\"d9ecdb53953bf816\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/grouped-backlinks/resolveConfig.js\":\"c25dd10be5770f14\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"1bc619798ef7505f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"9c8f6f037e6859c7\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/html-document/HtmlDocumentContent.js\":\"f4efba64edfb9641\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/html-document/HtmlFrame.js\":\"d4d5250a99103666\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/html-document/actions.js\":\"9b04169b10ffea55\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/html-document/blockType.js\":\"004116596c9bb04b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/html-document/confirmRunScripts.js\":\"fc8d1bd98179d4b6\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/html-document/dataExtension.js\":\"c04861f6c79e2e1f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/html-document/frameAnnotations.js\":\"14d4127e07db65f0\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/html-document/frameDocument.js\":\"b9a887f52156493b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/html-document/frameTheme.js\":\"b50022b6ba37708e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/html-document/index.js\":\"a00c5ba35d1cde9f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/html-document/scriptConsent.js\":\"5846e9d66f511768\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/html-document/sourceMap.js\":\"3c37c4914bf4fc93\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/html-document/useDocumentScripts.js\":\"3d6e66e968282bd2\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/interaction-metrics/index.js\":\"a80065d84e7854aa\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/interaction-metrics/record.js\":\"834de8051b0dc911\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/interaction-metrics/recordStore.js\":\"d379c66b5ec7a04a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/interaction-metrics/responsiveness.js\":\"9421d318af6d2ed3\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/interaction-metrics/schedule.js\":\"d500e7f457d06494\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/interaction-metrics/sessionContext.js\":\"11f81bd525f3a8ee\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"3adddc8498cefbc9\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"fb8074738bfc127f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/keybindings-settings/actions.js\":\"3f5fe9368ced3113\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/keybindings-settings/config.js\":\"b70d71ed998c67d2\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/keybindings-settings/dataExtension.js\":\"bb2e75e44b32377c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/keybindings-settings/effect.js\":\"b26e73b4ac5bfb7b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/keybindings-settings/index.js\":\"d3fb66f49b558f06\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/keybindings-settings/keyCapture.js\":\"0cddd460cc139c60\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/keybindings-settings/overrideStore.js\":\"54918d81d1a5a177\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"4fc4f3ce936e6b55\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/left-sidebar/HeaderItem.js\":\"0033e7426208a80f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/left-sidebar/LeftSidebar.js\":\"e7fbc91260e28649\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/left-sidebar/actions.js\":\"c49a6b5889cc810c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/left-sidebar/facet.js\":\"1ac7c0ec21bb9429\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/left-sidebar/index.js\":\"45c6d1b519825e22\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/left-sidebar/shortcuts.js\":\"a3eb806f60530efe\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/left-sidebar/toggleStore.js\":\"7dc3630e2430db72\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/merge-blocks/MergePicker.js\":\"ffaff3348e5244c1\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/merge-blocks/index.js\":\"a5b88f628daae3b8\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/merge-blocks/mergeAction.js\":\"8b973fae3baf3560\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/merge-blocks/strategy.js\":\"f350443e594a0cd3\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/mobile-bottom-nav/Button.js\":\"89d88aa4ba9e49a7\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"1f6256a91bee559a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/mobile-bottom-nav/defaultItems.js\":\"52b14a4053ee5d84\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/mobile-bottom-nav/facet.js\":\"b0cd7400fcee4dbd\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/mobile-bottom-nav/index.js\":\"764d30599dd67f01\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"91159714a51a0412\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/mobile-keyboard-toolbar/actions.js\":\"c188a6c0229938e6\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"5e5365c406ee6ba9\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/mobile-keyboard-toolbar/facet.js\":\"93657badb5f20a41\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/mobile-keyboard-toolbar/index.js\":\"366ca94ee7022843\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/move-blocks/MoveDestinationPicker.js\":\"2833c120002c7009\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/move-blocks/blockSubtreeMembership.js\":\"17b0c5148cdaedd3\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/move-blocks/contextMenuItem.js\":\"78330d42a5827c61\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/move-blocks/index.js\":\"5d37c48c251b2878\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/move-blocks/moveAction.js\":\"9493810c922bc6e0\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/move-blocks/moveBlocks.js\":\"031a45a94f64261b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/move-blocks/selectionAfterMove.js\":\"bd0e5921dfb18af9\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/onboarding/TutorialBanner.js\":\"168283ab25fdf0ab\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/onboarding/action.js\":\"e43bca6fd3fbac37\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/onboarding/bannerDismissal.js\":\"f309e5948dab95e6\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/onboarding/documents/cheatSheet.js\":\"7944f247ee40a153\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/onboarding/index.js\":\"44257ac147f7e14d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/onboarding/keys.js\":\"6427d53fdd0145e2\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/onboarding/landing.js\":\"0db71a605f220d60\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/onboarding/outline.js\":\"1b6fcb68c5e81ca2\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/onboarding/seed.js\":\"d61da89637620ee4\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/perf-monitor/PerfTrendDialog.js\":\"06f011bbebbeec02\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/perf-monitor/analyze.js\":\"4988d6b1249c422c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/perf-monitor/diagnosticsSource.js\":\"8c0e8626a916ed4b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/perf-monitor/index.js\":\"00c23180a67ff33f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/perf-monitor/load.js\":\"10dd5eea773ccf40\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/perf-monitor/monitorRun.js\":\"975c824e6aa88399\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/perf-monitor/schedule.js\":\"079c7be18ff7362f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/perf-monitor/series.js\":\"dd64e646374f3e2b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/perf-monitor/store.js\":\"a9945acb0a3779dc\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/perf-monitor/trendAction.js\":\"80383dee261e719d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/perf-monitor/verdict.js\":\"0f96e116b8b620ed\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/plain-outliner/clickToEditAction.js\":\"afa21bcfa658643c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/plain-outliner/index.js\":\"2e91d645f19a5d39\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/plain-outliner/interactions.js\":\"d74bd4988969a8a3\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"fd9a4ae0ce93f22e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/properties-migration/MigrationGate.js\":\"069da79a086c902e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/properties-migration/MigrationGateDialog.js\":\"03e19376bae8e635\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/properties-migration/action.js\":\"22f63400c768e57e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/properties-migration/index.js\":\"2089815496c22dda\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/properties-migration/localRunMessage.js\":\"d9f25ae68595039e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/properties-migration/plugin.js\":\"17dbe79021634af0\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/properties-migration/progressReport.js\":\"37f5d548a87979e8\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/properties-migration/sweepProgress.js\":\"22b40c14f966a31d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/property-rows/FieldRowRenderer.js\":\"60d690e0b5b359e8\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/property-rows/ValueRowRenderer.js\":\"bac93b9a1e86c90d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/property-rows/actions.js\":\"1cc6fb7b85a83e52\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/property-rows/autocomplete.js\":\"112e034e635ca9dd\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/property-rows/fieldRow.js\":\"d17fd25419ccaedf\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/property-rows/index.js\":\"3f897c254c026046\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/property-rows/referenceWarning.js\":\"c1e141917a58978c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/property-rows/valueAutocomplete.js\":\"96e4f084a1b0dfd1\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/property-rows/valueSchema.js\":\"bcf86c5c425c7a7a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/quick-find/HeaderItem.js\":\"fec7250f48e47189\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/quick-find/QuickFind.js\":\"8cd7b53b26a7e26c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/quick-find/index.js\":\"7921a2b36d152a53\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/quick-find/recents.js\":\"ac1ea0ad9c83d230\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/quick-find/resultItems.js\":\"1ec7b20062a1ab7b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/quick-find/selection.js\":\"c5e399e4a310b397\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/quick-find/toggleStore.js\":\"1db62352ce5d5799\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/recents/HeaderItem.js\":\"a5d24516fdb14544\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/recents/RecentsPageBlockRenderer.js\":\"827a80b570bef002\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/recents/grouping.js\":\"42f00c12514c9839\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/recents/index.js\":\"a092d1b64aad8e22\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/recents/target.js\":\"f227209d9489acf3\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/codeMirrorExtensions.js\":\"ad0786fafe5f1655\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/contentPrefill.js\":\"504134b79d52ed9b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/dataExtension.js\":\"a6875e09e5a20897\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/index.js\":\"1a7ca2271e76cdcd\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"fc71af825d526899\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/invalidation.js\":\"c5c1657be7baf495\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/localSchema.js\":\"203ed870ecdd2022\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/markdown/blockrefs/index.js\":\"9acb9a6d0391fa0c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"a5329429ee3f81b4\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/markdown/index.js\":\"20953ded67fb5946\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/markdown/referenceNode.js\":\"396b6f64e4b6c091\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/markdown/remark-reference-occurrences.js\":\"3c93019f490401fd\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"0f3f73e9e89b464c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/markdown/wikilinks/index.js\":\"37d3e6afc402cfac\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"499500057bd3eadc\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"ce97dee2c46215d2\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/mergeRetargetProcessor.js\":\"97b61effd9220b05\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/parseFence.js\":\"dcb96dc63ec8fb57\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/referenceParser.js\":\"999a8b993882b8bb\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/referenceProjection.js\":\"c26472d61bd45a7b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/referencesProcessor.js\":\"e643c1e2e1e88dac\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/renameProcessor.js\":\"194c7862b94203c5\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/references/spanReplacement.js\":\"7d148c9fa9285ed9\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/rich-paste/htmlToOutline.js\":\"ca531981ef26fb5c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/rich-paste/index.js\":\"43be7ba02846c2b2\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/rich-paste/normalizeClipboardDom.js\":\"ee80d84e0dba13dc\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/rich-paste/pasteDecision.js\":\"25cbae0c173f7fd0\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/action.js\":\"7223f14281d7de10\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/blockIds.js\":\"1e80a8f26acd648f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/content.js\":\"ea6849cc9bb4d2d8\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/effect.js\":\"0d6a58dbf2219bfc\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/ids.js\":\"4b2e69f7d8fd6212\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/import.js\":\"29e97d80fe38c188\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/index.js\":\"3f543d004c32f0d3\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/plan.js\":\"91e0d2bf92e85771\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/plugin.js\":\"c3452378af5a4acd\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/promotion.js\":\"cf20a46fb203b451\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/properties.js\":\"dbf55e077aec6d3a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/references.js\":\"8b225c8eaf0ae4b4\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/report.js\":\"e68d43ac77ef9075\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/roamMemo.js\":\"2b91b74a52080a14\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/runtime.js\":\"84a1720bc2563dd9\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/schemaReconciliation.js\":\"e757d35eb9b9fced\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/srsMarkers.js\":\"4a7de14f05bfc58f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/todo.js\":\"c5c9ea9a2f89fa4e\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/typeCandidates.js\":\"c192e3aa3ec613c9\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/roam-import/types.js\":\"e435470a04e498e8\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/search-health/index.js\":\"72203813b8979a4a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/search-health/store.js\":\"1f51f4b4a38e9bbe\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/shortcut-help/HeaderItem.js\":\"079d4705bb90fa3a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"8766121b2b6f74e9\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/shortcut-help/index.js\":\"9fcdf23ceb2b7677\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/shortcut-help/model.js\":\"6e476b7c04747d29\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/shortcut-help/toggleStore.js\":\"88c8b83b4f5f200f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/shortcut-help/useKeyInspector.js\":\"cf0d6cc2fe076c34\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"cf45e5c637f4343d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/spatial-navigation/ShellDecorator.js\":\"767db862576ab99f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/spatial-navigation/actions.js\":\"390fad4863ca27fd\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/spatial-navigation/exclusionsFacet.js\":\"cec3abbeca667322\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/spatial-navigation/index.js\":\"a52c2c38a880b5ac\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/spatial-navigation/shell.js\":\"6bc700cda0fb1d09\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/spatial-navigation/surface.js\":\"48e3be52ceb48181\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/spatial-navigation/walker.js\":\"008a30510dde05eb\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-rescheduling/RescheduleToast.js\":\"284371f744e0c543\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-rescheduling/dataExtension.js\":\"209dd5528a572ed6\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-rescheduling/index.js\":\"5437a9d4620f72b7\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-rescheduling/indicator.js\":\"ba1a6ec09f626da1\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-rescheduling/moveSrsState.js\":\"b4d2dc6095132018\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"550afaeed7a6693f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-rescheduling/scheduler.js\":\"5ecd1b519b645907\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-rescheduling/schema.js\":\"0a2f1199b25f60df\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"b342088b461313b3\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-rescheduling/srsClipboard.js\":\"50c4b51080062559\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"eb8b4aa3afee982f\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-review/DailyNoteReviewHint.js\":\"f8d1c45bcfbe7e54\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-review/DeckPicker.js\":\"32d737a1520a7256\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-review/ReviewControls.js\":\"368d413efb4166c0\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-review/ReviewDeckRenderer.js\":\"723f37ccbd3e776d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-review/ReviewSession.js\":\"b183a18e9ffe54a3\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-review/actions.js\":\"79f34bbea9cb4b04\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-review/archive.js\":\"1f319b4d1dcce690\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-review/dataExtension.js\":\"1a318292afaed6fa\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-review/deck.js\":\"cdadd346108f16dd\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-review/dueQuery.js\":\"4fa02d6e0e7fd6d3\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-review/gradeDecision.js\":\"77dcbc8d6534e587\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-review/index.js\":\"2a808e6d390ae63d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-review/keyHints.js\":\"98e9b70e11fbf49b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-review/reviewCardLayout.js\":\"e9b66da28277affa\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-review/reviewProgress.js\":\"002ed8b32c2fdacd\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-review/schema.js\":\"2dec28140be28473\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/srs-review/useDueCards.js\":\"2627e3c6eaa038e6\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/startup-metrics/index.js\":\"411fd8cb3f4a1877\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/startup-metrics/record.js\":\"4878cc517f33ce27\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/storage-persistence/index.js\":\"0f3bd3b044a68ada\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/storage-persistence/persistenceStatus.js\":\"f4eae44d75d07370\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/storage-persistence/requestAction.js\":\"7acbf0477dd6d883\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/supertags/TypeChipsDecorator.js\":\"24e0b1849ff03c8a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/supertags/codeMirrorExtensions.js\":\"2bc3d56e6e8dab30\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/supertags/index.js\":\"f7ad3d1da9546259\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/supertags/typeAutocomplete.js\":\"c0cd900db9b36961\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"65111f75fd1a7921\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/swipe-quick-actions/actions.js\":\"a2b3a0a75b962b44\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/swipe-quick-actions/anchor.js\":\"3db147eaec2b056a\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/swipe-quick-actions/events.js\":\"8be7dd45aac38783\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/swipe-quick-actions/gestureActions.js\":\"9d19d611e68c13ec\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/swipe-quick-actions/index.js\":\"fe39f453dea1dfde\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"3065173d6fc1b8b3\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/sync-metrics/collect.js\":\"df50abb7962599a6\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/sync-metrics/index.js\":\"1490951a4f92bd5c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/sync-metrics/record.js\":\"c3d83f61078b321c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/system-status/RejectionDialog.js\":\"b1d9b0592a6f94bb\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/system-status/SystemStatusHeaderItem.js\":\"b7948c57f07a39a0\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/system-status/index.js\":\"2cfae4eaf8dcdab2\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/system-status/model.js\":\"3f7d2710eddef4ab\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/system-status/queueCounts.js\":\"b06cd9f2bcef8819\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/system-status/rejectedHelpers.js\":\"696456bc999fb27c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/system-status/rematerializeAction.js\":\"567992641cc8cbac\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/system-status/useHysteresis.js\":\"5de99d5d86d51c29\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/ColumnHeaders.js\":\"db02adb073f0bad3\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/QueryUi.js\":\"fb2bf7031da6bbc4\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/TableLayout.js\":\"24ff502399693b00\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/actions.js\":\"a9d9540d07b73065\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/cellEdits.js\":\"919e436a49b63121\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/childrenViews.js\":\"d420f0f8e3d44c05\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/columns.js\":\"fff4285936af8be0\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/controller.js\":\"6fe2fb5d5c1d429b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/convert.js\":\"6bb7283056934c44\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/dataExtension.js\":\"8ef4cb98aca3c70b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/index.js\":\"6f62cdffc12f6752\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/keys.js\":\"aa777434db831957\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/model.js\":\"46dcf70addb4b540\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/query/QueryText.js\":\"54d0861028fa6b45\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/query/backfill.js\":\"e1d60965ec63468b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/query/completion.js\":\"ddb006956088d490\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/query/format.js\":\"5ead9b97b872fdf7\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/query/parse.js\":\"b655f312d61c9301\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/query/queryValue.js\":\"239f36509f6ae53c\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/query/registrations.js\":\"43a4635ee837d49d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/query/source.js\":\"dc7809b05ebddfe3\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/registry.js\":\"bc7cee2554f98f42\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/rowGutter.js\":\"c46eb31f02011758\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/rowVerbs.js\":\"137eec8c2e8d6f96\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/schema.js\":\"09a8832e0a1cbd2d\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/tables/sort.js\":\"5ec5248457299e88\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/theme-toggle/effect.js\":\"914dc6373ba15e2b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/theme-toggle/index.js\":\"ee31f12ebc9e5705\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/theme-toggle/theme.js\":\"639824e376212841\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/todo/actions.js\":\"b50d0252cc4836a2\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/todo/dataExtension.js\":\"d780081086f38dac\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/todo/index.js\":\"90a745f8bb476ee9\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/todo/schema.js\":\"b439cb716b54ed2b\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/touch-selection/TouchSelectionLayer.js\":\"41c5985f9b47dda6\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/touch-selection/actions.js\":\"106b46ead79875d1\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/touch-selection/defaultItems.js\":\"5166e438ddc63248\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/touch-selection/facet.js\":\"b5d9d4c91235b931\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/touch-selection/holdRecognizer.js\":\"33fdb230a13aa8dc\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/touch-selection/index.js\":\"aa71ca465272e426\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/update-indicator/UpdateIndicator.js\":\"d734ed8e4e0ff7a2\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/update-indicator/index.js\":\"15df9dfc19b7fd92\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/update-indicator/loadTimes.js\":\"9e184a1d8afb0073\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/video-player/VideoNotesRenderer.js\":\"85359cff2b482e22\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/video-player/VideoPlayerRenderer.js\":\"4da718592b794c35\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/video-player/VideoTimeStamp.js\":\"fdcd2d3e392601de\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/video-player/actions.js\":\"cfae927404d9fb99\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/video-player/index.js\":\"b3f7628fde7ebbf7\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/video-player/markdown.js\":\"170b29f5acf3e1c5\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/video-player/notes.js\":\"911acaaff01adcec\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/video-player/registry.js\":\"2cb7b9056a12e1c6\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/video-player/remark-timestamps.js\":\"94a360f5c5736299\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/video-player/view.js\":\"97c51d77b381b041\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/vim-link-hints/LinkHints.js\":\"85b8b195833b9539\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/vim-link-hints/index.js\":\"7cba39f5dc701454\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/vim-link-hints/model.js\":\"d73b9efb3f3e6773\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/vim-link-hints/settings.js\":\"f2587484ce178512\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/vim-normal-mode/actions.js\":\"c16d43e5591153eb\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/vim-normal-mode/index.js\":\"dfe3242e310eaabb\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/vim-normal-mode/interactions.js\":\"13e397cfa174fbf8\",\"/knowledge-medium/pr-preview/pr-1934/src/plugins/workspace-header/index.js\":\"2c0d51a50ed77334\",\"/knowledge-medium/pr-preview/pr-1934/src/registerServiceWorker.js\":\"e5f8388a029376c4\",\"/knowledge-medium/pr-preview/pr-1934/src/requestPersistentStorage.js\":\"d0b6ba561fae68e2\",\"/knowledge-medium/pr-preview/pr-1934/src/services/authRequestDeadline.js\":\"28d56a84a8619f42\",\"/knowledge-medium/pr-preview/pr-1934/src/services/authStorage.js\":\"7bc8e8680dae3b76\",\"/knowledge-medium/pr-preview/pr-1934/src/services/powersync.js\":\"4053cec2a87c3ec0\",\"/knowledge-medium/pr-preview/pr-1934/src/services/supabase.js\":\"09a9ecd04b28274d\",\"/knowledge-medium/pr-preview/pr-1934/src/services/uploadErrorClassifier.js\":\"ccee291a3f3271cd\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/ActiveContexts.js\":\"1f981c65ac138529\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/HotkeyReconciler.js\":\"98f39663a27ef7b9\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/WipeLocalDataDialog.js\":\"efb09b3e479c5337\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/actionDispatch.js\":\"df4b3d24d99ecdf7\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/actionKeyHints.js\":\"45f4f41eacabdb1a\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/actionRefItems.js\":\"6b808c7c1e5a393b\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/applyKeybindingOverrides.js\":\"896bb68597b872ee\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/blockActions.js\":\"63391ab688f3a62c\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/blockMergeGesture.js\":\"a9cb50930d59dccb\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/canonicalizeChord.js\":\"a93682ae5aff30e3\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/defaultContexts.js\":\"4e4c29ad68ee1240\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/defaultShortcuts.js\":\"2c3d28bb308b4e0b\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/effectiveActions.js\":\"add522343c34212d\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/formatChord.js\":\"4cdb5fd06f4bc5e9\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/gestureAction.js\":\"af10db1390383d4d\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/gestureBinding.js\":\"f748c5ee2dd165ae\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/holdRegistry.js\":\"232c0beadf096e3b\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/keybindingConflicts.js\":\"dfdd278c30a9bb20\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/keybindingOverrides.js\":\"b4b88331af3ac2a3\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/pointerAction.js\":\"8faa6420802bd3c4\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/resolve.js\":\"98251970d66a8f8f\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/runAction.js\":\"de053b02d9589899\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/sequenceMatcher.js\":\"2b05caf53d15c874\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/types.js\":\"57a630ebdd8826b4\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/useActionContext.js\":\"392b6eb3299e6f6a\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/useActionDiscovery.js\":\"3adaa8482e673321\",\"/knowledge-medium/pr-preview/pr-1934/src/shortcuts/utils.js\":\"96ed5a440abd0dee\",\"/knowledge-medium/pr-preview/pr-1934/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1934/src/sw/bootStore.js\":\"921d8bea74853c3a\",\"/knowledge-medium/pr-preview/pr-1934/src/sw/previewDatabases.js\":\"315437449a8c52f1\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/byteTransform.js\":\"36436f2f2313fac3\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/attachmentCleaner.js\":\"27d2dbe06bac1559\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/bundle/attachmentParts.js\":\"42f61270355c369e\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/bundle/bundleParts.js\":\"86c1d0d81ca4b937\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/bundle/bundleRecord.js\":\"5f87e7b74316f22a\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/bundle/manifest.js\":\"94f92152011ebc79\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/bundle/takeBundle.js\":\"68a1e4ca1384278a\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/bundle/verifyBundle.js\":\"8c35e1d782561051\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/cleaningStage.js\":\"e8563c42b6ef7101\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/conversionKey.js\":\"a92a49c6588989f5\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/conversionServer.js\":\"4d2c58aeb5fd0680\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/flip.js\":\"94416f2cbb1b79a8\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/flipAttempts.js\":\"d9dd1b1290972810\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/pages.js\":\"b8a6afea1e4a3c0a\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/preflight.js\":\"a98bb17410bbda2a\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/reseal.js\":\"7f6a4cf292c155d9\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/runConversion.js\":\"333c0461dc5f29fc\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/runLock.js\":\"fe8015b242bc8525\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/sealing.js\":\"c736d31286b8482b\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/sealingStage.js\":\"5162fb86501e8690\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/stage.js\":\"959095e9955ca100\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/conversion/verifyReseal.js\":\"df7c1c3d98217b43\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/crypto/aad.js\":\"3cc398562a5e2cd4\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/crypto/aead.js\":\"9f0e52ae7ae89db1\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/crypto/base32.js\":\"cd2b3d109e67e9a1\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/crypto/base64url.js\":\"fca487de9e9ae8eb\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/crypto/binaryEnvelope.js\":\"a053f9fa190dbc3b\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/crypto/byteAead.js\":\"74e55cd3691cfd6b\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/crypto/canary.js\":\"3c852277afd37624\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/crypto/contentHash.js\":\"47ce26d219afeb1e\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/crypto/contentKey.js\":\"8ce14578dbf307ce\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/crypto/derivedIdNamespace.js\":\"2b4134fa468b15e9\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/crypto/envelope.js\":\"e7b2b9bef421a41f\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/crypto/hex.js\":\"153304fca2f87293\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/crypto/sha256Hex.js\":\"85ea1a04f4c58cae\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/crypto/workspaceKey.js\":\"e5c925ab05d29626\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/keys/conversionState.js\":\"2e175197d1ad5ec1\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/keys/flows/createEncryptedWorkspace.js\":\"3dafe085087e408d\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/keys/flows/pastedKey.js\":\"c9863477a2c82ea6\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"b8194aad7a1937c0\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/keys/flows/upgradeWorkspacePin.js\":\"212c7045526e4310\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/keys/keyStore.js\":\"1e8a00acf0fa72b2\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/keys/mintWorkspaceKey.js\":\"3c77171401d3a928\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/keys/modePin.js\":\"4a494ffb076a1b5a\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/keys/openWorkspaceKeys.js\":\"698f457054c10ad4\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/keys/resolveWorkspaceEntry.js\":\"ac02a594515bc5b0\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/keys/resolver.js\":\"3e2b34da01c38ef1\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/keys/workspaceAccess.js\":\"0afd87e864be4747\",\"/knowledge-medium/pr-preview/pr-1934/src/sync/transform.js\":\"63eeab7c139e1114\",\"/knowledge-medium/pr-preview/pr-1934/src/themeBootDefaults.js\":\"a0273aad0dd978ab\",\"/knowledge-medium/pr-preview/pr-1934/src/types.js\":\"cbb05f242795c785\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/ClientLocalSettings.js\":\"50cb864fec005b8a\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/abortableSleep.js\":\"43d8c9518524013a\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/array.js\":\"76177fca44e19a3f\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/backlinkAutocomplete.js\":\"59890b91849e72f4\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/blockCrumbs.js\":\"3f276f9dac622bd7\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/blockrefAutocomplete.js\":\"43cc1f011d08684b\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/cadencedIdleJob.js\":\"9ba43f5159d3ddb0\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/callbackSet.js\":\"099989fc9db69a66\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/clientId.js\":\"1e763f5bead993cf\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/codemirror.js\":\"683d59aa8dc4cce0\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/codemirrorCompletion.js\":\"f7422767e3afb73c\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/copy.js\":\"59ad4b7cf59446f8\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/dailyPage.js\":\"578ae215192aed4f\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/dbForensics.js\":\"8a5b93e3d6fe6745\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/dbForensicsHooks.js\":\"73ea59d4c11772c1\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/deleteBlockThroughUi.js\":\"72df97fdb85872e8\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/dialogs.js\":\"f9d0e77fffc1174f\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/dom.js\":\"0716a5c4c589e293\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/downloadBlob.js\":\"50f58aa11df2b98f\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/drawnWalk.js\":\"a3dcd188fcf7c215\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/exportSqliteDb.js\":\"51973ebd45a9ac3e\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/fileSystemAccess.js\":\"ec26125b30fa0969\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/flipSlide.js\":\"1cf94a9bc84814c2\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/fnv1a.js\":\"8b40d3012c1b2116\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/formatBytes.js\":\"30a6bb0192ed457f\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/fuzzyRank.js\":\"8de777a446f6155f\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/idbKeyedStore.js\":\"772066208e3ed4a8\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/idleCallbackPolyfill.js\":\"b14c5092cd2a5f5f\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/keyboardAwareScroll.js\":\"8fdc53d07b25e4c7\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/keyboardViewport.js\":\"d275bf872143d47e\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/lastWorkspace.js\":\"d0e18f494ac497ce\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/layoutColumns.js\":\"ba30782c9bcbf382\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/layoutSessionDom.js\":\"4acfe77993408151\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/layoutSessionId.js\":\"f49073d459e8c67a\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/linkClickGestures.js\":\"5f38c25f1b11740c\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/linkTargetAutocomplete.js\":\"629a0e651278b01b\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/localDbCorruption.js\":\"b0617f1b99ddb95d\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/localDbRecovery.js\":\"1d509f592ac04eed\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/markdownParser.js\":\"ca99a921c86b58d5\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/memoize.js\":\"9ca5b65b5dc81443\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/nameFieldCommit.js\":\"6ca6c335aa55e5c2\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/nameList.js\":\"005d3996b306443d\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/navigation.js\":\"6af1590cb1ebe3ef\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/omnilinerNamespace.js\":\"b74ef9540dd70496\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/opfsPageScan.js\":\"f2d2df48597a6724\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/panelClearance.js\":\"d1756081a5a390f9\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/panelHistory.js\":\"d66ea7cdcdfaec93\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/panelLanes.js\":\"9c8a6ab2ebe52cb2\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/panelLayoutProjection.js\":\"fb512cfb84bf6416\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/panelScrollAnchor.js\":\"1618adec70f33de6\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/panelUrlFlags.js\":\"9ae0ff449e298956\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/platform.js\":\"a094e778996213ba\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/pluralize.js\":\"46884c312f3a936c\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/propertyCreation.js\":\"34f0aad6e3d08d4c\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/propertyNavigation.js\":\"b3f62fbc399055e8\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/propertyValueContext.js\":\"de6e4266e0e20f84\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/react.js\":\"20b86644d6082e2d\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/relativeDate.js\":\"6cff968855bc9163\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/relativeTime.js\":\"121a8e9acbb8a5dd\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/renderScope.js\":\"30ebadc6220bbc9e\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/resolvedThenable.js\":\"ba02750559b7f358\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/routing.js\":\"3b97346afb5bf942\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/safeMode.js\":\"ae18ddd0fe3ab536\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/scheduleIdle.js\":\"082698b666042a52\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/screenWakeLock.js\":\"0b79b852b1db9e89\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/selection.js\":\"365cb4bbd484ee36\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/softKeyboardGrab.js\":\"eb2c130f6d4eaa83\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/startupTimeline.js\":\"2505ffe558ac257a\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/state.js\":\"4534720d447b714e\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/string.js\":\"5493c002d5ec32be\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/surfaceZoom.js\":\"66bfeaf5ed4f2f3c\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/time.js\":\"f51bba3984652c2e\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/toast.js\":\"da2c6de75ba4d611\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/toggleStore.js\":\"67e0413f604ec823\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/untilStopped.js\":\"9a9ac99a8a894f26\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/userActivity.js\":\"3562da85d96212b0\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/viewTransition.js\":\"5db3f5c7e07d1da9\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/viewport.js\":\"955feab587f4b356\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/webLock.js\":\"6b0a266f332311c9\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/workspaceRecovery.js\":\"5d1661d7c7cda4fa\",\"/knowledge-medium/pr-preview/pr-1934/src/utils/workspaceSnapshotStore.js\":\"4c5b7e2a2e69b42d\",\"/knowledge-medium/pr-preview/pr-1934/src/vendor/react-compiler-runtime.js\":\"28a97ac191591ef5\",\"/knowledge-medium/pr-preview/pr-1934/src/vendor/react-dom-client.js\":\"a3a6304f6a9b66ed\",\"/knowledge-medium/pr-preview/pr-1934/src/vendor/react-dom-server-edge.js\":\"0e0e4b003568e9d0\",\"/knowledge-medium/pr-preview/pr-1934/src/vendor/react-dom-server.js\":\"5f8f6f09554c1a00\",\"/knowledge-medium/pr-preview/pr-1934/src/vendor/react-dom-static-edge.js\":\"af05f03b9233ceff\",\"/knowledge-medium/pr-preview/pr-1934/src/vendor/react-dom-static.js\":\"56c0883e6d8c473f\",\"/knowledge-medium/pr-preview/pr-1934/src/vendor/react-dom-test-utils.js\":\"a9fc3d5b55789439\",\"/knowledge-medium/pr-preview/pr-1934/src/vendor/react-dom.js\":\"6da60d9f7182be96\",\"/knowledge-medium/pr-preview/pr-1934/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1934/src/vendor/react-jsx-runtime.js\":\"248d400421b95d4f\",\"/knowledge-medium/pr-preview/pr-1934/src/vendor/react.js\":\"cb239af789e488f7\",\"/knowledge-medium/pr-preview/pr-1934/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1934/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1934/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

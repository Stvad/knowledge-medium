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
		buildId: "ce06457ce43f-dfe0e7d8",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1935/\":\"978da2b1a43ff972\",\"/knowledge-medium/pr-preview/pr-1935/index.html\":\"978da2b1a43ff972\",\"/knowledge-medium/pr-preview/pr-1935/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1935/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1935/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1935/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1935/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1935/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1935/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1935/assets/FacadeVFS-DwV6uYHa.js\":\"ff3a995b28fc6700\",\"/knowledge-medium/pr-preview/pr-1935/assets/OPFSCoopSyncVFS-D_sXn4cM.js\":\"c2f26a7bfc58aecc\",\"/knowledge-medium/pr-preview/pr-1935/assets/OPFSWriteAheadVFS-CfzX6nrP.js\":\"da4cda92e014f6df\",\"/knowledge-medium/pr-preview/pr-1935/assets/wa-sqlite-15Dblu_y.js\":\"65e39b7cee2dd58e\",\"/knowledge-medium/pr-preview/pr-1935/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1935/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1935/assets/wa-sqlite-async-BPj-LYOP.js\":\"84bcaebf02f36d2d\",\"/knowledge-medium/pr-preview/pr-1935/assets/worker-BpHY5kQy.js\":\"d2457c156b142f58\",\"/knowledge-medium/pr-preview/pr-1935/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1935/chunks/app-D7J5BkKq.js\":\"a4556289898c6b4d\",\"/knowledge-medium/pr-preview/pr-1935/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1935/index.js\":\"bc568c714393c8f4\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1935/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1935/assets/AccessHandlePoolVFS-nejCimsY.js\":\"da1487e89d7cb755\",\"/knowledge-medium/pr-preview/pr-1935/assets/IDBBatchAtomicVFS-Da6kPA26.js\":\"64735830d6901e2a\",\"/knowledge-medium/pr-preview/pr-1935/assets/MemoryVFS-CgtI9axn.js\":\"1e1410db35963c1d\",\"/knowledge-medium/pr-preview/pr-1935/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1935/assets/mc-wa-sqlite-DeQ4lNFl.js\":\"1535d0e5e5b14541\",\"/knowledge-medium/pr-preview/pr-1935/assets/mc-wa-sqlite-async-_gK4pH0X.js\":\"2c7d91b646110805\",\"/knowledge-medium/pr-preview/pr-1935/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1935/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1935/chunks/AccessHandlePoolVFS-tBLjWOwZ.js\":\"aeb50994e7129bc8\",\"/knowledge-medium/pr-preview/pr-1935/chunks/FacadeVFS-ClLn2doW.js\":\"ee283dd12a7933e4\",\"/knowledge-medium/pr-preview/pr-1935/chunks/IDBBatchAtomicVFS-hWlhZ3gx.js\":\"cc6dc533c206d15d\",\"/knowledge-medium/pr-preview/pr-1935/chunks/MemoryVFS-DUc9pxWe.js\":\"8d8f8842c9bc4ae6\",\"/knowledge-medium/pr-preview/pr-1935/chunks/OPFSCoopSyncVFS-B2VmZDMV.js\":\"28da676161e8566b\",\"/knowledge-medium/pr-preview/pr-1935/chunks/OPFSWriteAheadVFS-khwJjOq7.js\":\"70ca4078e0603ba4\",\"/knowledge-medium/pr-preview/pr-1935/chunks/Preview-CyefQgy4.js\":\"af8113283e87fcb4\",\"/knowledge-medium/pr-preview/pr-1935/chunks/babel-BHJmTJNa.js\":\"e63d95d8ac2f299c\",\"/knowledge-medium/pr-preview/pr-1935/chunks/card-lABbMoO4.js\":\"b28b8df8fcfdb63f\",\"/knowledge-medium/pr-preview/pr-1935/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1935/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1935/chunks/dist-BbsM0VA8.js\":\"6f394b5e0a2d73b4\",\"/knowledge-medium/pr-preview/pr-1935/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1935/chunks/freezeExtensionImports-Dx2YVBrr.js\":\"f734bd8b33e19fd3\",\"/knowledge-medium/pr-preview/pr-1935/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1935/chunks/lib-sLsWaEIT.js\":\"54ea87940a765649\",\"/knowledge-medium/pr-preview/pr-1935/chunks/mc-wa-sqlite-Bp5mqLOJ.js\":\"9e758e5fc04cfef8\",\"/knowledge-medium/pr-preview/pr-1935/chunks/mc-wa-sqlite-async-BYbFirgn.js\":\"cb6d7a93714209a1\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-B5e_pigy.js\":\"a0b840148d25fdcc\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-B_US0mY7.js\":\"fb1d543d0cab7776\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-C7hhle1t.js\":\"fbb551d596f9dc49\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-COjhjEBI.js\":\"3db53bfa5724b87d\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-CTq-eqUm.js\":\"269b235fa76ac74e\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-CXbUEsx9.js\":\"acf46233108ea848\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-CcXzAOud.js\":\"9439f628cbbf116c\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-Qqmw18j9.js\":\"543cedc812f36ce9\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-dom-server-legacy.browser.production-D8tlHmuW.js\":\"4a1d0bcb28ba43b4\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-dom-server.browser.production-B-zZ0SFr.js\":\"32d5617da593fac9\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-dom-server.edge.production-Sd0lc_uT.js\":\"a0abac09a4bab299\",\"/knowledge-medium/pr-preview/pr-1935/chunks/server.browser-Dh9N9k8R.js\":\"15a9dd7e6cccd8cc\",\"/knowledge-medium/pr-preview/pr-1935/chunks/textarea-BM49RHcS.js\":\"8568008e912a4deb\",\"/knowledge-medium/pr-preview/pr-1935/chunks/ui-24lJjPst.js\":\"b0ebfbbb77f206be\",\"/knowledge-medium/pr-preview/pr-1935/chunks/wa-sqlite-CzFdvUEf.js\":\"47c99d8861d4ce6f\",\"/knowledge-medium/pr-preview/pr-1935/chunks/wa-sqlite-async-HrndrYhK.js\":\"c5efbfcc794d23c7\",\"/knowledge-medium/pr-preview/pr-1935/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1935/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1935/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1935/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1935/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1935/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1935/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1935/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1935/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1935/src/App.js\":\"25d5d20901a2755f\",\"/knowledge-medium/pr-preview/pr-1935/src/appUpdate.js\":\"58038739134af138\",\"/knowledge-medium/pr-preview/pr-1935/src/appVersion.js\":\"1f913f04eaf613af\",\"/knowledge-medium/pr-preview/pr-1935/src/bootstrap/initialLayout.js\":\"9f3a2af265a30101\",\"/knowledge-medium/pr-preview/pr-1935/src/bootstrap/openWorkspaceData.js\":\"09db485bc0e4188b\",\"/knowledge-medium/pr-preview/pr-1935/src/bootstrap/resolveWorkspace.js\":\"d34232a2e70d241d\",\"/knowledge-medium/pr-preview/pr-1935/src/bootstrap/workspaceBootstrap.js\":\"aef774b350b3f2de\",\"/knowledge-medium/pr-preview/pr-1935/src/components/BlockComponent.js\":\"c8ff39e9c6f65b0f\",\"/knowledge-medium/pr-preview/pr-1935/src/components/BlockCrumbs.js\":\"523f16b7cd80baf3\",\"/knowledge-medium/pr-preview/pr-1935/src/components/BlockEditor.js\":\"4347fa3d59543aaa\",\"/knowledge-medium/pr-preview/pr-1935/src/components/BlockLoadingPlaceholder.js\":\"04242350e4b7bf2d\",\"/knowledge-medium/pr-preview/pr-1935/src/components/BlockProperties.js\":\"eb15515fead37eef\",\"/knowledge-medium/pr-preview/pr-1935/src/components/BlockSearchPicker.js\":\"1f280eb0139d7dc9\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ConfirmBulkDeleteDialog.js\":\"a53611ed72845f9f\",\"/knowledge-medium/pr-preview/pr-1935/src/components/DividerHandle.js\":\"5272be1235987cf2\",\"/knowledge-medium/pr-preview/pr-1935/src/components/DraftEditor.js\":\"689e55ffddea4b6d\",\"/knowledge-medium/pr-preview/pr-1935/src/components/GutterPill.js\":\"d4bf6fcecfea8627\",\"/knowledge-medium/pr-preview/pr-1935/src/components/Header.js\":\"462528e1724cdb69\",\"/knowledge-medium/pr-preview/pr-1935/src/components/LazyBlockComponent.js\":\"f02accac46179860\",\"/knowledge-medium/pr-preview/pr-1935/src/components/Login.js\":\"acd90b6cdf1bf58d\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ZoomableSurface.js\":\"5008f9e3f77a3600\",\"/knowledge-medium/pr-preview/pr-1935/src/components/editModeKeepalive.js\":\"870c73a99cff7ec8\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyDisplay/PropertyDisplayScope.js\":\"f9760071642bda87\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"cf09d7a9ccc3c77a\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyEditors/RefPropertyEditor.js\":\"b01d584bcb0f987e\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyEditors/RefTargetTypePicker.js\":\"0f4c63e964fd108c\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyEditors/SelectPropertyEditor.js\":\"4da9242194eb0c29\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyEditors/TypesPropertyEditor.js\":\"49606c47d9fa6c98\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyEditors/defaults.js\":\"ede3083682d4f35b\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyEditors/kernelValuePresets.js\":\"39505cd09e1fbfeb\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyEditors/selectablePresets.js\":\"a97789d749ed62d2\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyEditors/typesPropertyUi.js\":\"494724af6e06b53c\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/AddPropertyForm.js\":\"1b504406dc6d8e01\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/PropertyPicker.js\":\"90c255f972b2e551\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/PropertyRow.js\":\"9bffa35f0ca7525d\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/Rows.js\":\"d63247d693f6e971\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/actions.js\":\"cdbc93f72d745576\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/declarationOnly.js\":\"6c0993b6c1b68574\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/layout.js\":\"bb54cd15014cb999\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/model.js\":\"3741c3550347e39e\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/shapeUi.js\":\"61e275b214ba331f\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/shapes.js\":\"85087c12c3345b57\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/usePropertyEditingActivation.js\":\"a3bf565df6020c53\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/visibility.js\":\"630b01efe2168815\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanelSections.js\":\"788528ee4bf803d7\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/BlockEmbed.js\":\"ea9591c25620141c\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/BlockLink.js\":\"fc71f6cb6f9185a5\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/BlockRef.js\":\"7e399d3f467424f8\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/CompactReferenceLink.js\":\"e0a95e988a8a97db\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/ReferenceLink.js\":\"fd67ce74f490a7c4\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/cycleGuard.js\":\"e6ea1c7268317243\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/cycleGuardContext.js\":\"fbf9d419c220abaa\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/linkInteraction.js\":\"5448d1a07276485e\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/referenceLayout.js\":\"4c4322e091614f15\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/useBlockRefAncestors.js\":\"5640c9772de73294\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/BlockGutter.js\":\"d14ee8a921af6ae1\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/BlockInfoDialog.js\":\"c16ac0ec58969fc6\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/BlockReadText.js\":\"624238918279216e\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/BlockTypeBlockRenderer.js\":\"be5a4f707de9f3cd\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/BulletHoverCard.js\":\"49c05b14e96e43a6\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/CodeMirrorContentRenderer.js\":\"81d8a8524513ed59\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"d1adbf9aeac3792c\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/ColumnResizeHandles.js\":\"85a164c822d9befe\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"f10201012ea03ea3\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/DefaultBlockRenderer.js\":\"424e06e91f1ee9c2\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/LayoutRenderer.js\":\"4e67c1901f576801\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/MarkdownContentRenderer.js\":\"7a02eb81b06fc720\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/MissingDataRenderer.js\":\"b0c2ee62644d4772\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/PanelRenderer.js\":\"23bef4ebacc52ba4\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/PropertySchemaBlockRenderer.js\":\"122200105b3265db\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/TopLevelRenderer.js\":\"f124fee3adfa078d\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/blockGutterMode.js\":\"9380b27c0abb3cd9\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/blockTitleText.js\":\"91a2931317f53e06\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/fieldCreationKeydown.js\":\"49a3a8a0168a0aef\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/layoutRootContext.js\":\"bfa97ad5dba1ecd4\",\"/knowledge-medium/pr-preview/pr-1935/src/components/typeChip/TypeChip.js\":\"cee243c6434a3e30\",\"/knowledge-medium/pr-preview/pr-1935/src/components/typeChip/chipStyle.js\":\"c73f3b4fc5f68876\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/anchored-floating.js\":\"e80117440b672a8b\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/button.js\":\"c859df57e8bde875\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/card.js\":\"39f3686fdcc4bbf8\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/checkbox.js\":\"021a8d9cfda603d4\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/collapsible.js\":\"080c225377e40567\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/command.js\":\"617433f41f301299\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/context-menu.js\":\"5dfad97891387e89\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/dialog.js\":\"be4a5ee14b5705c7\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/dropdown-menu.js\":\"d374f5ea64c7582d\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/floating-listbox.js\":\"c9f04a45f941c9a1\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/index.js\":\"8616e6dccf37c4bd\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/input.js\":\"05ff87b8d718df73\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/kbd.js\":\"57e3ba66663e5311\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/label.js\":\"9ecbab33650cc7f2\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/textarea.js\":\"f8b966c36951dca4\",\"/knowledge-medium/pr-preview/pr-1935/src/components/useEditModeYieldKeepalive.js\":\"e5ca6c442a243ae8\",\"/knowledge-medium/pr-preview/pr-1935/src/components/util/BootFallback.js\":\"4b4958af7c8bdbeb\",\"/knowledge-medium/pr-preview/pr-1935/src/components/util/FocusedRowLazyMount.js\":\"fa79db131ad5cbff\",\"/knowledge-medium/pr-preview/pr-1935/src/components/util/LazyViewportMount.js\":\"d7b3669a782856b0\",\"/knowledge-medium/pr-preview/pr-1935/src/components/util/LocalDbCorruptionFallback.js\":\"63fd8d5a0d25874c\",\"/knowledge-medium/pr-preview/pr-1935/src/components/util/error.js\":\"6ec10600294508a8\",\"/knowledge-medium/pr-preview/pr-1935/src/components/util/lazyMountRegistry.js\":\"31ccf72e628f2464\",\"/knowledge-medium/pr-preview/pr-1935/src/components/util/suspense.js\":\"12f7b65f0d51c9d8\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/CreateWorkspaceDialog.js\":\"b0b02b881af3db70\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/PendingInvitations.js\":\"9b726850fb1da113\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/SyncProgress.js\":\"78c5ec47774b280e\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/UnlockProgress.js\":\"d2a3d51b0f458d92\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/WorkspaceKeyGate.js\":\"5ebc7fad540ba9c4\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/WorkspaceSettingsDialog.js\":\"52939f00d9941789\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/WorkspaceSwitcher.js\":\"9953865d520e3e1a\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/WorkspaceSyncGate.js\":\"529b1273306efa41\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/conversion/ConversionFlow.js\":\"e89a45df99fdfaab\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/conversion/ConversionFlowHost.js\":\"5392cf81cdaeb147\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/conversion/EncryptionSection.js\":\"1ecdc970c9e9804b\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/conversion/attachmentPrompts.js\":\"cd825a05271b5898\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/conversion/bundleFolderPrompts.js\":\"79312440f28874ae\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/conversion/conversionFlowDeps.js\":\"156c613c2a75b3b0\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/conversion/conversionFlowStore.js\":\"812c98c96a0f0273\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/conversion/flowUi.js\":\"52e9c90143edf741\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/conversion/useConversionRun.js\":\"a52d0f5b9cbf11db\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/keyUi.js\":\"c100d76ac9c9ad29\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/useCloseOnKeyLoss.js\":\"c67939d8ff82fbec\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/useCloseOnServerE2ee.js\":\"fb779b16c853d7a8\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/workspaceUnlocked.js\":\"7295e0a63f7d1e42\",\"/knowledge-medium/pr-preview/pr-1935/src/context/backgroundSubtree.js\":\"2dfd7061854c354d\",\"/knowledge-medium/pr-preview/pr-1935/src/context/block.js\":\"3dbeacfe9264e3e0\",\"/knowledge-medium/pr-preview/pr-1935/src/context/layoutWsContext.js\":\"e72111a84dc63991\",\"/knowledge-medium/pr-preview/pr-1935/src/context/propertyDisplay.js\":\"dbcbf50b8fdea2b1\",\"/knowledge-medium/pr-preview/pr-1935/src/context/repo.js\":\"7cb7dd39272fe9f4\",\"/knowledge-medium/pr-preview/pr-1935/src/data/aliasClaim.js\":\"d3b09b2f38cb014e\",\"/knowledge-medium/pr-preview/pr-1935/src/data/aliasSeatNamespace.js\":\"9cb1dbe5e1ac3b2e\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/blockData.js\":\"28e7f3e5bef2e49c\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/blockType.js\":\"10ca1fb583fb1270\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/changeScope.js\":\"475c66071747c137\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/codecs.js\":\"dbcaca43c7abd625\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/derivedData.js\":\"943c931121a393fb\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/errors.js\":\"6bbaa0a6aab7000e\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/events.js\":\"04f087f7ea3231d6\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/handle.js\":\"46ece9e42576ac65\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/index.js\":\"c158eb0b245af393\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/mutator.js\":\"fed5c4c3d0fd07a5\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/processor.js\":\"58ea9ea89a2df29d\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/propertySchema.js\":\"9d2edfbdf61565ff\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/query.js\":\"a12b3c98fbd180fe\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/sameTxProcessor.js\":\"a74967edcee2bde1\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/schema.js\":\"46ece9e42576ac65\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/tx.js\":\"46ece9e42576ac65\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/typedBlockQuery.js\":\"0d610cb3f72d5c07\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/user.js\":\"e5d6017bc6a911ed\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/valuePresetCore.js\":\"9d62e47d0be51962\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/valuePresets.js\":\"0ef93dbcee50c43e\",\"/knowledge-medium/pr-preview/pr-1935/src/data/attachmentCleanerIOVerb.js\":\"e56d270c8ad03011\",\"/knowledge-medium/pr-preview/pr-1935/src/data/block.js\":\"b3267303473217cb\",\"/knowledge-medium/pr-preview/pr-1935/src/data/blockCache.js\":\"74188b8683946177\",\"/knowledge-medium/pr-preview/pr-1935/src/data/blockId.js\":\"321373a4f09f73a3\",\"/knowledge-medium/pr-preview/pr-1935/src/data/blockLiveness.js\":\"1aa80562effeb0f4\",\"/knowledge-medium/pr-preview/pr-1935/src/data/blockMerge.js\":\"ae4511e412088ae4\",\"/knowledge-medium/pr-preview/pr-1935/src/data/blockSchema.js\":\"21bdbe96a300c40e\",\"/knowledge-medium/pr-preview/pr-1935/src/data/blockTypeLookup.js\":\"1f08e41c10065d84\",\"/knowledge-medium/pr-preview/pr-1935/src/data/blockTypes.js\":\"0a483029d80d27f9\",\"/knowledge-medium/pr-preview/pr-1935/src/data/childrenView.js\":\"b5dcd83f6035b48d\",\"/knowledge-medium/pr-preview/pr-1935/src/data/clientContext.js\":\"e95d861f7c7722a1\",\"/knowledge-medium/pr-preview/pr-1935/src/data/dbFileSiblings.js\":\"2fd9dc8c6762a64a\",\"/knowledge-medium/pr-preview/pr-1935/src/data/definitionSeeds.js\":\"3c792340a29cd2ba\",\"/knowledge-medium/pr-preview/pr-1935/src/data/derivedIds.js\":\"1254e50859eedd5b\",\"/knowledge-medium/pr-preview/pr-1935/src/data/drawnSubtree.js\":\"f4cea661e358cf6f\",\"/knowledge-medium/pr-preview/pr-1935/src/data/facetBridge.js\":\"12f042159c2795e4\",\"/knowledge-medium/pr-preview/pr-1935/src/data/facets.js\":\"461fe1a0483805d7\",\"/knowledge-medium/pr-preview/pr-1935/src/data/globalState.js\":\"616d7aefe006b179\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/aliasClaimRederiveProcessor.js\":\"40220f43cd4924ec\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/ancestorBatch.js\":\"59dd63fb97961c1d\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/blockTypeTypeifyProcessor.js\":\"b653aea6f4dee3c7\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/clientSchema.js\":\"94b590b82f9b35fc\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/commitPipeline.js\":\"4b8e20897c18dc5e\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/devAssertions.js\":\"f648c0937f766bee\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/firstSync.js\":\"2e9fb977394cf081\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/freshInitialLoad.js\":\"a2683e394893cf42\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/graphBackfillClaim.js\":\"626945425e89806b\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/handleStore.js\":\"e71224443f6f694a\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/idleMarkerJobs.js\":\"6fe440eed1c63f15\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/initialDownload.js\":\"f1d69e58ef812558\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/initializeClientDatabase.js\":\"df6c1d91d08aab0e\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/jsonCanonical.js\":\"7f56c123f1d3ff3d\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/kernelInvalidation.js\":\"869b0b9fec273bf7\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/kernelProcessors.js\":\"5be22eef450ce3b3\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/kernelQueries.js\":\"87ce867fbc301524\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/mergeTypeMembershipProcessor.js\":\"68e0e6da2e886c69\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/normalizeReferencesProcessor.js\":\"ad814c8d363aea6c\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/poolInstrumentation.js\":\"8d2fb4d934d6bd97\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/processorRunner.js\":\"b6f226d19a48a398\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/propertyCellBackfill.js\":\"b76912c5b3642044\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/propertyChildMint.js\":\"b382afb1a15fd254\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/propertyChildrenProcessor.js\":\"37e086c8813b1cae\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/propertyDefinitionChangeProcessor.js\":\"c6c9bdd7182d2b19\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/propertyDefinitionSynthesis.js\":\"76b7334f7a04a291\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/propertyKeyScan.js\":\"0dada41c412b40e2\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/propertySchemaResolution.js\":\"7e4d2e0aa046cbc1\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/propertyValueEdits.js\":\"04966998e929c7ad\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/raiseProtocol.js\":\"765f0f2f63805e45\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/readBatch.js\":\"b76fcc601bb4c810\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/refProjection.js\":\"8d76bbd5faa5158a\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/referenceTargetLookups.js\":\"77496295e8166a70\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/referenceTargetProcessor.js\":\"55e88355623f3c01\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/replayMerge.js\":\"48dd4c8cb5bdb448\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/sqlBinds.js\":\"f10b58a3b18078ad\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"7f66b44f917f692d\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/syncObserver/arrivalProcessors.js\":\"57bdaacec22e2f05\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/syncObserver/invalidate.js\":\"c476b7ae628a343a\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/syncObserver/materialize.js\":\"9f046f43981eae20\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/syncObserver/observer.js\":\"0abccd377a7d754e\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/syncObserver/reconcile.js\":\"b4f041c8d3d13f36\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/timingMetrics.js\":\"cbe3a1403e0b6920\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/treeQueries.js\":\"5b7b3111ef96203b\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/txEngine.js\":\"3d2bd82a2a4fa4a3\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/txSnapshots.js\":\"e741a164e31da04d\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/typedBlockQuery.js\":\"be2c918774b41431\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/undoManager.js\":\"3d20f22496d03ffa\",\"/knowledge-medium/pr-preview/pr-1935/src/data/invalidation.js\":\"51475081565120f8\",\"/knowledge-medium/pr-preview/pr-1935/src/data/kernelDataExtension.js\":\"73f2d038508c2ed7\",\"/knowledge-medium/pr-preview/pr-1935/src/data/kernelPage.js\":\"676eb58bbb1dfcfe\",\"/knowledge-medium/pr-preview/pr-1935/src/data/kernelValuePresetCores.js\":\"e5640097013761c5\",\"/knowledge-medium/pr-preview/pr-1935/src/data/localDbCorruptionSignal.js\":\"324d054fbe4187cd\",\"/knowledge-medium/pr-preview/pr-1935/src/data/localDbStorage.js\":\"d3dce77056b62217\",\"/knowledge-medium/pr-preview/pr-1935/src/data/localDbVfs.js\":\"ee4e805c5db8390e\",\"/knowledge-medium/pr-preview/pr-1935/src/data/localSchema.js\":\"ab3dd19167179941\",\"/knowledge-medium/pr-preview/pr-1935/src/data/maintenance.js\":\"da2e52142eed9321\",\"/knowledge-medium/pr-preview/pr-1935/src/data/mergeProperties.js\":\"90e77604abec6729\",\"/knowledge-medium/pr-preview/pr-1935/src/data/metricsConsoleHook.js\":\"eb58b378b61d3157\",\"/knowledge-medium/pr-preview/pr-1935/src/data/migrationsPage.js\":\"756783c33793cddb\",\"/knowledge-medium/pr-preview/pr-1935/src/data/mutators.js\":\"ff31c59b94871702\",\"/knowledge-medium/pr-preview/pr-1935/src/data/orderKey.js\":\"7f3293c590ea81d5\",\"/knowledge-medium/pr-preview/pr-1935/src/data/orderKeyPlacement.js\":\"fe137583b62addcd\",\"/knowledge-medium/pr-preview/pr-1935/src/data/outlineSurface.js\":\"5f43af3179420e61\",\"/knowledge-medium/pr-preview/pr-1935/src/data/pendingEditorContent.js\":\"4db5c16c138f50a0\",\"/knowledge-medium/pr-preview/pr-1935/src/data/pendingUploadsSql.js\":\"1442272d414751f4\",\"/knowledge-medium/pr-preview/pr-1935/src/data/pluginStateExtensions.js\":\"317263be8eaa7b68\",\"/knowledge-medium/pr-preview/pr-1935/src/data/powerSyncLogger.js\":\"dddf93a59d11115a\",\"/knowledge-medium/pr-preview/pr-1935/src/data/projectorRuntime.js\":\"83a393b459cc4313\",\"/knowledge-medium/pr-preview/pr-1935/src/data/properties.js\":\"bc55607766678508\",\"/knowledge-medium/pr-preview/pr-1935/src/data/propertiesPage.js\":\"9a4a3f2980796d00\",\"/knowledge-medium/pr-preview/pr-1935/src/data/propertyChildren.js\":\"f33d26ffabd27500\",\"/knowledge-medium/pr-preview/pr-1935/src/data/propertyDefinitionFanout.js\":\"b981d7101c296f9d\",\"/knowledge-medium/pr-preview/pr-1935/src/data/propertyDefinitionMetadata.js\":\"1f8b88f5bdbcb58e\",\"/knowledge-medium/pr-preview/pr-1935/src/data/propertyDefinitionRegistry.js\":\"fdde89bf8f3c4374\",\"/knowledge-medium/pr-preview/pr-1935/src/data/propertyDisplayMode.js\":\"28f67aa2efddee0a\",\"/knowledge-medium/pr-preview/pr-1935/src/data/propertyRowCreation.js\":\"990c98511709991b\",\"/knowledge-medium/pr-preview/pr-1935/src/data/propertySchemaCreation.js\":\"a748c5bec2a62895\",\"/knowledge-medium/pr-preview/pr-1935/src/data/propertySeeds.js\":\"facbb5d0d75e6dc0\",\"/knowledge-medium/pr-preview/pr-1935/src/data/recentsPage.js\":\"22554daf0ed82ae6\",\"/knowledge-medium/pr-preview/pr-1935/src/data/refTargetComparableProperty.js\":\"f64b3d6e920e1864\",\"/knowledge-medium/pr-preview/pr-1935/src/data/referenceBlock.js\":\"028ff62e75884940\",\"/knowledge-medium/pr-preview/pr-1935/src/data/rejectedUploads.js\":\"5d4aa0ac3cb48660\",\"/knowledge-medium/pr-preview/pr-1935/src/data/releasePowerSyncConnection.js\":\"a6d992baf9284f53\",\"/knowledge-medium/pr-preview/pr-1935/src/data/repo.js\":\"e07ff586a9f66905\",\"/knowledge-medium/pr-preview/pr-1935/src/data/repoProvider.js\":\"a4aef5bde46031ae\",\"/knowledge-medium/pr-preview/pr-1935/src/data/rowProperty.js\":\"a188525a22b5ab95\",\"/knowledge-medium/pr-preview/pr-1935/src/data/searchFilter.js\":\"581b8c1c0a672a9c\",\"/knowledge-medium/pr-preview/pr-1935/src/data/seedIdentityLedger.js\":\"88b71d18b9db97ac\",\"/knowledge-medium/pr-preview/pr-1935/src/data/stateBlocks.js\":\"46cbefc4275d5ff7\",\"/knowledge-medium/pr-preview/pr-1935/src/data/structuralEditPolicy.js\":\"75a3743e2a5575de\",\"/knowledge-medium/pr-preview/pr-1935/src/data/structuralInsert.js\":\"43ef5fbbae00aaef\",\"/knowledge-medium/pr-preview/pr-1935/src/data/subtreeDelete.js\":\"0d32b9107bd9308a\",\"/knowledge-medium/pr-preview/pr-1935/src/data/syncStreamLock.js\":\"9ebefe54f8461c69\",\"/knowledge-medium/pr-preview/pr-1935/src/data/syncedTableSqlRecognizer.js\":\"7eade59adc57b346\",\"/knowledge-medium/pr-preview/pr-1935/src/data/syncedTableWriteGuard.js\":\"b7726817b75e4785\",\"/knowledge-medium/pr-preview/pr-1935/src/data/targets.js\":\"d70b6cd374f8361f\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typeColors.js\":\"95d7ce5285b6b216\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typeDefinitionMetadata.js\":\"b3457df49484a031\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typeDefinitionRegistry.js\":\"0c9477443aea6d5c\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typeExtraction.js\":\"4b0b05e4110e14f7\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typeInitialValues.js\":\"2700c16b1ccceae4\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typePropertyGroups.js\":\"dd7a49f618ccc093\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typeSeeds.js\":\"e6e1d2b7b8f3e192\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typeTagger.js\":\"83a351bfd6728147\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typedRecords.js\":\"46981971fa7c7a04\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typesPage.js\":\"e26d950846be0121\",\"/knowledge-medium/pr-preview/pr-1935/src/data/userPrefs.js\":\"69130b1b41e52bbf\",\"/knowledge-medium/pr-preview/pr-1935/src/data/userSchemasService.js\":\"d3f0412559ea0d84\",\"/knowledge-medium/pr-preview/pr-1935/src/data/userTypesService.js\":\"afa1e95cce9340cd\",\"/knowledge-medium/pr-preview/pr-1935/src/data/valuePresetRegistry.js\":\"ca8bd6aa5eabfbb3\",\"/knowledge-medium/pr-preview/pr-1935/src/data/visibleChildren.js\":\"f147647357652a28\",\"/knowledge-medium/pr-preview/pr-1935/src/data/workspaceConversion.js\":\"631fa3865cac3ea7\",\"/knowledge-medium/pr-preview/pr-1935/src/data/workspaceFirstSync.js\":\"c3a7ea35d2f7e749\",\"/knowledge-medium/pr-preview/pr-1935/src/data/workspaceIdNamespace.js\":\"19ed05a901f32c0a\",\"/knowledge-medium/pr-preview/pr-1935/src/data/workspaceSchema.js\":\"21ff09eae4cfc06d\",\"/knowledge-medium/pr-preview/pr-1935/src/data/workspaces.js\":\"d1ef74a2e2e9645d\",\"/knowledge-medium/pr-preview/pr-1935/src/data/writeAheadLog.js\":\"a7b1bd2346e871cf\",\"/knowledge-medium/pr-preview/pr-1935/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/BlockPasteShellDecorator.js\":\"bd634324a8098582\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/atTrigger.js\":\"609151f8a80dff68\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/autocomplete.js\":\"e619c3d3fd6d6c6f\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/codeMirrorExtensions.js\":\"3b7de36bffff7bb3\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/contentFlush.js\":\"bbded0caa1e1ce1f\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/defaultInteractions.js\":\"90aebf5e8637d401\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/editSettleSignal.js\":\"321325feabedcf41\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/insertImage.js\":\"9a3df62ee29a35bf\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/referenceCompletionRange.js\":\"cc3d9c3f0e3e510e\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/referenceTargetTypes.js\":\"23c543e0b82f7ac7\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/syntaxContext.js\":\"0a7895b11ece5b5c\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/triggerMatch.js\":\"5431ebcf4c6c4e87\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/AppRuntimeProvider.js\":\"5ac17bed9c2a5b23\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/BlockFocusShellDecorator.js\":\"4d718d31bf8c0c73\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/ExtensionRenderBoundary.js\":\"985b3fd53d238567\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/PanelContentRecovery.js\":\"abbbc1ee57278046\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/apiCatalog.js\":\"56b0f198b7585ca4\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/appRuntimeController.js\":\"9fa941fd4bc3fa41\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/approveExtensionHere.js\":\"a30f9f68f8fc1c64\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/armedCutAppMount.js\":\"fea595f8ff404a81\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/batchableKeyedStore.js\":\"bb683f0b2f2ee074\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/blockInteraction.js\":\"964461f36691bade\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/blockSelectionAction.js\":\"7b2a43036f01bc2b\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/buildApprovalRecord.js\":\"1563a2a2a3d24f0c\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/compileExtensionModule.js\":\"b90db3dd1f366054\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/compiledModuleCache.js\":\"ef138b8f5c6c0ba8\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/continuousGestures.js\":\"d2b017f5828533a8\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/core.js\":\"cb2179d1df7e5022\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/defaultRenderers.js\":\"9304ce5ce20b1d55\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/definitionFanoutAppMount.js\":\"330fc6a552a7016e\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/dialogAppMount.js\":\"b07876bb1fe1e584\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/dynamicExtensionSeeds.js\":\"0e27896896a121e5\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/dynamicExtensions.js\":\"ce9e609468c862df\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/exampleExtensions.js\":\"1c6a02866df48ddd\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/extensionApprovalStatus.js\":\"28f3ade0fd58433d\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/extensionImportPolicy.js\":\"22fcfef4e2909962\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/extensionLoadErrorToast.js\":\"660776b61f4c28db\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/extensionLoadErrors.js\":\"d3b067d6b0a33952\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/extensionLookup.js\":\"742962da157b3e4c\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/extensionToggles.js\":\"8b0a020d5972f0d7\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/extensionUtilitiesCss.js\":\"f3a6d4b5a3de9511\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/kernelPageDeletionGuard.js\":\"8dfbc347d2e7a93e\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/liveRuntime.js\":\"8902672511bd1603\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/normalizeExtensionSource.js\":\"2ea8a9e6fc7ba50f\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/openExtensionsSettings.js\":\"2b62b869d4abcceb\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/overridesCache.js\":\"d727ef9d77ef0b83\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/pluginIds.js\":\"af2e473e7b36eb3e\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/processorRejectionToast.js\":\"3834c493cc5c46ed\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/runtimeActions.js\":\"e7b1b4af800b6edb\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/runtimeContext.js\":\"3ac3894c8d39766d\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/staticAppExtensions.js\":\"e4f16a32ad242066\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/staticDataExtensions.js\":\"2aa5491c19862c7b\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/toastAppMount.js\":\"fedf8f4846dfea70\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/transpileExtension.js\":\"bc1488af07c43848\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/useOverrides.js\":\"3583d25d258e5c3b\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/useShortcutSurfaceActivations.js\":\"6315725819670660\",\"/knowledge-medium/pr-preview/pr-1935/src/facets/discoverToggleTree.js\":\"625517655d25d05b\",\"/knowledge-medium/pr-preview/pr-1935/src/facets/facet.js\":\"b9136fd14ceba435\",\"/knowledge-medium/pr-preview/pr-1935/src/facets/resolveAppRuntime.js\":\"7200b96e51028d99\",\"/knowledge-medium/pr-preview/pr-1935/src/facets/runtimeEvents.js\":\"6b424683e7f0b1fe\",\"/knowledge-medium/pr-preview/pr-1935/src/facets/togglable.js\":\"6974b1844ec38dd3\",\"/knowledge-medium/pr-preview/pr-1935/src/facets/variantFacet.js\":\"c30be5a36b6d2d11\",\"/knowledge-medium/pr-preview/pr-1935/src/facets/verbFacet.js\":\"5f3d3c819e15dda6\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/block.js\":\"19947b59d56d3c71\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/focusedChild.js\":\"54fdba4fddd4f78b\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/propertySchemas.js\":\"b75188f6ba0ab60b\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/typeRegistry.js\":\"c2c39be9a7ab291d\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useAncestorCrumbs.js\":\"d40459b731a3f5fb\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useAutocompleteListbox.js\":\"5692355c6433f6ac\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useDebouncedSearch.js\":\"4b7d65a2ccff2435\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useDebouncedValue.js\":\"f5d8782f1bc48f85\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useFacetValue.js\":\"bfc8dc374983f5cb\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useIsFocalRender.js\":\"c23bb33bfe4e45fd\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useIsReadOnly.js\":\"e5dc2fdbc84fd83c\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useMaterializeBacklog.js\":\"7d7ad60c0074a18e\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useMinuteClock.js\":\"a96310b96a565be5\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/usePanelLayoutProjection.js\":\"37819a54e422bfba\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/usePendingInvitations.js\":\"41cc816328651181\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useRendererRegistry.js\":\"4ca4512a4e6a5964\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useRetainedFieldRows.js\":\"385b39013f6ff450\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useWorkspaces.js\":\"678feecf70575eae\",\"/knowledge-medium/pr-preview/pr-1935/src/lib/utils.js\":\"b44b199ee3bff572\",\"/knowledge-medium/pr-preview/pr-1935/src/main.js\":\"8505ff291ff0f15d\",\"/knowledge-medium/pr-preview/pr-1935/src/markdown/MarkdownImage.js\":\"2c3dcc7fd2fd9ac9\",\"/knowledge-medium/pr-preview/pr-1935/src/markdown/blockSeparators.js\":\"265416d05f8c6449\",\"/knowledge-medium/pr-preview/pr-1935/src/markdown/context.js\":\"e79036a5c52020fa\",\"/knowledge-medium/pr-preview/pr-1935/src/markdown/defaultMarkdownExtension.js\":\"d970ca174fabc2ca\",\"/knowledge-medium/pr-preview/pr-1935/src/markdown/extensions.js\":\"7aafd97b547cf3ec\",\"/knowledge-medium/pr-preview/pr-1935/src/markdown/renderMarkdownHtml.js\":\"40c0e5dc1201b4e4\",\"/knowledge-medium/pr-preview/pr-1935/src/minimal-editor.js\":\"80cb42a473e58e3c\",\"/knowledge-medium/pr-preview/pr-1935/src/paste/armedCut.js\":\"5059ff3d3e6de0bc\",\"/knowledge-medium/pr-preview/pr-1935/src/paste/captureMediaVerb.js\":\"0d14c736f315c857\",\"/knowledge-medium/pr-preview/pr-1935/src/paste/clipboard.js\":\"0801f800d2a8a912\",\"/knowledge-medium/pr-preview/pr-1935/src/paste/decision.js\":\"34c8c2676aeb0e73\",\"/knowledge-medium/pr-preview/pr-1935/src/paste/operations.js\":\"33fbe4029f41f83d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/account-header/AccountHeaderItem.js\":\"c0498618466096ff\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/account-header/index.js\":\"59ea3891299d1795\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"907a65a3834f6fc0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/askAgent.js\":\"45f71fc3e5c6085b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/askedStore.js\":\"7bc8536e9d44ad6c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"2a877348adbba64e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/chipState.js\":\"a8faa2674b9d4139\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/dataExtension.js\":\"19eae59792159555\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/index.js\":\"153074df108f9462\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"1c1b696782528602\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/retryAgent.js\":\"9af0cbc9022c81f5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/schema.js\":\"36a562137dc28024\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/AgentTokensDialog.js\":\"75735815940225db\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/BridgePairingDialog.js\":\"3840ebdec2817e80\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/addMedia.js\":\"56d93c55de477307\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/backlinks.js\":\"03bdfb869dc6724f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/block.js\":\"18800666d17f9fcb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/context.js\":\"ebb9ed93d203c8c8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/displayIds.js\":\"4fc8c86b9fbecc60\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/index.js\":\"170cb79e2d04141f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/outline.js\":\"388c0937d8cdb713\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/properties.js\":\"9218191053d540f6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/refs.js\":\"594a37090fb499a1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"92feb24afa6a4c25\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/search.js\":\"48e80a4dca5e89e9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/shared.js\":\"df541cb113281a09\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"ab496521ec83e1b6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/text.js\":\"9a2334217b285cea\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentWrites.js\":\"7475e17ab43d2b3b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/authoringCatalog.js\":\"8099311fc696e2c2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/blockRefTargets.js\":\"9ec0eb4354d86fe8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/bridge.js\":\"7714bb39cd7b19c8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/bridgeLoop.js\":\"5a8e8dff483cf617\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/changeHistory.js\":\"840893eaa4e86686\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/commands.js\":\"9a8d034845bf5992\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/commentsCommands.js\":\"4aabdf6cded535ac\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/dataExtension.js\":\"303dc7481c94191e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/dataModelGuide.js\":\"faccb832bc166662\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/dayPropertyInputs.js\":\"7dab9b6738471153\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/describeRuntime.js\":\"65f521cfc98b045f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/extensionLint.js\":\"04f27b9079f6de30\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/grainAudit.js\":\"88a270d3ac3a79ee\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/healthCommand.js\":\"e4c91131538b0103\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/index.js\":\"accb047196816d94\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/presetIdentity.js\":\"fc70024ecf62e31c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"8082886e48bb294b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/readMedia.js\":\"3f724cac69e5d363\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/schema.js\":\"17d8d224e56a307f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/serialization.js\":\"1e2713566d2479d1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/targets.js\":\"a1cc3633f09f1229\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/tokens.js\":\"be5c238e90325b10\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/watchEvents.js\":\"76bd848d2d0b0967\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/workspaceGuard.js\":\"21552569c38da9cb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/writeCommands.js\":\"417908221c036199\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/alias/AliasCollisionToast.js\":\"2ae636a865dba7fc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/alias/DuplicateNameBanner.js\":\"dab29ab3ade88b01\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/alias/collisionMerge.js\":\"5011fac742784d53\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/alias/dataExtension.js\":\"e5d613ac7c4e093b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/alias/index.js\":\"3df16dd9569b29c2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/alias/mergeCollisionAction.js\":\"9c5a05eba65dc827\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/alias/pageStyling.js\":\"c7a77ad56470c2f3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/alias/rejectionToast.js\":\"bda2042103c96a50\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/alias/syncProcessor.js\":\"07166a4c9bd6795f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/actions.js\":\"b423bec3ce55737a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/addComment.js\":\"f43ac299352812a5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/anchor.js\":\"9185102897459a18\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/anchorState.js\":\"e94c78d3543044aa\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/commentLinks.js\":\"75362a4ae17289cc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/commentTargetPicker.js\":\"de896faedc559e81\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/confirmThreadDeletion.js\":\"6c96213d023ff8d9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/container.js\":\"088524defbabdf04\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/dataExtension.js\":\"b8d5f60a18ae1444\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/deleteComment.js\":\"3cb3af778627d8f6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/highlights.js\":\"28fb3142a396bb25\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/index.js\":\"e658d1e713d4c208\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/linkedCommentsPill.js\":\"8072e81c22d6ebc1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/margin.js\":\"9de7c6d8b9e24ccc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/marginAnchorLinks.js\":\"ea466ec74b7492d4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/marginSchema.js\":\"96373cbe2e23e0fd\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/newComment.js\":\"9070229c78a1000f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/placement.js\":\"1d076e874a9a369f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/queries.js\":\"718c05e4e68e3b5a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/quotePosition.js\":\"182da08615bc195d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/quotedIn.js\":\"f150999190ff4e08\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/quotedRange.js\":\"a8f58dbcf1b514d4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/rangeRefs.js\":\"d0c759f59c442eff\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/readHighlights.js\":\"51af96a04ab41eba\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/readSelection.js\":\"742d8c5bb049ba38\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/readSelectionUi.js\":\"3a33d9aca8717160\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/reanchor.js\":\"b4841a0d6934fa76\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/schema.js\":\"a86a56e0c29555c1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/scope.js\":\"88487b54d4b46a1c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/scopeThreads.js\":\"3840f900057b5311\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/splitRetarget.js\":\"11d802ee21d2dd01\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/suggestionCard.js\":\"8cde2eb4f0080532\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/suggestions.js\":\"fdbf12919aae708d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/summaries.js\":\"6c3d57c494c0bcbe\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/summaryBatch.js\":\"c5738cae91175aa8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/surface.js\":\"58adaf567cff5675\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/threadNavigation.js\":\"4f1fbdd70ade2547\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/threads.js\":\"46d4f41198f52d05\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/ui.js\":\"5f35f64728a2ae81\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/uiStore.js\":\"dde0c5e33c80d3be\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/app-intents/appIntents.js\":\"bf77c779c3d232fb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/app-intents/index.js\":\"c882358d49ba0ca3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/app-update-prompt/index.js\":\"346b3bf287aae610\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/app-update-prompt/status.js\":\"4389064afe64b555\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"f6bcd8d47c69fc94\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/MediaBlockRenderer.js\":\"454f442b0748fb46\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/MediaDownLaneReplicator.js\":\"14c3eb31c5a9cd61\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/MediaUploadReconciler.js\":\"56794d10b565a8c5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/assetDownLane.js\":\"5a1704c831900d72\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/assetResolver.js\":\"b54240a025c29749\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/assetUpload.js\":\"865c2a9e23a07ffd\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/attachmentCleanerIO.js\":\"4879de1056852f51\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/audit/supabaseAuditIO.js\":\"a678b9519dd0913e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/blobStore.js\":\"bdc506ba8cf44e21\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/browserMedia.js\":\"f3934e7f29e12583\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/byteStore.js\":\"ba0a8127b3389554\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/cleanerIO.js\":\"9f9426adb30ff28d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/cleanupAttachments.js\":\"e9f4ff0924cf7a4d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/dataExtension.js\":\"bd69c50164a62082\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/downLane.js\":\"9db1445d9ac65d2f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/index.js\":\"27ed3b2e02d55cb3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/insertImageContribution.js\":\"2843c5f42e99cf1c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/laneArming.js\":\"65f165ad79742b15\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/laneLock.js\":\"84373f0aef6e40c9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/mediaBlock.js\":\"9914f333e75c9923\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/mediaCapture.js\":\"9a473f91efb7fcf4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/mediaLanes.js\":\"77de868eeca5e1e1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/mediaViewers.js\":\"38db1bc8a9887b99\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/mediaViewersFacet.js\":\"c2ab69cf79b4d0b8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/pasteCapture.js\":\"2f060fae4a72fc3f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/resolver.js\":\"efa64a1aafc08df5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/retryUploadsAction.js\":\"a1ca5c4f3c6a4f7c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/storagePaths.js\":\"1a6da3e0d18d1b62\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/uploadDrain.js\":\"79fd97b1d88f616a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/uploadLaneStatus.js\":\"dff455f451e598e9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/uploadReconcile.js\":\"d09f24b966bbbb4b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/uploadRecovery.js\":\"5e4f6be652f67854\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/uploadStore.js\":\"7f297ec2ea648679\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/useAssetObjectUrl.js\":\"4b2c691b94ced650\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"157ac1f26b884d43\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks-view/BacklinksViewSection.js\":\"a7acd3a9b9336ebe\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks-view/facet.js\":\"8ead0df7606bb864\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks-view/index.js\":\"dea21b1a2be3571d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks-view/prop.js\":\"17b0138de9031612\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/BacklinkFilters.js\":\"90b2dfb6fc124071\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"f456e5166876b2d6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/BlockEntry.js\":\"30ef3910217fb285\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/LinkedReferences.js\":\"4c101ef1255e5300\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"dd6da0a061c4da2d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/dailyNoteDefaults.js\":\"16c8464561aed98d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/dataExtension.js\":\"ceae681e80d40b84\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/edgeExclusions.js\":\"a681a185ed8fcaa9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/filterProperty.js\":\"8b2265b813deee7a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/index.js\":\"be06bc2117dd56bf\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"0ddd0be6cf0ad274\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/inline-counts/applies.js\":\"6b2fad70d87e6225\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/inline-counts/countQuery.js\":\"6c73d022cddbc059\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/inline-counts/expansionStore.js\":\"b2942f4edd4ff2c8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/inline-counts/index.js\":\"3dd9de88a1932bb6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"3d677b01a1c6c157\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/presentationInvalidation.js\":\"69bfb3d5e527c041\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/propertyEditorOverride.js\":\"2d3972f4c1a17d03\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/propertyFilter.js\":\"249351fd140b566c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/query.js\":\"a1cb612ec453a6d4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/resolveFilter.js\":\"980d0ed6887169ec\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/sourceBatch.js\":\"45e5686e71b30b59\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/sources.js\":\"6dd2671db57feb88\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/useBacklinks.js\":\"093ae1229f5a1092\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"141653ba79bff805\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/birthday/BirthdayCelebration.js\":\"a5b34782a3ba2c05\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/birthday/BirthdayOverlay.js\":\"c4c3792bce9c02f3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/birthday/gate.js\":\"ff408e95924349e5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/birthday/index.js\":\"0a26ed1b54083f73\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/birthday/wolfTheme.js\":\"7fc4d12a6f15c662\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-drag/BlockDragLayer.js\":\"aeca79c128bcc88c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-drag/dragController.js\":\"1067e6551aa4e3a7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-drag/dropTarget.js\":\"7b30f47ca85951eb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-drag/index.js\":\"d47bc97eb919a26e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-drag/projection.js\":\"fc6433b467e55fab\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-info/BlockMetaCard.js\":\"fbe6cbdf5ed85762\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-info/index.js\":\"72ed34f9f24b012e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-tagging/AddTagDialog.js\":\"c5e500dfb91a7df3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"f9c603c2425ca6eb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-tagging/TagNameIssueHint.js\":\"83e43eb3134754ff\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-tagging/addTagAction.js\":\"e77a188bd5951af7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-tagging/appendTag.js\":\"181265e19912867c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-tagging/config.js\":\"fe9885e1d9960024\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-tagging/dataExtension.js\":\"d81c275079eb3441\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-tagging/index.js\":\"893ad830dca64422\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-tagging/propertyEditorOverride.js\":\"27dc006dc93c2036\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/breadcrumbs/BreadcrumbList.js\":\"431d6517431fcf5b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"4c40fbb76a45b5c9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/breadcrumbs/Breadcrumbs.js\":\"79f4e6ae4cfe69c8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"b7a95215d4b7ec90\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"b3cdbd84c8151d11\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/breadcrumbs/index.js\":\"9e90582d8457bce3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"8a9d5255857738cf\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/CharacterCountItem.js\":\"ee62e70cc4d2ccaa\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/ProfilePropertyEditor.js\":\"817a11e8118ee723\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/actions.js\":\"9823a6b409580e20\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/blockType.js\":\"6de8d418083a4f57\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/charCount.js\":\"cd4df4dcd3511958\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/dataExtension.js\":\"a0c87996484fd80f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/index.js\":\"464ea20ad403003b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/profiles.js\":\"97fa770385481cad\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/properties.js\":\"db253134809992b1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/subtree.js\":\"abe316ad52265be5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/textCounts.js\":\"7751db88437adf0c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/colemak-keybindings/index.js\":\"044fd6c697343604\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/command-palette/CommandPalette.js\":\"ed95ee8ef40b0a32\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/command-palette/HeaderItem.js\":\"d601b2310cda760a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/command-palette/context.js\":\"00fa8a6e70c73da8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/command-palette/index.js\":\"53aa7f273362a6db\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/command-palette/selection.js\":\"3c14190e01a328a5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/command-palette/toggleStore.js\":\"ee7d026af8aad860\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/command-palette/useCommandPaletteActions.js\":\"9034a11616b30309\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/ContributorBadges.js\":\"2b30ad383b8a9191\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/ProfilePicture.js\":\"f438b22aea6b52c7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/author.js\":\"01000e0efef0b521\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/codeMirrorExtensions.js\":\"3a9f4e51cf0edaa2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/dataExtension.js\":\"d29f1c2fce11e6a6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/index.js\":\"99e8d3260bed1faf\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/mentionAutocomplete.js\":\"7a9a6786d102a1e2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/processor.js\":\"e52a6faf5a313403\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/profiles.js\":\"892802f20035fca3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/queries.js\":\"6d94df1bbe20ad01\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/schema.js\":\"cf5d71c5465ddaca\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/useCommentAuthor.js\":\"99c9eb157175cf47\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"8b256a6f1f06831a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/cursor-follows-scroll/followOrigin.js\":\"4ea7ce4f116c56cf\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/cursor-follows-scroll/index.js\":\"4ac8d0fa1e6d8339\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"649bef6b42b472bb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"f8f1de2b852fd6a5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/CalendarGrid.js\":\"6f91aa5ffdef28ed\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/DailyNotePicker.js\":\"b1a58ff26a6e18e9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"9f7c72d43bb1d0bb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/DateNavDecorator.js\":\"cfba85014352b0dd\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/DateScrubOverlay.js\":\"650872ba000baa0d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/DayPropertyControl.js\":\"a3fdc80b1e94bc25\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/DayValueReferenceControl.js\":\"65b2effa25e2c7cf\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/HeaderItem.js\":\"df796b38974bc954\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/ReschedulePicker.js\":\"83a41b588e4f9383\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/SpreadDatesDialog.js\":\"3720f51c9dd866a7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/actions.js\":\"700bc5c2fde3a804\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/blockDateAdapter.js\":\"394a3176aef3b65f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/calendar.js\":\"81b8626761d90804\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/dailyNotes.js\":\"7543f3b5333251e5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/dataExtension.js\":\"9365b208f5937ed8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/dateScrubActions.js\":\"7aee600a406ee451\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/dateScrubGesture.js\":\"95d0f4ac94b37b37\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/dateScrubGestureActions.js\":\"21a00315d6dafca6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/dateScrubRecognizer.js\":\"7ce69de9eac31fea\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/dayProperty.js\":\"1a91d905d9000892\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"4893df3a54a6e6cf\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/deletionGuard.js\":\"e8e4b5226395f629\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/dueQuery.js\":\"64737cf387f4376d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/index.js\":\"8075e520acad7edc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/landing.js\":\"6aac7ae58d975c33\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/localSchema.js\":\"ee81d2c0a45c9111\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/referenceDateAdapter.js\":\"0e1c29f09fc92238\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/rescheduleAction.js\":\"13f9f852d3d22793\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/schema.js\":\"eefedadbdc1cdf9c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/spreadBlockDates.js\":\"3933593bfe577e40\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/spreadDatesAction.js\":\"b1199538f46782d5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/today.js\":\"b76054e507313e76\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"3609ebac425c47d2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"a1c8083d5bcd8a72\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/audit.js\":\"b65da5c9a92e28df\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/auditAction.js\":\"3b94d1d943f45efd\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/auditRanges.js\":\"b59b0ddc6e9c18c9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/diagnosticsSource.js\":\"abcb8d70f2bd72f6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/divergenceScan.js\":\"98311078f9bb7c0f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/index.js\":\"925b4456a6fd5d23\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/propertyChildrenChecks.js\":\"bb9fabd6ad7a37a9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/referencesMirror.js\":\"d9d27e06e13144ec\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/rowJson.js\":\"0366387fb95ee9fd\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/schedule.js\":\"1e13b5f8bd3b460b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/store.js\":\"46b810d14b482662\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-maintenance/action.js\":\"3f878cf098e7a78d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-maintenance/index.js\":\"53aa91a3d520ca23\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-maintenance/plugin.js\":\"eea892cbe3727575\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"0de7cce743dffc39\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/actions.js\":\"3528113106eb90bc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/changeMarker.js\":\"734d7ef2a5906fd4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/diagnostics.js\":\"c464f33047e1926c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/fileSystemAccess.js\":\"409e55384c4ece80\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/filenames.js\":\"f1a0791d257f7e98\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/index.js\":\"835f9223457b4d11\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/mirror.js\":\"9b5827a4c665acad\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/runLock.js\":\"94db2369f6568cea\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/runtimeHealth.js\":\"873d679dbe5998b7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/schedule.js\":\"67ae0101cfcaae79\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/store.js\":\"a6f1726423b56612\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/default-themes/index.js\":\"e0688fd970c1f7eb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/default-themes/themes.js\":\"34bc1cf76d77aceb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/diagnostics/facet.js\":\"2e715e8e0090a170\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/diagnostics/useDiagnostics.js\":\"fecda0027891d2bf\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extension-prompts/dismissals.js\":\"556aef3e772c6002\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extension-prompts/index.js\":\"6608439165e6d3e2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extension-prompts/status.js\":\"04957c421710d643\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extension-prompts/store.js\":\"7728daa012176e1b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"4e9423d37935266f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extensions-settings/ExtensionsSettings.js\":\"59f1036943aadb35\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extensions-settings/actions.js\":\"5e916504c9fb218a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extensions-settings/config.js\":\"f3581f42ce503fd2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extensions-settings/dataExtension.js\":\"a11c6f0e86626eb3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extensions-settings/effect.js\":\"aeb19be1e2a6d1ac\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extensions-settings/index.js\":\"89fd460ae5214603\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extensions-settings/propertyEditorOverride.js\":\"ffb62b5f8ffe8294\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extensions-settings/useToggleTree.js\":\"fb56b713f1d40f17\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extract-type/ExtractTypeDialog.js\":\"4dad6fbd1574063c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"65654c40aebe533c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extract-type/PropertyShapePicker.js\":\"b3683c37592f9f47\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extract-type/action.js\":\"8250df0606f39634\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extract-type/index.js\":\"8c12fd681c14cf45\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/find-replace/FindReplaceDialog.js\":\"8ed3377d7646a87f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/find-replace/HeaderItem.js\":\"898d1758368a4991\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/find-replace/dataExtension.js\":\"099c9f626b2d2781\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/find-replace/index.js\":\"b762e00739a822f6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/find-replace/search.js\":\"fc8257229e6e2288\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/find-replace/toggleStore.js\":\"3bd7e973179d0a2c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/LocationPropertyEditor.js\":\"2662a8e7ddbf0ddf\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/MapView.js\":\"dab275aeecedbe58\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/blockTypes.js\":\"187fe29ffb9a555b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/codeMirrorExtensions.js\":\"3cc4fd5d7af20508\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/createOrFindPlace.js\":\"cd5fa86d65c2dc4a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/currentLocation.js\":\"61c8f294716ea807\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/dataExtension.js\":\"e73382829d1472ae\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/geoContentDecorator.js\":\"10e62311f01c1a4b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/googlePlacesClient.js\":\"288d5ffd58f6b9b8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/index.js\":\"12b7b7f85d29cd24\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/locationsPage.js\":\"89cc50fcd8e53a4f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/mapViewport.js\":\"f4b7555063194efe\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/pickCurrentLocation.js\":\"46ae86977a6f74d0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/placeAutocomplete.js\":\"78a129da9bcee164\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/placeNameCollision.js\":\"14f0aa66460b70a0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/properties.js\":\"9e43f9c2ed43fbcb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/propertyEditorOverrides.js\":\"fa2d71e35c37f48d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/query.js\":\"5a686f468effad20\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/usePlaceSearch.js\":\"0f172dd8ea46ca71\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"552165716ca907fa\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"5a906838456000ef\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"2a91394b23bd3c21\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/config.js\":\"66d078a8d6b05819\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/dataExtension.js\":\"2db092fb067d3cc3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/facet.js\":\"f9d3970abc7e13ae\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/grouping.js\":\"14f6793c9c6030df\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/index.js\":\"5dacfeddcc31317e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"8ef6af32361c3a72\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/query.js\":\"7874ba90f4b9b4dc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/resolveConfig.js\":\"7855e50bf456e008\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"cb87152631d958c0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"1f4ee8ef910effb4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/HtmlDocumentContent.js\":\"5e94d32cbed109a8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/HtmlFrame.js\":\"e7743546fdd5abea\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/actions.js\":\"107df6bb76604265\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/blockType.js\":\"8daeb3524d408c82\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/confirmRunScripts.js\":\"820a9e2d182768e9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/dataExtension.js\":\"345da5c04e49c0d7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/frameAnnotations.js\":\"5235c85e6b342f5e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/frameDocument.js\":\"d0b2314a097ba6c7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/frameTheme.js\":\"21e8ee861bbd31c1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/index.js\":\"208418a5de3ea9b3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/scriptConsent.js\":\"96ac4629c0ce86e5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/sourceMap.js\":\"42052a6be297dfd6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/useDocumentScripts.js\":\"8d92cf9615241a06\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/interaction-metrics/index.js\":\"62dbf1622ea8ab01\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/interaction-metrics/record.js\":\"b2eb8895c92b5ede\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/interaction-metrics/recordStore.js\":\"960a9d3b196f0cd3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/interaction-metrics/responsiveness.js\":\"84403b813a1635be\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/interaction-metrics/schedule.js\":\"7fdca1815a223209\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/interaction-metrics/sessionContext.js\":\"f845894571a93481\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"7c8197ffbc688bcc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"0b79c0374e383b0c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/actions.js\":\"62e3517acf694657\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/config.js\":\"256c5c74de2d1b75\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/dataExtension.js\":\"b0ae596770f44af4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/effect.js\":\"d630fbe30ed3eb18\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/index.js\":\"1b757d56a90e25ca\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/keyCapture.js\":\"2787b4668ebe1b03\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/overrideStore.js\":\"f7df067338554d3d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"d9993d795a32b20c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/left-sidebar/HeaderItem.js\":\"ffca176eb86e201a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/left-sidebar/LeftSidebar.js\":\"a4591400882ddcd8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/left-sidebar/actions.js\":\"17c11702da9f9ece\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/left-sidebar/facet.js\":\"a129378702e8fccb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/left-sidebar/index.js\":\"f3f5257402b1c8ad\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/left-sidebar/shortcuts.js\":\"c044822ad3fc23c9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/left-sidebar/toggleStore.js\":\"283327f818c9f122\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/merge-blocks/MergePicker.js\":\"6812e0d286269494\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/merge-blocks/index.js\":\"5d0749e1ad3f96bf\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/merge-blocks/mergeAction.js\":\"a73ab8dd8f1bb0fd\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/merge-blocks/strategy.js\":\"ffdb7602ba3ae031\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-bottom-nav/Button.js\":\"3e088b1fdb992dbc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"08d1e0a21a679062\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-bottom-nav/defaultItems.js\":\"aca987dcff640245\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-bottom-nav/facet.js\":\"8d55ca91dae8c48b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-bottom-nav/index.js\":\"10e386d0f2b3f319\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"10658ccd604da855\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-keyboard-toolbar/actions.js\":\"f90686e2252ba515\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"ff6e0e5d23279514\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-keyboard-toolbar/facet.js\":\"86e66df6bb8724ea\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-keyboard-toolbar/index.js\":\"57f1c62f7f30619b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/move-blocks/MoveDestinationPicker.js\":\"ac6ca2dd3d75d350\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/move-blocks/blockSubtreeMembership.js\":\"f4b1cc1cd01c7e3b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/move-blocks/contextMenuItem.js\":\"5f390cdf7ac11c0f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/move-blocks/index.js\":\"b6f62e50d4bfe252\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/move-blocks/moveAction.js\":\"8a14475f4cceed3c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/move-blocks/moveBlocks.js\":\"79f0936581258f36\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/move-blocks/selectionAfterMove.js\":\"29df0cfa80927628\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/onboarding/TutorialBanner.js\":\"c5c09685e5bff26e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/onboarding/action.js\":\"0c6790db9fd8c208\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/onboarding/bannerDismissal.js\":\"d138b984b7afac0e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/onboarding/documents/cheatSheet.js\":\"440eef131c45b6d7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/onboarding/index.js\":\"f0298b6c5035c5fd\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/onboarding/keys.js\":\"eb01570ba32708a1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/onboarding/landing.js\":\"792050589bc10991\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/onboarding/outline.js\":\"3deb4ca4f5665990\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/onboarding/seed.js\":\"980d220cddcb282a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/PerfTrendDialog.js\":\"2c7265b5ccc31af4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/analyze.js\":\"215af1283f466e19\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/diagnosticsSource.js\":\"3de454edb757d86e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/index.js\":\"ea0b425908719d6c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/load.js\":\"5311741a9dced957\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/monitorRun.js\":\"32a3d727e8036883\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/schedule.js\":\"f95beae8eb687d7a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/series.js\":\"f15ffa99706899ff\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/store.js\":\"0eb82bf44a01e3af\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/trendAction.js\":\"4f402c9610792b5f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/verdict.js\":\"2122740bd797ec9e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/plain-outliner/clickToEditAction.js\":\"958314f53ece29e9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/plain-outliner/index.js\":\"304f87c4cb1a1c81\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/plain-outliner/interactions.js\":\"0f3411de11805908\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"f46c4b457a8df3e2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/properties-migration/MigrationGate.js\":\"841bc5d699ad272c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/properties-migration/MigrationGateDialog.js\":\"9ade139a4af2130e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/properties-migration/action.js\":\"1ee24734e866de7d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/properties-migration/index.js\":\"d663323d5196d0ec\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/properties-migration/localRunMessage.js\":\"e38224daca900856\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/properties-migration/plugin.js\":\"5e0a35b03e8c126c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/properties-migration/progressReport.js\":\"c1a19f4616406e48\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/properties-migration/sweepProgress.js\":\"bd93905f3148f5a9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/property-rows/FieldRowRenderer.js\":\"d1322c5bfa74d427\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/property-rows/ValueRowRenderer.js\":\"4b74828e84ed9db2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/property-rows/actions.js\":\"7e505628c5402e7c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/property-rows/autocomplete.js\":\"1934fcd180c4814e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/property-rows/fieldRow.js\":\"1a3c45cc0b9accd1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/property-rows/index.js\":\"cc968f327e229160\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/property-rows/referenceWarning.js\":\"5ba53b427c8ebe64\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/property-rows/valueAutocomplete.js\":\"824403f135550e8e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/property-rows/valueSchema.js\":\"17d079f29a859409\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/quick-find/HeaderItem.js\":\"afdb04292746c40c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/quick-find/QuickFind.js\":\"44e0ace6d1fdbfaf\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/quick-find/index.js\":\"cc5cc0a7bd7b523e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/quick-find/recents.js\":\"2e2746aa31f74bfe\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/quick-find/resultItems.js\":\"e8e71ced37bd7b57\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/quick-find/selection.js\":\"ed2bbac33ee3d8c3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/quick-find/toggleStore.js\":\"012356b7393600d7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/recents/HeaderItem.js\":\"d96462b3bef02fd5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/recents/RecentsPageBlockRenderer.js\":\"3dbb86c38f479195\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/recents/grouping.js\":\"2096a1b862f821d9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/recents/index.js\":\"4c127eaf62d18874\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/recents/target.js\":\"4cb857fd5fe726bf\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/codeMirrorExtensions.js\":\"4c7ea71ecb5e7a16\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/contentPrefill.js\":\"a225076f71294eb1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/dataExtension.js\":\"429b58041397d4d3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/index.js\":\"d7a6cc695b219f75\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"0df1b9ac17798bba\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/invalidation.js\":\"1dcb42709bf9a52c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/localSchema.js\":\"b5621fb271f8168b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/markdown/blockrefs/index.js\":\"8599cb1a8418b003\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"c4bb7746fd8859bb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/markdown/index.js\":\"c50bf669f7aa040a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/markdown/referenceNode.js\":\"bd3f90617392fa52\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/markdown/remark-reference-occurrences.js\":\"c34b05e265fc0650\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"4213ffbfc1412882\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/markdown/wikilinks/index.js\":\"7a3e23dd0ead46da\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"220fd31710576ce0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"9a776f84241f3080\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/mergeRetargetProcessor.js\":\"08dbd6f44e5e7cec\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/parseFence.js\":\"6f2fbf87c5f09f8a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/referenceParser.js\":\"43e5372f999d099f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/referenceProjection.js\":\"e56ea8ccdb621d31\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/referencesProcessor.js\":\"733635a00b438fbe\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/renameProcessor.js\":\"aa7eb8d471ec819e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/spanReplacement.js\":\"c836512e6bf2cde6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/rich-paste/htmlToOutline.js\":\"2399cef2b6047558\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/rich-paste/index.js\":\"b061fb0fe1c4a7f7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/rich-paste/normalizeClipboardDom.js\":\"5096408a42bf09b0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/rich-paste/pasteDecision.js\":\"be86aadee32b313c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/action.js\":\"cd28c4bc7ac7d41f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/blockIds.js\":\"80981c3d625fb2cb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/content.js\":\"07f5eb166e490464\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/effect.js\":\"75edae867393437a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/ids.js\":\"fdad35b4f0606ab0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/import.js\":\"754642b4e27f1ae2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/index.js\":\"986fadd45c15cb73\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/plan.js\":\"cb904d08bf30d36a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/plugin.js\":\"8bc3d209e9c81285\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/promotion.js\":\"fc8f82de33778dd3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/properties.js\":\"af5dd4836d3a1b81\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/references.js\":\"dcd951122d4659c9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/report.js\":\"14d5844849ec925c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/roamMemo.js\":\"e8e3ba2a2d33e093\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/runtime.js\":\"5eaa6d0ac7fe1758\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/schemaReconciliation.js\":\"b58b3b708cc60fa7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/srsMarkers.js\":\"e9563db30479f16e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/todo.js\":\"8fa0aaa11188807a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/typeCandidates.js\":\"b8ba163989ea9e1b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/types.js\":\"2a747b50b8dad80b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/search-health/index.js\":\"dfc59bc2c9349786\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/search-health/store.js\":\"07c81529242a0166\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/shortcut-help/HeaderItem.js\":\"c40278308a682b06\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"2eb97723c83fe069\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/shortcut-help/index.js\":\"72470265ddc9e4f2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/shortcut-help/model.js\":\"2c9408faec20f9df\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/shortcut-help/toggleStore.js\":\"d22dcac245bd97a1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/shortcut-help/useKeyInspector.js\":\"40e4e9d1222b7efa\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"cdc942b16dc9e2a9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/spatial-navigation/ShellDecorator.js\":\"ccdf03551690297d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/spatial-navigation/actions.js\":\"19fda6e9180b28f7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/spatial-navigation/exclusionsFacet.js\":\"d254b819325cd747\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/spatial-navigation/index.js\":\"3ecd87bf4edbe353\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/spatial-navigation/shell.js\":\"c8f31670b02f12b1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/spatial-navigation/surface.js\":\"e01e1b2db76a00d8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/spatial-navigation/walker.js\":\"41bbda20b3d6fc1d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/RescheduleToast.js\":\"688fdd7599ff2254\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/dataExtension.js\":\"2c26f04e6060c085\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/index.js\":\"767901c9cc4d9a8c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/indicator.js\":\"33adacc84ebe6b74\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/moveSrsState.js\":\"170101094ce0c025\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"920066e6f09eab36\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/scheduler.js\":\"55396b65095339b2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/schema.js\":\"f688008023cac5a8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"fac11b6b37d4f0f1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/srsClipboard.js\":\"962aaa3524eb891b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"2e0119898d189e24\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/DailyNoteReviewHint.js\":\"f2bdbb899b90b5e3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/DeckPicker.js\":\"b789c1b5d2325559\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/ReviewControls.js\":\"50b6f96d6ce961f6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/ReviewDeckRenderer.js\":\"ad05e89ceef81ca8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/ReviewSession.js\":\"8ed27cfa0399e971\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/actions.js\":\"2bf39e42474646b9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/archive.js\":\"e82583c4713a2914\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/dataExtension.js\":\"9fedb04ed0e6682f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/deck.js\":\"73ae6a5fb1a11fdb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/dueQuery.js\":\"aad6b3d791d4e1b3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/gradeDecision.js\":\"87b72efc13cca23f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/index.js\":\"9e473b92c396ac05\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/keyHints.js\":\"8807f182149ae883\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/reviewCardLayout.js\":\"2f57920ebeef372e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/reviewProgress.js\":\"6d68803bcafa3b43\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/schema.js\":\"53445c06ce882966\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/useDueCards.js\":\"04697662fc87b84e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/startup-metrics/index.js\":\"4d98694d15e18b11\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/startup-metrics/record.js\":\"cacdd86cf21d8aab\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/storage-persistence/index.js\":\"17c3a92c414a255f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/storage-persistence/persistenceStatus.js\":\"2de4810e28c19b3e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/storage-persistence/requestAction.js\":\"04baef01d84f6753\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/supertags/TypeChipsDecorator.js\":\"48467723a4930d56\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/supertags/codeMirrorExtensions.js\":\"cb8f2d6531bdfa57\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/supertags/index.js\":\"c706cb9ccdd5709f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/supertags/typeAutocomplete.js\":\"490f1e21de9c780f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"91f04f802688cbce\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/swipe-quick-actions/actions.js\":\"867cce767293465b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/swipe-quick-actions/anchor.js\":\"5de149589699e798\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/swipe-quick-actions/events.js\":\"120fea946b5d9d20\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/swipe-quick-actions/gestureActions.js\":\"893f6d93ac92f86e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/swipe-quick-actions/index.js\":\"aef6924f30c7d629\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"f010c10d07542682\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/sync-metrics/collect.js\":\"37ea711c28c70766\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/sync-metrics/index.js\":\"71321b7e7748f1ee\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/sync-metrics/record.js\":\"a2cea597d0e4b26d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/system-status/RejectionDialog.js\":\"5e468a0846e055bb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/system-status/SystemStatusHeaderItem.js\":\"85e2f6cb17ae5fe8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/system-status/index.js\":\"3f0440f5c08c470d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/system-status/model.js\":\"bbaf9022cbdd1e8e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/system-status/queueCounts.js\":\"ab363bcdbfaf1083\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/system-status/rejectedHelpers.js\":\"4d12cd364f75af55\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/system-status/rematerializeAction.js\":\"c3661a61f2a145be\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/system-status/useHysteresis.js\":\"c4118f5c802e3f83\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/ColumnHeaders.js\":\"c6173f32ecf5dd0d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/QueryUi.js\":\"18dc1d64e725e29f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/TableLayout.js\":\"759b41e7395b25cf\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/actions.js\":\"d8de938f95b48e1c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/cellEdits.js\":\"1954f4a935e26ab5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/childrenViews.js\":\"044387c3ccadc5a6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/columns.js\":\"a9068c789282dd02\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/controller.js\":\"a9e1e94928a2893d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/convert.js\":\"1e0e387a2d6c6a87\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/dataExtension.js\":\"263ad27a313aaf45\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/index.js\":\"0f94da1762b274f3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/keys.js\":\"f3f382aff300d3ef\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/model.js\":\"255c97c2b6403b9d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/query/QueryText.js\":\"bb66439298e7d2a8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/query/backfill.js\":\"4413c8ade7431d30\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/query/completion.js\":\"bd7687b3f48d2df5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/query/format.js\":\"fe1932f657c1d8c0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/query/parse.js\":\"2dbb13af661f96bc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/query/queryValue.js\":\"7462bcbf863abfd7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/query/registrations.js\":\"8d7c7eb700f7d089\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/query/source.js\":\"79135b809c51cda3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/registry.js\":\"7433b6560421a0b5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/rowGutter.js\":\"74725b8b88e4dec5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/rowVerbs.js\":\"216ea2288ad154a2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/schema.js\":\"af35d0cdc11b4229\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/sort.js\":\"b15e96b72569bb15\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/theme-toggle/effect.js\":\"8ad274b8e5a27eac\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/theme-toggle/index.js\":\"9f49a0b9907a2c26\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/theme-toggle/theme.js\":\"9a30a17c09b8d348\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/todo/actions.js\":\"e9e70d238eeb81e4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/todo/dataExtension.js\":\"0ff6adca698dd146\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/todo/index.js\":\"5d36348e1c3b9a69\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/todo/schema.js\":\"2a94d84eb1475dc9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/touch-selection/TouchSelectionLayer.js\":\"51f592b3f541e937\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/touch-selection/actions.js\":\"9578da95264abb16\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/touch-selection/defaultItems.js\":\"12a830aa59cf21d0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/touch-selection/facet.js\":\"3a391c7cf8a2f031\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/touch-selection/holdRecognizer.js\":\"4e4f55341ef606ac\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/touch-selection/index.js\":\"b68073573d1a986b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/update-indicator/UpdateIndicator.js\":\"df41f9ef0ce2eb6b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/update-indicator/index.js\":\"6b638cc75ab62f04\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/update-indicator/loadTimes.js\":\"8e58dde4aaa6b1cf\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/VideoNotesRenderer.js\":\"db63d6acb279ca09\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/VideoPlayerRenderer.js\":\"ec45b1d9d604bf57\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/VideoTimeStamp.js\":\"410f98c34bb8c353\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/actions.js\":\"ac924ac0a53199b6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/index.js\":\"4eb6915cb5cff34b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/markdown.js\":\"389a3b6559d31bea\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/notes.js\":\"2febe88f217612cd\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/registry.js\":\"3abb026d03a6e96b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/remark-timestamps.js\":\"9191faf72e6a55f5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/view.js\":\"76bd178fc72414f1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/vim-link-hints/LinkHints.js\":\"20737eead72913de\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/vim-link-hints/index.js\":\"1fa0b855a4eb39f4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/vim-link-hints/model.js\":\"691e3c6df3c6db4e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/vim-link-hints/settings.js\":\"0798c8c0075f04b3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/vim-normal-mode/actions.js\":\"287a92aef463a410\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/vim-normal-mode/index.js\":\"067e7f0f337e9122\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/vim-normal-mode/interactions.js\":\"20d2bf2c4d0658bc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/workspace-header/index.js\":\"a4c0ede031e7621e\",\"/knowledge-medium/pr-preview/pr-1935/src/registerServiceWorker.js\":\"c690872e132e2917\",\"/knowledge-medium/pr-preview/pr-1935/src/requestPersistentStorage.js\":\"1430d897b9d47838\",\"/knowledge-medium/pr-preview/pr-1935/src/services/authRequestDeadline.js\":\"7802e3afaf554ddf\",\"/knowledge-medium/pr-preview/pr-1935/src/services/authStorage.js\":\"640ad55405adac2a\",\"/knowledge-medium/pr-preview/pr-1935/src/services/powersync.js\":\"2ecb5dd7ba7b2490\",\"/knowledge-medium/pr-preview/pr-1935/src/services/supabase.js\":\"1a2cce28261ca2ba\",\"/knowledge-medium/pr-preview/pr-1935/src/services/uploadErrorClassifier.js\":\"42f26b628eb2dc8a\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/ActiveContexts.js\":\"338b7ca5d5965967\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/HotkeyReconciler.js\":\"1759005b405927a8\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/WipeLocalDataDialog.js\":\"f83def2c8151f1bf\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/actionDispatch.js\":\"2fcc088596595d11\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/actionKeyHints.js\":\"03c872ad9fa26db6\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/actionRefItems.js\":\"a83494b5fda2605d\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/applyKeybindingOverrides.js\":\"ebec307a7359e333\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/blockActions.js\":\"75bc89c36cc5baae\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/blockMergeGesture.js\":\"fc4ad36514fc8c42\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/canonicalizeChord.js\":\"1ec4b59de525f25f\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/defaultContexts.js\":\"f7bd172ceb492a0b\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/defaultShortcuts.js\":\"e7bbaaa7e0142f2e\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/effectiveActions.js\":\"0f8838cc9add94b9\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/formatChord.js\":\"6139614a22939fac\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/gestureAction.js\":\"69e4a4629e477d33\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/gestureBinding.js\":\"20106fcc4a586380\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/holdRegistry.js\":\"ab5815e514f76fa0\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/keybindingConflicts.js\":\"109225230d0ecee1\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/keybindingOverrides.js\":\"62d4575a6c3b6472\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/pointerAction.js\":\"0687f3ac4e28a3a7\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/resolve.js\":\"f17effe6d5f5ad83\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/runAction.js\":\"1f8de1bf3bebab33\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/sequenceMatcher.js\":\"6d9c1a1b6f6512ad\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/types.js\":\"6cb4c1564fd70da6\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/useActionContext.js\":\"68070249d32a7d85\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/useActionDiscovery.js\":\"a62e2bbffddc8c92\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/utils.js\":\"d98d95d56261b7ae\",\"/knowledge-medium/pr-preview/pr-1935/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1935/src/sw/bootStore.js\":\"a279b94fd0ddce5e\",\"/knowledge-medium/pr-preview/pr-1935/src/sw/previewDatabases.js\":\"494ed863bc1bdeaf\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/byteTransform.js\":\"04b57b87487ea0e6\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/attachmentCleaner.js\":\"bf8608b1c967d973\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/bundle/attachmentParts.js\":\"33c35568fdff01fb\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/bundle/bundleParts.js\":\"1a752499f97cbe0a\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/bundle/bundleRecord.js\":\"face7f40372c6bbc\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/bundle/manifest.js\":\"551ae3af4a949242\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/bundle/takeBundle.js\":\"23c03b21e2cef6ce\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/bundle/verifyBundle.js\":\"30d13111e009ee9f\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/cleaningStage.js\":\"0188aa7842c37d6b\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/conversionKey.js\":\"702288182a40745a\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/conversionServer.js\":\"1927fedc9c6b3225\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/flip.js\":\"38d65d4c25439b6b\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/flipAttempts.js\":\"029e32b27540e9ad\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/pages.js\":\"c16b5180fe12c1c7\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/preflight.js\":\"e0ef134c37ac15bd\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/reseal.js\":\"3d35f70696eb72db\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/runConversion.js\":\"a31d856649a7a6f5\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/runLock.js\":\"d3f8cf412048a659\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/sealing.js\":\"6832cbe395552f39\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/sealingStage.js\":\"3a5046665c02033c\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/stage.js\":\"ce282b73885e9991\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/verifyReseal.js\":\"892ee6dd4f723a0d\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/aad.js\":\"7923299094d588f4\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/aead.js\":\"d25b629a1b2bbd33\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/base32.js\":\"765a58afffa14165\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/base64url.js\":\"8df6588a48868c5b\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/binaryEnvelope.js\":\"249a1982a7981dfe\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/byteAead.js\":\"fb12a38d795904e3\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/canary.js\":\"7f73481d44905b1f\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/contentHash.js\":\"bbd1810fa6e1e69b\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/contentKey.js\":\"56d55ab24e92c8f9\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/derivedIdNamespace.js\":\"7902af16863a0ded\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/envelope.js\":\"4fcaffb2eee56c0b\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/hex.js\":\"5fdd18ee5b3cef38\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/sha256Hex.js\":\"553c8d04d8d4d243\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/workspaceKey.js\":\"ada76fe0465676b2\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/conversionState.js\":\"e30e228dadd7471c\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/flows/createEncryptedWorkspace.js\":\"ba4b107fb50607ba\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/flows/pastedKey.js\":\"fe030451ed765ee9\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"0b1ae7ea0154fae2\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/flows/upgradeWorkspacePin.js\":\"363a76c00c231896\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/keyStore.js\":\"d0589c54dacc05ae\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/mintWorkspaceKey.js\":\"eb6d8df4f783c2de\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/modePin.js\":\"dfb1d5df409e432d\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/openWorkspaceKeys.js\":\"7859de7014614805\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/resolveWorkspaceEntry.js\":\"9582ff8f8285c2e4\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/resolver.js\":\"ceca588f50ec42ad\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/workspaceAccess.js\":\"ab8b3a3daa14aea3\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/transform.js\":\"029d1604fea0afdd\",\"/knowledge-medium/pr-preview/pr-1935/src/themeBootDefaults.js\":\"fd1cf96523b2d638\",\"/knowledge-medium/pr-preview/pr-1935/src/types.js\":\"4a805695e05c7cae\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/ClientLocalSettings.js\":\"56b824a4cfcedb65\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/abortableSleep.js\":\"8eae058a19c1c9da\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/array.js\":\"bf4f6849e55de52b\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/backlinkAutocomplete.js\":\"5d384e56f1e00fff\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/blockCrumbs.js\":\"6baf3dbed7e7c297\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/blockrefAutocomplete.js\":\"f2df18ea52a3a1ed\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/cadencedIdleJob.js\":\"18ac5471a9f55d5e\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/callbackSet.js\":\"a22e3c92e4be675e\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/clientId.js\":\"48143b10b78ba321\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/codemirror.js\":\"2724c42f40f86c5d\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/codemirrorCompletion.js\":\"7bc7727453dae32b\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/copy.js\":\"a08f3dd20e8afcf0\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/dailyPage.js\":\"e3c87fcbba5fb60b\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/dbForensics.js\":\"ac9eb5a50850584a\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/dbForensicsHooks.js\":\"d7aa900a351dd2ae\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/deleteBlockThroughUi.js\":\"7358e2ef52e7e524\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/dialogs.js\":\"482fdef0f4a0d94f\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/dom.js\":\"b794034bc3e4f3ca\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/downloadBlob.js\":\"f0d8354353a49978\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/drawnWalk.js\":\"56409d9cebc0d966\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/exportSqliteDb.js\":\"18d6220dfc5629e6\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/fileSystemAccess.js\":\"92b031c505601559\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/flipSlide.js\":\"3c8bb5f7dd1312b7\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/fnv1a.js\":\"cbeffdd2c5bf4d56\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/formatBytes.js\":\"9ef7ba8ac45686b7\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/fuzzyRank.js\":\"d6bbe67089b25802\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/idbKeyedStore.js\":\"c9fc49c4a8f7b9e8\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/idleCallbackPolyfill.js\":\"e596611bc02a2e01\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/keyboardAwareScroll.js\":\"92fd695d7b05bc08\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/keyboardViewport.js\":\"0be1b3df9cf0ed6f\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/lastWorkspace.js\":\"2f0046d48ad95a74\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/layoutColumns.js\":\"e292cb47894d6636\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/layoutSessionDom.js\":\"100a188427ea01f3\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/layoutSessionId.js\":\"1375d62649e9ed42\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/linkClickGestures.js\":\"b7f7955d496104f3\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/linkTargetAutocomplete.js\":\"b514810d9083fe65\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/localDbCorruption.js\":\"9369ea6b5be207c4\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/localDbRecovery.js\":\"0073110bf895564c\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/markdownParser.js\":\"7c47ce2ccb502671\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/memoize.js\":\"662855b6fd148a68\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/nameFieldCommit.js\":\"cddc0e242a6cf950\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/nameList.js\":\"135593c4d9854662\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/navigation.js\":\"d4b94d5f7dffcf3d\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/omnilinerNamespace.js\":\"4ad49312476fba20\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/opfsPageScan.js\":\"cc5af6a6a063b4d5\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/panelClearance.js\":\"f3f6fdd6a6407f32\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/panelHistory.js\":\"b87a0db58fe0108d\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/panelLanes.js\":\"c2cf0668511ed21c\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/panelLayoutProjection.js\":\"78d4ad6dcdf2d033\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/panelScrollAnchor.js\":\"d79f374ee290864a\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/panelUrlFlags.js\":\"7ec2adfbf9dbcdca\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/platform.js\":\"63317b4ea9288544\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/pluralize.js\":\"d4605e7876d74824\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/propertyCreation.js\":\"3bbff184325b7a8c\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/propertyNavigation.js\":\"d4f3bd28857fea86\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/propertyValueContext.js\":\"d06a0d822f2d3d11\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/react.js\":\"a0e90c6ea111cbaf\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/relativeDate.js\":\"c898102b0a107e72\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/relativeTime.js\":\"de51b2ffa7493ad6\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/renderScope.js\":\"e7b81961a93d40e4\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/resolvedThenable.js\":\"8feea7aae2f9d291\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/routing.js\":\"276dc7d6954a7d7b\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/safeMode.js\":\"fadf8818bc85cdda\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/scheduleIdle.js\":\"5e55e3bf70dce896\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/screenWakeLock.js\":\"365d287e3fc97874\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/selection.js\":\"d290257f49217dc0\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/softKeyboardGrab.js\":\"b4243832c1067828\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/startupTimeline.js\":\"235496879f934c1e\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/state.js\":\"9e9a3edd599b22ea\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/string.js\":\"accb1c5db9c00b4d\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/surfaceZoom.js\":\"32a93b4cde1811c9\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/time.js\":\"d0b869e6dc3284a5\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/toast.js\":\"a19b84b58610e45f\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/toggleStore.js\":\"2a84fc39ef0df29c\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/untilStopped.js\":\"291a459ca59e2dea\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/userActivity.js\":\"0ae711158b5174cf\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/viewTransition.js\":\"ba83aa6ea52642f7\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/viewport.js\":\"723bc700049e03ac\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/webLock.js\":\"380149874b0ce596\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/workspaceRecovery.js\":\"6160ba68bdc8ece4\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/workspaceSnapshotStore.js\":\"338c56173d07fd67\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-compiler-runtime.js\":\"67fdf26e95f471db\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-dom-client.js\":\"f16c1305473df10d\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-dom-server-edge.js\":\"40996f4a68acb114\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-dom-server.js\":\"d1a17f2850ecbee7\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-dom-static-edge.js\":\"8dd4936c146e79dd\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-dom-static.js\":\"bf373a4726c3e80d\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-dom-test-utils.js\":\"007ff78f9da4a872\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-dom.js\":\"0b93aa70230f4e98\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-jsx-runtime.js\":\"4743de4d94d8ce93\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react.js\":\"ae147dcf9fcda395\",\"/knowledge-medium/pr-preview/pr-1935/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1935/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1935/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

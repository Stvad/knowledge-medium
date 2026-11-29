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
		buildId: "84b30752000f-82ea9710",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1935/\":\"24fec270f10607a9\",\"/knowledge-medium/pr-preview/pr-1935/index.html\":\"24fec270f10607a9\",\"/knowledge-medium/pr-preview/pr-1935/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1935/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1935/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1935/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1935/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1935/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1935/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1935/assets/FacadeVFS-DwV6uYHa.js\":\"ff3a995b28fc6700\",\"/knowledge-medium/pr-preview/pr-1935/assets/OPFSCoopSyncVFS-D_sXn4cM.js\":\"c2f26a7bfc58aecc\",\"/knowledge-medium/pr-preview/pr-1935/assets/OPFSWriteAheadVFS-CfzX6nrP.js\":\"da4cda92e014f6df\",\"/knowledge-medium/pr-preview/pr-1935/assets/wa-sqlite-15Dblu_y.js\":\"65e39b7cee2dd58e\",\"/knowledge-medium/pr-preview/pr-1935/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1935/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1935/assets/wa-sqlite-async-BPj-LYOP.js\":\"84bcaebf02f36d2d\",\"/knowledge-medium/pr-preview/pr-1935/assets/worker-BpHY5kQy.js\":\"d2457c156b142f58\",\"/knowledge-medium/pr-preview/pr-1935/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1935/chunks/app-DKoKG1uG.js\":\"de63ccea5b6a2e78\",\"/knowledge-medium/pr-preview/pr-1935/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1935/index.js\":\"387ab4ad9e5f20ae\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1935/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1935/assets/AccessHandlePoolVFS-nejCimsY.js\":\"da1487e89d7cb755\",\"/knowledge-medium/pr-preview/pr-1935/assets/IDBBatchAtomicVFS-Da6kPA26.js\":\"64735830d6901e2a\",\"/knowledge-medium/pr-preview/pr-1935/assets/MemoryVFS-CgtI9axn.js\":\"1e1410db35963c1d\",\"/knowledge-medium/pr-preview/pr-1935/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1935/assets/mc-wa-sqlite-DeQ4lNFl.js\":\"1535d0e5e5b14541\",\"/knowledge-medium/pr-preview/pr-1935/assets/mc-wa-sqlite-async-_gK4pH0X.js\":\"2c7d91b646110805\",\"/knowledge-medium/pr-preview/pr-1935/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1935/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1935/chunks/AccessHandlePoolVFS-D4UiE7w-.js\":\"36d5dd30df1e0ba9\",\"/knowledge-medium/pr-preview/pr-1935/chunks/FacadeVFS-DYUTsrGS.js\":\"413271d11991375f\",\"/knowledge-medium/pr-preview/pr-1935/chunks/IDBBatchAtomicVFS-BJxw4jQK.js\":\"e73e625a958ebcda\",\"/knowledge-medium/pr-preview/pr-1935/chunks/MemoryVFS-D4fSIxM9.js\":\"499ddbe112139b98\",\"/knowledge-medium/pr-preview/pr-1935/chunks/OPFSCoopSyncVFS-TwhtR-V2.js\":\"e93c1d79ed229579\",\"/knowledge-medium/pr-preview/pr-1935/chunks/OPFSWriteAheadVFS-BAVz29iM.js\":\"d227d0096a657be4\",\"/knowledge-medium/pr-preview/pr-1935/chunks/Preview-ChGmFZOt.js\":\"f08410081ed62eed\",\"/knowledge-medium/pr-preview/pr-1935/chunks/babel-BHJmTJNa.js\":\"e63d95d8ac2f299c\",\"/knowledge-medium/pr-preview/pr-1935/chunks/card-MPN-SxTC.js\":\"2155ac075aba36d6\",\"/knowledge-medium/pr-preview/pr-1935/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1935/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1935/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1935/chunks/dist-DnRB8rAw.js\":\"e80b76e04da52e3d\",\"/knowledge-medium/pr-preview/pr-1935/chunks/freezeExtensionImports-znv3cUek.js\":\"2481e15dba61b99a\",\"/knowledge-medium/pr-preview/pr-1935/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1935/chunks/lib-sLsWaEIT.js\":\"54ea87940a765649\",\"/knowledge-medium/pr-preview/pr-1935/chunks/mc-wa-sqlite-Bp5mqLOJ.js\":\"9e758e5fc04cfef8\",\"/knowledge-medium/pr-preview/pr-1935/chunks/mc-wa-sqlite-async-BYbFirgn.js\":\"cb6d7a93714209a1\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-BBGNuNsI.js\":\"fb759bd20dd66559\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-BFdrgvDo.js\":\"cc6ff5315cb44535\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-BGesJG9U.js\":\"dd0ade25cb9240f8\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-BIyqKMzN.js\":\"f002078238dbb9eb\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-BfEvvWBz.js\":\"9d6baeab526c503f\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-BsSJnqWI.js\":\"c7dc4f926da6d9b3\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-DZvnTwhA.js\":\"5d6be89b8aa824da\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-dom-server-legacy.browser.production-C-55r63U.js\":\"afd911eef3c16c13\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-dom-server.browser.production-oMA3uL61.js\":\"84a7671271488fb4\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-dom-server.edge.production-CWlbX5jA.js\":\"be63c3817ee1a431\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-wCXiXHiI.js\":\"8eaa4c830d510dff\",\"/knowledge-medium/pr-preview/pr-1935/chunks/server.browser-BFfGTDTL.js\":\"a833f88b968b96fe\",\"/knowledge-medium/pr-preview/pr-1935/chunks/textarea-CJwQjEpD.js\":\"9fa58fda74a39a1f\",\"/knowledge-medium/pr-preview/pr-1935/chunks/ui-MZi_AEzy.js\":\"3fd65ed2e800f5f3\",\"/knowledge-medium/pr-preview/pr-1935/chunks/wa-sqlite-CzFdvUEf.js\":\"47c99d8861d4ce6f\",\"/knowledge-medium/pr-preview/pr-1935/chunks/wa-sqlite-async-HrndrYhK.js\":\"c5efbfcc794d23c7\",\"/knowledge-medium/pr-preview/pr-1935/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1935/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1935/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1935/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1935/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1935/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1935/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1935/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1935/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1935/src/App.js\":\"c7f6a5c92c6d620b\",\"/knowledge-medium/pr-preview/pr-1935/src/appUpdate.js\":\"ecc6d280702885f0\",\"/knowledge-medium/pr-preview/pr-1935/src/appVersion.js\":\"0cb076e9ebcb0a03\",\"/knowledge-medium/pr-preview/pr-1935/src/bootstrap/initialLayout.js\":\"b96d18f55800b0d4\",\"/knowledge-medium/pr-preview/pr-1935/src/bootstrap/openWorkspaceData.js\":\"3ae578a0d96ba9de\",\"/knowledge-medium/pr-preview/pr-1935/src/bootstrap/resolveWorkspace.js\":\"383761ba9a8a573d\",\"/knowledge-medium/pr-preview/pr-1935/src/bootstrap/workspaceBootstrap.js\":\"903237cd07461056\",\"/knowledge-medium/pr-preview/pr-1935/src/components/BlockComponent.js\":\"091394cc9f7cc8b6\",\"/knowledge-medium/pr-preview/pr-1935/src/components/BlockCrumbs.js\":\"aa3d267cc722c986\",\"/knowledge-medium/pr-preview/pr-1935/src/components/BlockEditor.js\":\"b8bf910551e78947\",\"/knowledge-medium/pr-preview/pr-1935/src/components/BlockLoadingPlaceholder.js\":\"dd5d57003400b35b\",\"/knowledge-medium/pr-preview/pr-1935/src/components/BlockProperties.js\":\"9ec23e4e96062bd1\",\"/knowledge-medium/pr-preview/pr-1935/src/components/BlockSearchPicker.js\":\"a96af073d57006ed\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ConfirmBulkDeleteDialog.js\":\"9df1477086c1b371\",\"/knowledge-medium/pr-preview/pr-1935/src/components/DividerHandle.js\":\"cb9095b9e62eb3b0\",\"/knowledge-medium/pr-preview/pr-1935/src/components/DraftEditor.js\":\"5a60264487fa3b09\",\"/knowledge-medium/pr-preview/pr-1935/src/components/GutterPill.js\":\"ea9997e8494b708e\",\"/knowledge-medium/pr-preview/pr-1935/src/components/Header.js\":\"3d2e9c834e0330fb\",\"/knowledge-medium/pr-preview/pr-1935/src/components/LazyBlockComponent.js\":\"ca466e7384a6a5fd\",\"/knowledge-medium/pr-preview/pr-1935/src/components/Login.js\":\"e940028e0e05fe71\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ZoomableSurface.js\":\"5b978877bf81ef14\",\"/knowledge-medium/pr-preview/pr-1935/src/components/editModeKeepalive.js\":\"c9c022b93ee4e0b1\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyDisplay/PropertyDisplayScope.js\":\"c146cedc2a382efb\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"7caf12d13e679023\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyEditors/RefPropertyEditor.js\":\"de5f450ee50788fb\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyEditors/RefTargetTypePicker.js\":\"bcf8c67b7f7889e0\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyEditors/SelectPropertyEditor.js\":\"f1f94350b8063e2f\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyEditors/TypesPropertyEditor.js\":\"065672ee8c761604\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyEditors/defaults.js\":\"fe5c6ab544d43e0f\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyEditors/kernelValuePresets.js\":\"ff9135ba4398e764\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyEditors/selectablePresets.js\":\"7c7c1fca147be27a\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyEditors/typesPropertyUi.js\":\"6b142d0e8a43e13f\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/AddPropertyForm.js\":\"8c079a6261a19931\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/PropertyPicker.js\":\"226e122dff28ee42\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/PropertyRow.js\":\"0f0edd4f8daf0da0\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/Rows.js\":\"5032b5181ae9f3eb\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/actions.js\":\"1caf3887451bf3a5\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/declarationOnly.js\":\"0d25c790d199dbda\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/layout.js\":\"d04f656ec6819502\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/model.js\":\"ff6dd6cce5a4b17c\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/shapeUi.js\":\"f3ea08ba99828d97\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/shapes.js\":\"4df4db034700d11a\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/usePropertyEditingActivation.js\":\"49e52ca313889373\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/visibility.js\":\"f4e400197e2e1824\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanelSections.js\":\"6656e166fe60a344\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/BlockEmbed.js\":\"edf95c6aaa517a9a\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/BlockLink.js\":\"a99ca6d9b8a049a7\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/BlockRef.js\":\"e0a119d7e25115ee\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/CompactReferenceLink.js\":\"ce3f2e06f7d95bde\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/ReferenceLink.js\":\"16337c722cd364d9\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/cycleGuard.js\":\"d0970493b976bee0\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/cycleGuardContext.js\":\"1c6b6df83e07463b\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/linkInteraction.js\":\"4e0f57bba3e825cc\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/referenceLayout.js\":\"68de4e34f964781c\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/useBlockRefAncestors.js\":\"3aacae18c26057ba\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/BlockGutter.js\":\"96b80e22e76d60e5\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/BlockInfoDialog.js\":\"75676df6b7da0b3f\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/BlockReadText.js\":\"49c3f5f7decc74d7\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/BlockTypeBlockRenderer.js\":\"9fabb504f967e7f1\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/BulletHoverCard.js\":\"6cc04b016d2eb0e4\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/CodeMirrorContentRenderer.js\":\"b7f3f781b3d2a5a5\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"980bf000f345c5f5\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/ColumnResizeHandles.js\":\"3839887cd0e0ec43\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"03480fe130d38e84\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/DefaultBlockRenderer.js\":\"e457073731f8fb4e\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/LayoutRenderer.js\":\"ad4dc683bec19862\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/MarkdownContentRenderer.js\":\"ac43d9658dc2fee5\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/MissingDataRenderer.js\":\"912342c86e7e5743\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/PanelRenderer.js\":\"43cb9405eefb2cc8\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/PropertySchemaBlockRenderer.js\":\"630ac5ee37d39b16\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/TopLevelRenderer.js\":\"6802675d7aaa209b\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/blockGutterMode.js\":\"1940427b76876a5e\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/blockTitleText.js\":\"41832fe4d6c0e184\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/fieldCreationKeydown.js\":\"a7b67db35901de41\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/layoutRootContext.js\":\"75a1ad3929b684b6\",\"/knowledge-medium/pr-preview/pr-1935/src/components/typeChip/TypeChip.js\":\"6d91632e9bdd27e6\",\"/knowledge-medium/pr-preview/pr-1935/src/components/typeChip/chipStyle.js\":\"293fd05865ef05da\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/anchored-floating.js\":\"a95611f6e80baee6\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/button.js\":\"6c1c05a6efe6cacd\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/card.js\":\"67f588c01357c551\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/checkbox.js\":\"1dfbd2a66b3799a7\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/collapsible.js\":\"99000d431e16d5d0\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/command.js\":\"502e96e59fa506c2\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/context-menu.js\":\"21d811d7c8cce9db\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/dialog.js\":\"8c19c10567a3ea13\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/dropdown-menu.js\":\"20e376ca553fae3f\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/floating-listbox.js\":\"eb44416892a0b98c\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/index.js\":\"2eb1560d29b0ab2f\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/input.js\":\"9a0c674208e71f4f\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/kbd.js\":\"b41151a2858dc4c4\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/label.js\":\"b8c8daf76edc4767\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/textarea.js\":\"492902b39debfc87\",\"/knowledge-medium/pr-preview/pr-1935/src/components/useEditModeYieldKeepalive.js\":\"c17332c4c011b39a\",\"/knowledge-medium/pr-preview/pr-1935/src/components/util/BootFallback.js\":\"a316de124fae3389\",\"/knowledge-medium/pr-preview/pr-1935/src/components/util/FocusedRowLazyMount.js\":\"b6d51b393793e802\",\"/knowledge-medium/pr-preview/pr-1935/src/components/util/LazyViewportMount.js\":\"7c9220fd3a542331\",\"/knowledge-medium/pr-preview/pr-1935/src/components/util/LocalDbCorruptionFallback.js\":\"b0131a5b402b4b6d\",\"/knowledge-medium/pr-preview/pr-1935/src/components/util/error.js\":\"224a3055764fe857\",\"/knowledge-medium/pr-preview/pr-1935/src/components/util/lazyMountRegistry.js\":\"b1e61faefe77b62c\",\"/knowledge-medium/pr-preview/pr-1935/src/components/util/suspense.js\":\"2bdecb8bccdb35cd\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/CreateWorkspaceDialog.js\":\"c00e47c0b269846d\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/PendingInvitations.js\":\"59a7409e64f45e49\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/SyncProgress.js\":\"83c9b090b843606f\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/UnlockProgress.js\":\"9ecbe91c6b537862\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/WorkspaceKeyGate.js\":\"481a36b76d746e18\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/WorkspaceSettingsDialog.js\":\"fc981f3abbc2e506\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/WorkspaceSwitcher.js\":\"a2e09286b0aecf2e\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/WorkspaceSyncGate.js\":\"fe06183a923106d2\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/conversion/ConversionFlow.js\":\"60c4948ef56526a8\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/conversion/ConversionFlowHost.js\":\"20c7a498d5401448\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/conversion/EncryptionSection.js\":\"d52d556163ce1a45\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/conversion/attachmentPrompts.js\":\"2063dfa9feda7a55\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/conversion/bundleFolderPrompts.js\":\"0ce8a7fc7c3dc210\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/conversion/conversionFlowDeps.js\":\"1199d67f68e154a7\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/conversion/conversionFlowStore.js\":\"4b8a81221d0f0fb7\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/conversion/flowUi.js\":\"04bc152520033f80\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/conversion/useConversionRun.js\":\"bf4ce6cd311ae6ec\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/keyUi.js\":\"b1c8c77f29e5f4a4\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/useCloseOnKeyLoss.js\":\"5a89c058f941112f\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/useCloseOnServerE2ee.js\":\"b0063ba28559441f\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/workspaceUnlocked.js\":\"262f39b9b87599da\",\"/knowledge-medium/pr-preview/pr-1935/src/context/backgroundSubtree.js\":\"a3c1cde9e1189f7e\",\"/knowledge-medium/pr-preview/pr-1935/src/context/block.js\":\"f7cc819086387ad4\",\"/knowledge-medium/pr-preview/pr-1935/src/context/layoutWsContext.js\":\"0c94d8ea4c4f03c9\",\"/knowledge-medium/pr-preview/pr-1935/src/context/propertyDisplay.js\":\"a791452a837bb49e\",\"/knowledge-medium/pr-preview/pr-1935/src/context/repo.js\":\"6bf2f16062ad798b\",\"/knowledge-medium/pr-preview/pr-1935/src/data/aliasClaim.js\":\"ec688c3ec8f050a1\",\"/knowledge-medium/pr-preview/pr-1935/src/data/aliasSeatNamespace.js\":\"ee0a97117009bbcc\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/blockData.js\":\"b5ace92d7e5be386\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/blockType.js\":\"e0d89353843eadf4\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/changeScope.js\":\"6ed3318825d711e2\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/codecs.js\":\"5f6e677eba2238e3\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/derivedData.js\":\"3f75806bb6cbf8ac\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/errors.js\":\"fb084e58c74104fd\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/events.js\":\"efadb8e479da7020\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/handle.js\":\"69506dee883cc717\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/index.js\":\"1a742ada59591638\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/mutator.js\":\"3c0f89f054e191b9\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/processor.js\":\"a080f9226c2aaf47\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/propertySchema.js\":\"dba4455d969b5eea\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/query.js\":\"da76c44fc44dfc65\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/sameTxProcessor.js\":\"9f9ec86e60647041\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/schema.js\":\"69506dee883cc717\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/tx.js\":\"69506dee883cc717\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/typedBlockQuery.js\":\"747fa78b01cd3044\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/user.js\":\"e8cc31105775af3b\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/valuePresetCore.js\":\"3ff2e3248ba3231b\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/valuePresets.js\":\"b67c6905bca5278b\",\"/knowledge-medium/pr-preview/pr-1935/src/data/attachmentCleanerIOVerb.js\":\"4d6ed86d14e8fb04\",\"/knowledge-medium/pr-preview/pr-1935/src/data/block.js\":\"e8af0444694feb70\",\"/knowledge-medium/pr-preview/pr-1935/src/data/blockCache.js\":\"db3cbc1c7eb6689a\",\"/knowledge-medium/pr-preview/pr-1935/src/data/blockId.js\":\"a2a66f73211d4e67\",\"/knowledge-medium/pr-preview/pr-1935/src/data/blockLiveness.js\":\"a013c7b447151e39\",\"/knowledge-medium/pr-preview/pr-1935/src/data/blockMerge.js\":\"6559af7bb40887bf\",\"/knowledge-medium/pr-preview/pr-1935/src/data/blockSchema.js\":\"d7828afc5e17dcaf\",\"/knowledge-medium/pr-preview/pr-1935/src/data/blockTypeLookup.js\":\"306d2e18b019f0da\",\"/knowledge-medium/pr-preview/pr-1935/src/data/blockTypes.js\":\"089d9369edb937be\",\"/knowledge-medium/pr-preview/pr-1935/src/data/childrenView.js\":\"8234244b296b1b97\",\"/knowledge-medium/pr-preview/pr-1935/src/data/clientContext.js\":\"ec421a0cfac39f90\",\"/knowledge-medium/pr-preview/pr-1935/src/data/dbFileSiblings.js\":\"cb43feed866c1913\",\"/knowledge-medium/pr-preview/pr-1935/src/data/definitionSeeds.js\":\"0d8e3f90edc479fe\",\"/knowledge-medium/pr-preview/pr-1935/src/data/derivedIds.js\":\"7cd298f39468cfac\",\"/knowledge-medium/pr-preview/pr-1935/src/data/drawnSubtree.js\":\"5cae7f99ef4aca13\",\"/knowledge-medium/pr-preview/pr-1935/src/data/facetBridge.js\":\"2a2325b56b22428b\",\"/knowledge-medium/pr-preview/pr-1935/src/data/facets.js\":\"e3cdd205760b0f59\",\"/knowledge-medium/pr-preview/pr-1935/src/data/globalState.js\":\"4ad0803334e5ba7e\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/aliasClaimRederiveProcessor.js\":\"51d5b9a09c0fa24e\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/ancestorBatch.js\":\"87051a1b5747563b\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/blockTypeTypeifyProcessor.js\":\"31447295bbaa5e4f\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/clientSchema.js\":\"9509eda5f1ba2077\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/commitPipeline.js\":\"4304da16b11d24a3\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/devAssertions.js\":\"e657cf4c7f613cbb\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/firstSync.js\":\"f9530dd8bec72f57\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/freshInitialLoad.js\":\"ae4b677cbb0de7b7\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/graphBackfillClaim.js\":\"50490deb641932a1\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/handleStore.js\":\"e4ba2b1fbe5d2508\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/idleMarkerJobs.js\":\"71c50f6faa67f333\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/initialDownload.js\":\"35a3522758e31acc\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/initializeClientDatabase.js\":\"088ac0aa64e09340\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/jsonCanonical.js\":\"5091f9566fbc810f\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/kernelInvalidation.js\":\"2e046cb23728adc6\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/kernelProcessors.js\":\"ea80a596cbe96aed\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/kernelQueries.js\":\"87180dd8be0f702a\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/mergeTypeMembershipProcessor.js\":\"297ffccdfcc535f0\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/normalizeReferencesProcessor.js\":\"ef5ad3e6fa9efe95\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/poolInstrumentation.js\":\"29cc55ed82668480\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/processorRunner.js\":\"bcba92d9e0fe30b0\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/propertyCellBackfill.js\":\"bf643b962a496fbf\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/propertyChildMint.js\":\"49f1fac3e6b0c2a6\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/propertyChildrenProcessor.js\":\"9152a09e3adeda61\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/propertyDefinitionChangeProcessor.js\":\"4551f198bf781fea\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/propertyDefinitionSynthesis.js\":\"b867491bfb5dd5ed\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/propertyKeyScan.js\":\"1f13b1eb176819a2\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/propertySchemaResolution.js\":\"e9927aebe9a8ea24\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/propertyValueEdits.js\":\"808cd6c5a475372e\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/raiseProtocol.js\":\"39f26bb1e639ec32\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/readBatch.js\":\"09530e0de5d5a5e8\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/refProjection.js\":\"28f4fe424b15bbc7\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/referenceTargetLookups.js\":\"f165c2fe9300bcf9\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/referenceTargetProcessor.js\":\"96863dd209e424ba\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/replayMerge.js\":\"9184985638782c61\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/sqlBinds.js\":\"82cd47403996dfef\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"af79a86c30aed68f\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/syncObserver/arrivalProcessors.js\":\"aaa3c9c7bd61a8a7\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/syncObserver/invalidate.js\":\"95b99c3a6320674f\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/syncObserver/materialize.js\":\"8e4b0cb0a9c85232\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/syncObserver/observer.js\":\"93d6e82295a24852\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/syncObserver/reconcile.js\":\"637b7ec46c3e2762\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/timingMetrics.js\":\"53b725177d642c5d\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/treeQueries.js\":\"da78e29204241b73\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/txEngine.js\":\"2625a4c1d9db4f6a\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/txSnapshots.js\":\"9377e79846d5aea3\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/typedBlockQuery.js\":\"1c47068e9d54f6d6\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/undoManager.js\":\"594f6371290dc334\",\"/knowledge-medium/pr-preview/pr-1935/src/data/invalidation.js\":\"89e3647eef8d9403\",\"/knowledge-medium/pr-preview/pr-1935/src/data/kernelDataExtension.js\":\"8a336c38d44faa47\",\"/knowledge-medium/pr-preview/pr-1935/src/data/kernelPage.js\":\"11384d4608674a61\",\"/knowledge-medium/pr-preview/pr-1935/src/data/kernelValuePresetCores.js\":\"02fecfe3e8328b6d\",\"/knowledge-medium/pr-preview/pr-1935/src/data/localDbCorruptionSignal.js\":\"7bdf1763f50600f8\",\"/knowledge-medium/pr-preview/pr-1935/src/data/localDbStorage.js\":\"cd96d97e48bd7458\",\"/knowledge-medium/pr-preview/pr-1935/src/data/localDbVfs.js\":\"d6d161fa5715f7d0\",\"/knowledge-medium/pr-preview/pr-1935/src/data/localSchema.js\":\"2b7f25fbbcb5f281\",\"/knowledge-medium/pr-preview/pr-1935/src/data/maintenance.js\":\"e411b04d641db64a\",\"/knowledge-medium/pr-preview/pr-1935/src/data/mergeProperties.js\":\"ff72cad4836c9039\",\"/knowledge-medium/pr-preview/pr-1935/src/data/metricsConsoleHook.js\":\"689edbc6370e95ec\",\"/knowledge-medium/pr-preview/pr-1935/src/data/migrationsPage.js\":\"b4d345edff016c08\",\"/knowledge-medium/pr-preview/pr-1935/src/data/mutators.js\":\"fee25fcee432fbc7\",\"/knowledge-medium/pr-preview/pr-1935/src/data/orderKey.js\":\"bc55e006e8595e87\",\"/knowledge-medium/pr-preview/pr-1935/src/data/orderKeyPlacement.js\":\"eff2573cd8925a13\",\"/knowledge-medium/pr-preview/pr-1935/src/data/outlineSurface.js\":\"e6d261dc29ee5e5e\",\"/knowledge-medium/pr-preview/pr-1935/src/data/pendingEditorContent.js\":\"4a54e01eb11bb99d\",\"/knowledge-medium/pr-preview/pr-1935/src/data/pendingUploadsSql.js\":\"78390e8f42df5f84\",\"/knowledge-medium/pr-preview/pr-1935/src/data/pluginStateExtensions.js\":\"37425e3c29bc9a73\",\"/knowledge-medium/pr-preview/pr-1935/src/data/powerSyncLogger.js\":\"53a2c161cdf85c09\",\"/knowledge-medium/pr-preview/pr-1935/src/data/projectorRuntime.js\":\"9b6dfb5ba7702677\",\"/knowledge-medium/pr-preview/pr-1935/src/data/properties.js\":\"49b281d63b8844b2\",\"/knowledge-medium/pr-preview/pr-1935/src/data/propertiesPage.js\":\"d15fba9322be0ccc\",\"/knowledge-medium/pr-preview/pr-1935/src/data/propertyChildren.js\":\"513f2206078144da\",\"/knowledge-medium/pr-preview/pr-1935/src/data/propertyDefinitionFanout.js\":\"c76732a5cf1feadb\",\"/knowledge-medium/pr-preview/pr-1935/src/data/propertyDefinitionMetadata.js\":\"46b98f8dfa34c689\",\"/knowledge-medium/pr-preview/pr-1935/src/data/propertyDefinitionRegistry.js\":\"6bb74cd23b8115a9\",\"/knowledge-medium/pr-preview/pr-1935/src/data/propertyDisplayMode.js\":\"bea3e19f7c0dd7b8\",\"/knowledge-medium/pr-preview/pr-1935/src/data/propertyRowCreation.js\":\"737800213941b4e6\",\"/knowledge-medium/pr-preview/pr-1935/src/data/propertySchemaCreation.js\":\"a0620981c7d012c4\",\"/knowledge-medium/pr-preview/pr-1935/src/data/propertySeeds.js\":\"6d6a13ded26638fa\",\"/knowledge-medium/pr-preview/pr-1935/src/data/recentsPage.js\":\"5fedc674302d6a1c\",\"/knowledge-medium/pr-preview/pr-1935/src/data/refTargetComparableProperty.js\":\"24caac198f1e3253\",\"/knowledge-medium/pr-preview/pr-1935/src/data/referenceBlock.js\":\"ca630ea2a99f2b0b\",\"/knowledge-medium/pr-preview/pr-1935/src/data/rejectedUploads.js\":\"a692d07826e6b887\",\"/knowledge-medium/pr-preview/pr-1935/src/data/releasePowerSyncConnection.js\":\"39568b754fa414e1\",\"/knowledge-medium/pr-preview/pr-1935/src/data/repo.js\":\"e8427f25fc835132\",\"/knowledge-medium/pr-preview/pr-1935/src/data/repoProvider.js\":\"15e384c94941eb11\",\"/knowledge-medium/pr-preview/pr-1935/src/data/rowProperty.js\":\"259acfe73a5cf54b\",\"/knowledge-medium/pr-preview/pr-1935/src/data/searchFilter.js\":\"dc15bd35aaa4d6d3\",\"/knowledge-medium/pr-preview/pr-1935/src/data/seedIdentityLedger.js\":\"44e452ee662b2565\",\"/knowledge-medium/pr-preview/pr-1935/src/data/stateBlocks.js\":\"d75ff3eb3cbe739e\",\"/knowledge-medium/pr-preview/pr-1935/src/data/structuralEditPolicy.js\":\"d0f6265b6c97e573\",\"/knowledge-medium/pr-preview/pr-1935/src/data/structuralInsert.js\":\"4a7db0d085a51e93\",\"/knowledge-medium/pr-preview/pr-1935/src/data/subtreeDelete.js\":\"da4f32cea4863ab0\",\"/knowledge-medium/pr-preview/pr-1935/src/data/syncStreamLock.js\":\"b7ef474f0ee5a7c4\",\"/knowledge-medium/pr-preview/pr-1935/src/data/syncedTableSqlRecognizer.js\":\"b09e75c0e189cf19\",\"/knowledge-medium/pr-preview/pr-1935/src/data/syncedTableWriteGuard.js\":\"e8598ef8047f5cdc\",\"/knowledge-medium/pr-preview/pr-1935/src/data/targets.js\":\"a168e49bb412fb43\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typeColors.js\":\"046085ab38531729\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typeDefinitionMetadata.js\":\"d742c96ed0d48fc1\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typeDefinitionRegistry.js\":\"bebda6f223fb8abc\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typeExtraction.js\":\"b4a4657e4055d487\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typeInitialValues.js\":\"f9e8e379b7d0096c\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typePropertyGroups.js\":\"80d3c6599e73acc9\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typeSeeds.js\":\"15cd8cae6bcbcc56\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typeTagger.js\":\"f55da29dfe177800\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typedRecords.js\":\"e3c326d07dc35dcd\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typesPage.js\":\"b964d01aba50e122\",\"/knowledge-medium/pr-preview/pr-1935/src/data/userPrefs.js\":\"e383c10f81718c88\",\"/knowledge-medium/pr-preview/pr-1935/src/data/userSchemasService.js\":\"afb764aca356b5c0\",\"/knowledge-medium/pr-preview/pr-1935/src/data/userTypesService.js\":\"e65dd52ad07d8441\",\"/knowledge-medium/pr-preview/pr-1935/src/data/valuePresetRegistry.js\":\"aaf1e76169831f6b\",\"/knowledge-medium/pr-preview/pr-1935/src/data/visibleChildren.js\":\"3e81af1c44bf70b5\",\"/knowledge-medium/pr-preview/pr-1935/src/data/workspaceConversion.js\":\"5cad69bc53c3e059\",\"/knowledge-medium/pr-preview/pr-1935/src/data/workspaceFirstSync.js\":\"a0b5d1ca29aea1d8\",\"/knowledge-medium/pr-preview/pr-1935/src/data/workspaceIdNamespace.js\":\"7667c234f2930e6d\",\"/knowledge-medium/pr-preview/pr-1935/src/data/workspaceSchema.js\":\"641b6d49c2484ee0\",\"/knowledge-medium/pr-preview/pr-1935/src/data/workspaces.js\":\"5e72e3d3c12c6482\",\"/knowledge-medium/pr-preview/pr-1935/src/data/writeAheadLog.js\":\"3aea54f4bcafc267\",\"/knowledge-medium/pr-preview/pr-1935/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/BlockPasteShellDecorator.js\":\"df4d3654710afe63\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/atTrigger.js\":\"425ae0fd38cc3bd1\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/autocomplete.js\":\"a65414935f72aa5a\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/codeMirrorExtensions.js\":\"a70a14d4fdb8d8cc\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/contentFlush.js\":\"9509ff57248764eb\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/defaultInteractions.js\":\"0d60b92c714ff5c7\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/editSettleSignal.js\":\"371cae09e467c5a8\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/insertImage.js\":\"57dd9559c0fd25f9\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/referenceCompletionRange.js\":\"5effb526571207be\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/referenceTargetTypes.js\":\"4bfa92198ea7bf07\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/syntaxContext.js\":\"fc8531a0b5af3141\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/triggerMatch.js\":\"740f32ea459ea5ed\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/AppRuntimeProvider.js\":\"b8d28e8a8bf57f17\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/BlockFocusShellDecorator.js\":\"89eebc26ebdc1e96\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/ExtensionRenderBoundary.js\":\"fc82296424cb7a73\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/PanelContentRecovery.js\":\"8739ebe08a68f11c\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/apiCatalog.js\":\"773fdb96f8023786\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/appRuntimeController.js\":\"ed94a0bb5c042fe6\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/approveExtensionHere.js\":\"129bf2f3983b083f\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/armedCutAppMount.js\":\"c39257c3cba35db6\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/batchableKeyedStore.js\":\"ba47db93ce12c015\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/blockInteraction.js\":\"d30f1be842fb1395\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/blockSelectionAction.js\":\"59b6ee8a4e853920\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/buildApprovalRecord.js\":\"7dade860377cf90d\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/compileExtensionModule.js\":\"611a88c450c35c99\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/compiledModuleCache.js\":\"663b94ea12614612\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/continuousGestures.js\":\"285698a707fdc6f9\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/core.js\":\"84e60cce28dbd87f\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/defaultRenderers.js\":\"3d432e2af4f95234\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/definitionFanoutAppMount.js\":\"5eccabb3c8b5b094\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/dialogAppMount.js\":\"a92f6b43a4a3febe\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/dynamicExtensionSeeds.js\":\"36fdf2c308ba00c1\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/dynamicExtensions.js\":\"63797196669dfc70\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/exampleExtensions.js\":\"31f5372ff856b2ce\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/extensionApprovalStatus.js\":\"710e1f95d5dd030c\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/extensionImportPolicy.js\":\"c5808f083e4608c6\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/extensionLoadErrorToast.js\":\"9ae34c1d36afa8dd\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/extensionLoadErrors.js\":\"11a2abc711412d3f\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/extensionLookup.js\":\"ce79937f8e71394e\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/extensionToggles.js\":\"d117514c5fb9e3f4\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/extensionUtilitiesCss.js\":\"0b5d1ef1d631d2e3\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/kernelPageDeletionGuard.js\":\"3a2174524da65fbe\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/liveRuntime.js\":\"8bac8725812ebc95\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/normalizeExtensionSource.js\":\"b39ae287bb4f0733\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/openExtensionsSettings.js\":\"272558cf9df02a37\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/overridesCache.js\":\"9e91c29291e786fd\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/pluginIds.js\":\"a40d14b6f4dbdc14\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/processorRejectionToast.js\":\"0e1827190ed1a72e\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/runtimeActions.js\":\"e18929481643eeec\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/runtimeContext.js\":\"352ffec165b2b791\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/staticAppExtensions.js\":\"52c725915dd6309c\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/staticDataExtensions.js\":\"ee25b632ec07ca82\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/toastAppMount.js\":\"bad534736b5f65bb\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/transpileExtension.js\":\"c37b96d67fc08ff9\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/useOverrides.js\":\"028c5dcae8e2fd11\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/useShortcutSurfaceActivations.js\":\"68522a310267016c\",\"/knowledge-medium/pr-preview/pr-1935/src/facets/discoverToggleTree.js\":\"19b52b7ceda333ca\",\"/knowledge-medium/pr-preview/pr-1935/src/facets/facet.js\":\"8c944806d75120ff\",\"/knowledge-medium/pr-preview/pr-1935/src/facets/resolveAppRuntime.js\":\"a861231c06964023\",\"/knowledge-medium/pr-preview/pr-1935/src/facets/runtimeEvents.js\":\"ba05c8dd0d38f208\",\"/knowledge-medium/pr-preview/pr-1935/src/facets/togglable.js\":\"114c10cad5605bba\",\"/knowledge-medium/pr-preview/pr-1935/src/facets/variantFacet.js\":\"c0abafeb111129ec\",\"/knowledge-medium/pr-preview/pr-1935/src/facets/verbFacet.js\":\"ad12f126c82dbea8\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/block.js\":\"48bdf82ddd844195\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/focusedChild.js\":\"8aec614033f68616\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/propertySchemas.js\":\"315ca37eceb52619\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/typeRegistry.js\":\"7e29f507d9b1c8fd\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useAncestorCrumbs.js\":\"5f0180a83d53b15e\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useAutocompleteListbox.js\":\"167df78eb19055e2\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useDebouncedSearch.js\":\"d6a804eb4cb9edf3\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useDebouncedValue.js\":\"4e083e0414f48742\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useFacetValue.js\":\"90b482f4340a8097\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useIsFocalRender.js\":\"73e50ad99b3819a1\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useIsReadOnly.js\":\"8a1214c3df5fd225\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useMaterializeBacklog.js\":\"64a38b3a911c30d7\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useMinuteClock.js\":\"472edc0a076b60cf\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/usePanelLayoutProjection.js\":\"99180b78fcd8ddda\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/usePendingInvitations.js\":\"1489eb641a7ff168\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useRendererRegistry.js\":\"80cd6679d829d309\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useRetainedFieldRows.js\":\"6e903469deca4983\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useWorkspaces.js\":\"63f284c37e45e1a4\",\"/knowledge-medium/pr-preview/pr-1935/src/lib/utils.js\":\"c0c239ca861d6c17\",\"/knowledge-medium/pr-preview/pr-1935/src/main.js\":\"bc36419869b67b80\",\"/knowledge-medium/pr-preview/pr-1935/src/markdown/MarkdownImage.js\":\"46ee95c2c0ae4fd1\",\"/knowledge-medium/pr-preview/pr-1935/src/markdown/blockSeparators.js\":\"0edc82ab8de8764c\",\"/knowledge-medium/pr-preview/pr-1935/src/markdown/context.js\":\"8b9264ac9f187fa8\",\"/knowledge-medium/pr-preview/pr-1935/src/markdown/defaultMarkdownExtension.js\":\"1710a35a230f5e8c\",\"/knowledge-medium/pr-preview/pr-1935/src/markdown/extensions.js\":\"4075d3b9f4ae6f65\",\"/knowledge-medium/pr-preview/pr-1935/src/markdown/renderMarkdownHtml.js\":\"2245d4e484b6136d\",\"/knowledge-medium/pr-preview/pr-1935/src/minimal-editor.js\":\"43397d522223fafa\",\"/knowledge-medium/pr-preview/pr-1935/src/paste/armedCut.js\":\"04fa711817744ba0\",\"/knowledge-medium/pr-preview/pr-1935/src/paste/captureMediaVerb.js\":\"03c204485ef6faff\",\"/knowledge-medium/pr-preview/pr-1935/src/paste/clipboard.js\":\"e12406717dae1733\",\"/knowledge-medium/pr-preview/pr-1935/src/paste/decision.js\":\"f1be17e710a348a7\",\"/knowledge-medium/pr-preview/pr-1935/src/paste/operations.js\":\"9abf33c644c66873\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/account-header/AccountHeaderItem.js\":\"a7e61089ca8f9c47\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/account-header/index.js\":\"955d2587c8bd0c46\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"7c9102523bd66909\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/askAgent.js\":\"8f51c42fb5f5db6b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/askedStore.js\":\"4add73fe9a46f7c0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"65088f43b40bbafd\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/chipState.js\":\"a9f5465780983d03\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/dataExtension.js\":\"f9f9f83190a0063c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/index.js\":\"a5b83c48436ae0d3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"6a25c15ca6154963\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/retryAgent.js\":\"96b5f9c5f8089cb1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/schema.js\":\"3414cb6a1af91b8a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/AgentTokensDialog.js\":\"49d0384fe8568ab9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/BridgePairingDialog.js\":\"240de485f0a05cfb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/addMedia.js\":\"4d401695225e19cf\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/backlinks.js\":\"20f6c9a80f90b4f1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/block.js\":\"e309405e0905222b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/context.js\":\"8c4c90d39595e52b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/displayIds.js\":\"bdddfb7ae16a80e2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/index.js\":\"e35c3602afcef4f3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/outline.js\":\"fbd8a8dbea7ef86f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/properties.js\":\"7bbb906eaa8f36f0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/refs.js\":\"c2af417fc15439df\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"dac62a4cec309204\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/search.js\":\"667be0463bf7e36e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/shared.js\":\"3c4d9de9991cb11c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"5e602e4c80a845f5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/text.js\":\"50441fe50a550b64\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentWrites.js\":\"a5a82ea5d6efb380\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/authoringCatalog.js\":\"c7f6d294a585b276\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/blockRefTargets.js\":\"53fd7b24a898fd6d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/bridge.js\":\"5ee9202c5139ccfb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/bridgeLoop.js\":\"c3506182df61384f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/changeHistory.js\":\"a0c3e98b7efa1122\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/commands.js\":\"3f95f21d1483d107\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/commentsCommands.js\":\"42c42cb016327ce5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/dataExtension.js\":\"b604ae40af028479\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/dataModelGuide.js\":\"9abe0c13ece815ec\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/dayPropertyInputs.js\":\"a82f8180e2a17c94\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/describeRuntime.js\":\"2ab5c83b7502a11f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/extensionLint.js\":\"bee8e1bd55a63d8c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/grainAudit.js\":\"4f84993c58d79865\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/healthCommand.js\":\"eb290449790164e4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/index.js\":\"da8cdb798dcad956\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/presetIdentity.js\":\"584196ef022cd09f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"0cb3f69d083f25b6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/readMedia.js\":\"101b90b949d9e79c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/schema.js\":\"f96057879c55473f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/serialization.js\":\"339f6803726aeefc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/targets.js\":\"9ba0fd0239b58afe\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/tokens.js\":\"a6343669abda9c85\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/watchEvents.js\":\"6a6eac6b89f82484\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/workspaceGuard.js\":\"d156560ebf5b8ac1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/writeCommands.js\":\"0cee55d91f275c6d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/alias/AliasCollisionToast.js\":\"f4cebf5ddfabbaf5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/alias/DuplicateNameBanner.js\":\"3f35f4ad1e766eae\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/alias/collisionMerge.js\":\"3e489da59221bc6e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/alias/dataExtension.js\":\"e737bdde3ebc7032\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/alias/index.js\":\"8368872422318c18\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/alias/mergeCollisionAction.js\":\"3c5bf35626e5cfb7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/alias/pageStyling.js\":\"b43a69207479a43c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/alias/rejectionToast.js\":\"e69ca7b52266a2cf\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/alias/syncProcessor.js\":\"433fb31df107c3eb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/actions.js\":\"a06295fe0f7c169f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/addComment.js\":\"c1af2f0c99eb114d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/anchor.js\":\"be8652d484d81a1d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/anchorState.js\":\"c20e35a5ecc01c8d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/commentLinks.js\":\"f4798ef632f00ed5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/commentTargetPicker.js\":\"d93212dd1595bc10\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/confirmThreadDeletion.js\":\"5fe293c4e27418ff\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/container.js\":\"b64f92fa5e102eaf\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/dataExtension.js\":\"9616d882a3a9f3e3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/deleteComment.js\":\"263b366352116a5e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/highlights.js\":\"2db6db9b2572f571\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/index.js\":\"b1890d9e6481b247\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/linkedCommentsPill.js\":\"50e8206ca94062dd\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/margin.js\":\"09cb6d8d7dc3e4e4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/marginAnchorLinks.js\":\"cc308207a589df42\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/marginSchema.js\":\"f1b11c1abdf60755\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/newComment.js\":\"d828005ae89cd009\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/placement.js\":\"5cf6e9f8cdc77caa\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/queries.js\":\"6c9b734c24cd88f2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/quotePosition.js\":\"6a0202563d1c59c4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/quotedIn.js\":\"e3a313c996037cc9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/quotedRange.js\":\"9c6c89339896d839\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/rangeRefs.js\":\"1595509902509744\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/readHighlights.js\":\"a945c2ef99681d8f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/readSelection.js\":\"9e2a9064fafb81e0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/readSelectionUi.js\":\"79893528b0f83a60\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/reanchor.js\":\"b0efa045020c8c94\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/schema.js\":\"bcf68a91dcec782f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/scope.js\":\"b004369a70952004\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/scopeThreads.js\":\"59c563111288c482\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/splitRetarget.js\":\"2936ed9d09fd3be8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/suggestionCard.js\":\"cee87a9168904899\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/suggestions.js\":\"af91b6d77122817c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/summaries.js\":\"44e4d2f1d2a5d736\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/summaryBatch.js\":\"3f2554a96259e4ec\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/surface.js\":\"f5dcf2e540100354\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/threadNavigation.js\":\"24d85ab563fa9d95\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/threads.js\":\"f549675bfc5d1479\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/ui.js\":\"66852c04f8d38a7d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/uiStore.js\":\"2c2472c31b51109c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/app-intents/appIntents.js\":\"2310844bdf3fe083\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/app-intents/index.js\":\"71a5149a1dd16c7b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/app-update-prompt/index.js\":\"01a57afc666948f5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/app-update-prompt/status.js\":\"e0f3e09778557fde\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"4450ca1191fadc97\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/MediaBlockRenderer.js\":\"34e64a2853d63d72\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/MediaDownLaneReplicator.js\":\"4bf101ed969d534e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/MediaUploadReconciler.js\":\"04e0a60ffab0d17f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/assetDownLane.js\":\"6056a500fc23b359\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/assetResolver.js\":\"6c78b85db48a0e12\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/assetUpload.js\":\"61ede481a2ac67a2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/attachmentCleanerIO.js\":\"74e44d853c3868a3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/audit/supabaseAuditIO.js\":\"de545fc77253b879\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/blobStore.js\":\"04a6736281a6e26a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/browserMedia.js\":\"4fc9cc3db6fe7c01\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/byteStore.js\":\"e097c1f6373005d3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/cleanerIO.js\":\"0502ad081aaca740\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/cleanupAttachments.js\":\"c289d272b5c76f16\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/dataExtension.js\":\"2a54c4fec8a8f0a7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/downLane.js\":\"42a88febdd3d1890\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/index.js\":\"fed3fe66910c2536\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/insertImageContribution.js\":\"3282d2f40afcf127\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/laneArming.js\":\"fb5e5b4c2ce9fc9a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/laneLock.js\":\"81f4869493a38727\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/mediaBlock.js\":\"7794c807b4a3b2c1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/mediaCapture.js\":\"902e8ad1e943d6f9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/mediaLanes.js\":\"75027582a799baf5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/mediaViewers.js\":\"ddee57add4574305\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/mediaViewersFacet.js\":\"35e64c404f472f4c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/pasteCapture.js\":\"34b0b02f33459aa1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/resolver.js\":\"e4928388cec29eb4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/retryUploadsAction.js\":\"1f12b3844c75b0c0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/storagePaths.js\":\"2c02263b62dd1fb5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/uploadDrain.js\":\"6c69c06e52d1bf0f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/uploadLaneStatus.js\":\"1c545906eeca3f32\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/uploadReconcile.js\":\"0e7cb6aff5b4513d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/uploadRecovery.js\":\"8519208556325ea6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/uploadStore.js\":\"3b50a8cd53d635f6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/useAssetObjectUrl.js\":\"49743b151edb95a3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"8a980127905e51f5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks-view/BacklinksViewSection.js\":\"5ce34eafe8465f13\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks-view/facet.js\":\"c1ad88a6adc6f8bf\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks-view/index.js\":\"87e346a30295ffc4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks-view/prop.js\":\"468810e880c268b4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/BacklinkFilters.js\":\"16d392f943605abf\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"2c6c024fad65ee9b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/BlockEntry.js\":\"1dc62bccb06fb440\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/LinkedReferences.js\":\"480e4840e1642be3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"4930f26fffbe6ed5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/dailyNoteDefaults.js\":\"cc8a539f5da35e06\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/dataExtension.js\":\"f3c5b9b512c6d1b1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/edgeExclusions.js\":\"2642402c07fc7afe\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/filterProperty.js\":\"f95feaf755eecb99\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/index.js\":\"5d3f28418cfae167\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"1caece0e7878179c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/inline-counts/applies.js\":\"f8318588c4157e0b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/inline-counts/countQuery.js\":\"6ce5d4c61f3490f6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/inline-counts/expansionStore.js\":\"12006c2abced26dc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/inline-counts/index.js\":\"e161c61ac109ba7a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"a424ad5f5cece0c6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/presentationInvalidation.js\":\"3ecca48f9aedb944\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/propertyEditorOverride.js\":\"25de865816c1a18a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/propertyFilter.js\":\"550014bcd72f6a24\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/query.js\":\"1732fbdd8c26af9c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/resolveFilter.js\":\"a618130ced426ef4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/sourceBatch.js\":\"2a8f35dce8520dc1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/sources.js\":\"fe4731539ea9d1dc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/useBacklinks.js\":\"f71681ab125f02cb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"b5a2b693053234d0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/birthday/BirthdayCelebration.js\":\"21c98cedb6f69e81\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/birthday/BirthdayOverlay.js\":\"a27778f8c0d6454c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/birthday/gate.js\":\"1a947643fb665adf\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/birthday/index.js\":\"0dd66fd632a08cc2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/birthday/wolfTheme.js\":\"43801324c63f1fda\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-drag/BlockDragLayer.js\":\"7e0f1c3d90ae7bb0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-drag/dragController.js\":\"607520033c3cfe28\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-drag/dropTarget.js\":\"2f6d8ec98a243e07\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-drag/index.js\":\"2c845999fbf7e25c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-drag/projection.js\":\"11f3674f65d64684\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-info/BlockMetaCard.js\":\"e07ec0b7d0fb822c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-info/index.js\":\"39255f1f25f05956\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-tagging/AddTagDialog.js\":\"0df9a6a40cc32341\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"72f2c7f5621e34d2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-tagging/TagNameIssueHint.js\":\"a9c4eac44525b934\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-tagging/addTagAction.js\":\"ae55bf58c741114e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-tagging/appendTag.js\":\"c28a24ac8a882c2a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-tagging/config.js\":\"c97843ab30f2bb7f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-tagging/dataExtension.js\":\"c037511520125eed\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-tagging/index.js\":\"52308c6f769ae580\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-tagging/propertyEditorOverride.js\":\"9605b4f336270f67\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/breadcrumbs/BreadcrumbList.js\":\"27a6f62d92efa221\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"702b90068014bc41\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/breadcrumbs/Breadcrumbs.js\":\"6d9184257a6361eb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"10aecb84432a2960\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"ff820dfac498045e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/breadcrumbs/index.js\":\"aa9f5cefaa07ebfa\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"9e80b0c048be310e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/CharacterCountItem.js\":\"6fba746b73ccd4b1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/ProfilePropertyEditor.js\":\"ec7b5f5604f7ed61\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/actions.js\":\"18b622ec967e8d28\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/blockType.js\":\"03f7c2a9710011b0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/charCount.js\":\"13bd957799dac95b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/dataExtension.js\":\"26c103d69b55d590\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/index.js\":\"84e6ab929d3bfe3d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/profiles.js\":\"9f65925b107d78bd\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/properties.js\":\"27eec24594a53bb4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/subtree.js\":\"bf5cce21ad19c000\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/textCounts.js\":\"3f326068177e0bc6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/colemak-keybindings/index.js\":\"2ec32ce9f3e16372\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/command-palette/CommandPalette.js\":\"a40f60927eda131d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/command-palette/HeaderItem.js\":\"3e42184030994472\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/command-palette/context.js\":\"81482814389739cf\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/command-palette/index.js\":\"d14cff289ead6930\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/command-palette/selection.js\":\"9fb20ee0b15b37c7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/command-palette/toggleStore.js\":\"03b4a7bde2baed4f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/command-palette/useCommandPaletteActions.js\":\"376bb29c47abed7b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/ContributorBadges.js\":\"5c8569aa4861fdb9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/ProfilePicture.js\":\"ff4c4dc7d93a941e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/author.js\":\"47974177496b5a7f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/codeMirrorExtensions.js\":\"bd35aa439ce4097c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/dataExtension.js\":\"040072a0135fde68\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/index.js\":\"f3bdce2ca2e3a823\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/mentionAutocomplete.js\":\"d8646dd314807925\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/processor.js\":\"1be8ee09d00e81df\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/profiles.js\":\"59f22a81ceda7093\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/queries.js\":\"283e927ce4588b11\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/schema.js\":\"7ce7aaefff3d27e8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/useCommentAuthor.js\":\"96f489d5bd301ef7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"591ed4fe3a16b86b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/cursor-follows-scroll/followOrigin.js\":\"9989c695665573ff\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/cursor-follows-scroll/index.js\":\"d4a423e8164834ec\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"f726d3cfaf4b3e9a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"5f3885a4350eebe9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/CalendarGrid.js\":\"1c85465e24588a1c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/DailyNotePicker.js\":\"f53314027eebd359\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"59da8c3310cf20df\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/DateNavDecorator.js\":\"64dc01fc9d608e31\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/DateScrubOverlay.js\":\"836c55d4c66887d7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/DayPropertyControl.js\":\"55774086c2e0f774\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/DayValueReferenceControl.js\":\"1f02740477444397\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/HeaderItem.js\":\"869a4cd105683fa0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/ReschedulePicker.js\":\"f5c5b1f80e3ff5a1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/SpreadDatesDialog.js\":\"b202b7398d00605a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/actions.js\":\"68e16adc23334ac5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/blockDateAdapter.js\":\"9db8e8447f192ab8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/calendar.js\":\"ac005bb56c154e78\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/dailyNotes.js\":\"5299df999e07b9a6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/dataExtension.js\":\"3f491453ebed7cf4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/dateScrubActions.js\":\"8ae131d7b6be9b8d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/dateScrubGesture.js\":\"eb5fe5203735c68e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/dateScrubGestureActions.js\":\"ff048238eb124df2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/dateScrubRecognizer.js\":\"ecd77bead75757a4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/dayProperty.js\":\"0a43537582365ce2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"bbb4d3c28a416bfb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/deletionGuard.js\":\"1fedb926e6921910\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/dueQuery.js\":\"80058ce158412842\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/index.js\":\"d20acb1046c46d02\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/landing.js\":\"b6e7a5a43d1597af\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/localSchema.js\":\"90a7c493429eda02\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/referenceDateAdapter.js\":\"ff9d3f30e1be454a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/rescheduleAction.js\":\"942174d0eed973be\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/schema.js\":\"7db104bb4cb3c1bc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/spreadBlockDates.js\":\"c4b528efd6a291c8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/spreadDatesAction.js\":\"2c562c81c564e666\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/today.js\":\"1c6bf4dc929cf5a5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"6ea61e2ec036a860\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"f473d98e50ed0d17\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/audit.js\":\"8b768f9cec2f5a46\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/auditAction.js\":\"703504346b9b0aad\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/auditRanges.js\":\"53aa4d3e4b566d81\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/diagnosticsSource.js\":\"90058e61864e75e7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/divergenceScan.js\":\"912827144185c358\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/index.js\":\"37ed7d7838c310b2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/propertyChildrenChecks.js\":\"9eb071e3b838450e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/referencesMirror.js\":\"59431c4a29ea7b9e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/rowJson.js\":\"17773269069986e3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/schedule.js\":\"984103d0cc49c064\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/store.js\":\"58c1ec9faea3384c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-maintenance/action.js\":\"9ba3f67b4c5b91c6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-maintenance/index.js\":\"7e3359512e037640\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-maintenance/plugin.js\":\"8dc97176af4eea13\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"8e2377f3946ad3a5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/actions.js\":\"5435fd7abd86392c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/changeMarker.js\":\"7205723b45913d03\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/diagnostics.js\":\"4f020bba9ac62aad\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/fileSystemAccess.js\":\"3123d80a0540bf89\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/filenames.js\":\"224c9309677ddc16\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/index.js\":\"0e62ad86e671e347\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/mirror.js\":\"fe2a5a1ea6d354f0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/runLock.js\":\"579039a98a290e8e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/runtimeHealth.js\":\"54a9e2f7c90a1c84\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/schedule.js\":\"2102d23e739f387b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/store.js\":\"3e1642364f422878\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/default-themes/index.js\":\"5aa0aea64928f244\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/default-themes/themes.js\":\"41d3b96122dd66d1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/diagnostics/facet.js\":\"f7c09c55a6804dea\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/diagnostics/useDiagnostics.js\":\"13127c606755c51d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extension-prompts/dismissals.js\":\"c11c6093a45830f3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extension-prompts/index.js\":\"2f9852c738a69ad9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extension-prompts/status.js\":\"c85463d8a2d601cb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extension-prompts/store.js\":\"0fe15930a06e8680\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"d9f87be0eb2e2a4f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extensions-settings/ExtensionsSettings.js\":\"17de17b16cbb850a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extensions-settings/actions.js\":\"1081970b87680264\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extensions-settings/config.js\":\"dda96b91bc19c037\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extensions-settings/dataExtension.js\":\"4cbc920ca930d3b8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extensions-settings/effect.js\":\"10b8ce7d1b718473\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extensions-settings/index.js\":\"45d6b5eac74be236\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extensions-settings/propertyEditorOverride.js\":\"d49f015b1b7f418a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extensions-settings/useToggleTree.js\":\"c90e05dd512e30f8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extract-type/ExtractTypeDialog.js\":\"e96a58e728cdfe7b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"bb5ac192d711d8f0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extract-type/PropertyShapePicker.js\":\"224b1b01b92a7bb3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extract-type/action.js\":\"da71443212e0b0b9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extract-type/index.js\":\"3f496ab07fb2dcd0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/find-replace/FindReplaceDialog.js\":\"400e0170dded5180\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/find-replace/HeaderItem.js\":\"392c23acf7db2e8d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/find-replace/dataExtension.js\":\"db294fa7ed7ca489\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/find-replace/index.js\":\"ad5bd640b1ffd91d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/find-replace/search.js\":\"6e26b99c60c19e7a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/find-replace/toggleStore.js\":\"20f6672517e7c43b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/LocationPropertyEditor.js\":\"f603faee0c04168f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/MapView.js\":\"3c2fbec0233dc940\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/blockTypes.js\":\"f3d5c2da71e93719\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/codeMirrorExtensions.js\":\"0ae2555589fdd26e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/createOrFindPlace.js\":\"1118d8bf7d23d31c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/currentLocation.js\":\"1ec409fbac207a5c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/dataExtension.js\":\"424b41d330e5eb03\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/geoContentDecorator.js\":\"d36ad738237fdfd0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/googlePlacesClient.js\":\"6e765ee66315bb0e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/index.js\":\"58c9b7830a744d6b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/locationsPage.js\":\"b55e49b7f63f73b3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/mapViewport.js\":\"28bb549781f61a9b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/pickCurrentLocation.js\":\"27283075cb8a72fa\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/placeAutocomplete.js\":\"1e7792812efbdc7d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/placeNameCollision.js\":\"830de5101b9e9031\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/properties.js\":\"e139baa32d357b92\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/propertyEditorOverrides.js\":\"ee6be1facae80ecd\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/query.js\":\"ec22155b81dcd2b4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/usePlaceSearch.js\":\"f31a76e5c5dbbd7c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"5d1fbb8334d9bdff\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"0d1913d1c258ebfe\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"e0d5741426cb6ddc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/config.js\":\"51d2b5aa3e82c97d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/dataExtension.js\":\"9bd6c2886d1bc680\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/facet.js\":\"5e35058c8d299b45\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/grouping.js\":\"4a54b7ea6bf05fc9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/index.js\":\"41ca202891d253fd\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"c16dc501905ff470\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/query.js\":\"5130201db4d84def\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/resolveConfig.js\":\"f242217c4e3a0ef3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"33581f085a7cc915\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"2e18e83de27dc9a7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/HtmlDocumentContent.js\":\"b19b8320773e2ff5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/HtmlFrame.js\":\"826ac73df05fde5f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/actions.js\":\"28551344711fecc7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/blockType.js\":\"98bb8f51a89f586e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/confirmRunScripts.js\":\"5cee95541d962ef9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/dataExtension.js\":\"bf02995d89d30ca7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/frameAnnotations.js\":\"88a5d16a194665a2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/frameDocument.js\":\"c88a5c77f3326bb0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/frameTheme.js\":\"62837df91dc60bd5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/index.js\":\"4b7b885575672ffd\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/scriptConsent.js\":\"56f54e029736b64c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/sourceMap.js\":\"b239bdf7211be9ac\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/useDocumentScripts.js\":\"a5153b26d60374e4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/interaction-metrics/index.js\":\"24c4d700dcd6d037\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/interaction-metrics/record.js\":\"3f57ffd886acdf28\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/interaction-metrics/recordStore.js\":\"c18df3ddc23d3cc3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/interaction-metrics/responsiveness.js\":\"fb6da23b58965108\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/interaction-metrics/schedule.js\":\"af4c015bc6477fde\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/interaction-metrics/sessionContext.js\":\"6e291f960cbb275a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"9536d18845354600\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"bcbf777dfbed7309\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/actions.js\":\"6a4b023c387c640c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/config.js\":\"53f0c3139afee31f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/dataExtension.js\":\"59c48bd15824563a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/effect.js\":\"528b04787c6e3316\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/index.js\":\"a7673907f5e1ae96\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/keyCapture.js\":\"373cf35d773151e6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/overrideStore.js\":\"67ee5b02857797ea\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"550e282ecdcb960d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/left-sidebar/HeaderItem.js\":\"d2b7c51fe6da43a2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/left-sidebar/LeftSidebar.js\":\"94d97e0923439d7c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/left-sidebar/actions.js\":\"3e48fd2b285e6da5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/left-sidebar/facet.js\":\"d4f9bd64790437d7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/left-sidebar/index.js\":\"0cf2ffa698ebc617\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/left-sidebar/shortcuts.js\":\"82c08226aec6e701\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/left-sidebar/toggleStore.js\":\"c813809f6acf9d4f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/merge-blocks/MergePicker.js\":\"352ea44a67fc7025\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/merge-blocks/index.js\":\"f7779133c1bac863\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/merge-blocks/mergeAction.js\":\"ecf6c0a7d879c379\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/merge-blocks/strategy.js\":\"7c5c3b35ca028c13\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-bottom-nav/Button.js\":\"bd67c453e13b4af3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"962167c971d609c7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-bottom-nav/defaultItems.js\":\"2e90ab765b8c921b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-bottom-nav/facet.js\":\"5190e686a6f57b15\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-bottom-nav/index.js\":\"8a8e204af0cba22d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"13a2d7fa34b2216a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-keyboard-toolbar/actions.js\":\"ac4218b138c443c4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"fa26321abb9ddb72\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-keyboard-toolbar/facet.js\":\"4aa2307f19e56986\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-keyboard-toolbar/index.js\":\"b8a72ee6d71442db\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/move-blocks/MoveDestinationPicker.js\":\"99fa31085bdc995e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/move-blocks/blockSubtreeMembership.js\":\"4efab723c37b8865\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/move-blocks/contextMenuItem.js\":\"9c66f36b918a533b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/move-blocks/index.js\":\"a1363eef5f50eb8c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/move-blocks/moveAction.js\":\"1a380783b1bdaaf2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/move-blocks/moveBlocks.js\":\"d45d346fb6ad2079\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/move-blocks/selectionAfterMove.js\":\"1a5f5ab0768b1c49\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/onboarding/TutorialBanner.js\":\"2a8713703e7f0d4e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/onboarding/action.js\":\"17156a29b4d56ba9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/onboarding/bannerDismissal.js\":\"e2012389de2ac8bf\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/onboarding/documents/cheatSheet.js\":\"7996a893542736fe\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/onboarding/index.js\":\"e30e10a1c1b525df\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/onboarding/keys.js\":\"6f530d92a88f6bf6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/onboarding/landing.js\":\"62acfde4ebf4919a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/onboarding/outline.js\":\"220abcc07902aa77\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/onboarding/seed.js\":\"fe73bc42637c0b5d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/PerfTrendDialog.js\":\"03630e2afa51a6b9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/analyze.js\":\"1edca254f8813a2c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/diagnosticsSource.js\":\"7a814b26e427839d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/index.js\":\"2f5fa5cb61f6e736\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/load.js\":\"e8a604fdd50cf6e2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/monitorRun.js\":\"6ae7de90b71e8934\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/schedule.js\":\"12d5fa51fe995b18\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/series.js\":\"2386f34cd02dd3c9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/store.js\":\"b6341e0cf3499b35\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/trendAction.js\":\"c464c7e9964713b7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/verdict.js\":\"a85f6c6feed918a7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/plain-outliner/clickToEditAction.js\":\"1b814fe601c70c69\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/plain-outliner/index.js\":\"0f63c0bb79844d79\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/plain-outliner/interactions.js\":\"f7f509241fba3550\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"fc1550a30c3bfaaf\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/properties-migration/MigrationGate.js\":\"31708f13aa8e0499\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/properties-migration/MigrationGateDialog.js\":\"9d7254a4c0a401a1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/properties-migration/action.js\":\"0cc1a954178a23b4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/properties-migration/index.js\":\"ed88e8c418a61fe7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/properties-migration/localRunMessage.js\":\"87c60d61f846e622\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/properties-migration/plugin.js\":\"2dcaa3ce32900df5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/properties-migration/progressReport.js\":\"43b02d619a098a76\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/properties-migration/sweepProgress.js\":\"571919c330284ec1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/property-rows/FieldRowRenderer.js\":\"ce4fd7c49a7d4202\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/property-rows/ValueRowRenderer.js\":\"b0cfe53aa1228f27\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/property-rows/actions.js\":\"37ea29bf4627037c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/property-rows/autocomplete.js\":\"f8d3bf4b286a860c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/property-rows/fieldRow.js\":\"7f556f3ecdd4ba42\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/property-rows/index.js\":\"ccc8c54a5b093be2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/property-rows/referenceWarning.js\":\"ad63d0e89ce576be\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/property-rows/valueAutocomplete.js\":\"72f3294fef4213ee\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/property-rows/valueSchema.js\":\"a3ccb33ae83270ce\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/quick-find/HeaderItem.js\":\"9074bdde08990fdd\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/quick-find/QuickFind.js\":\"53d096aec3d27fe5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/quick-find/index.js\":\"e225151f52eb91b8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/quick-find/recents.js\":\"a7753e44ff28563a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/quick-find/resultItems.js\":\"28ea7527a0384d0f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/quick-find/selection.js\":\"729d183fd777c48f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/quick-find/toggleStore.js\":\"fc98615bb99ee3ac\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/recents/HeaderItem.js\":\"286424e1c7cbde55\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/recents/RecentsPageBlockRenderer.js\":\"6ba2397c548633f8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/recents/grouping.js\":\"bac8249f1c682ba5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/recents/index.js\":\"040438e9289b68cf\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/recents/target.js\":\"cfd94d63efbaf170\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/codeMirrorExtensions.js\":\"01b76679ac586edf\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/contentPrefill.js\":\"95485e4754ef6672\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/dataExtension.js\":\"ec9c87695313f8b6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/index.js\":\"f23d59ed70049549\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"736316d7283193d7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/invalidation.js\":\"eba0879d9397a904\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/localSchema.js\":\"f19d298f35cbc595\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/markdown/blockrefs/index.js\":\"11b2aa4bdbbcafd7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"2dfe2e2d6bb013ec\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/markdown/index.js\":\"3035ea28f9f93328\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/markdown/referenceNode.js\":\"0c723f70feff1a53\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/markdown/remark-reference-occurrences.js\":\"7caa8e1ddc038fa5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"95c041a0102bc5b1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/markdown/wikilinks/index.js\":\"56c329997022febc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"c34e9b7e9bac7315\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"44fc911e7e5b1a96\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/mergeRetargetProcessor.js\":\"e22b4649acd880c3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/parseFence.js\":\"428d87d5efd00b40\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/referenceParser.js\":\"490eefd6d47d7d66\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/referenceProjection.js\":\"fd2f8876522385d5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/referencesProcessor.js\":\"a56c11df722ff254\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/renameProcessor.js\":\"efe40b0951603554\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/spanReplacement.js\":\"d64bb6c3c4852c63\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/rich-paste/htmlToOutline.js\":\"a091f569bc80b9e0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/rich-paste/index.js\":\"fb846fecb7b49cbe\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/rich-paste/normalizeClipboardDom.js\":\"9662d19c3375941a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/rich-paste/pasteDecision.js\":\"938b31bd769aba8e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/action.js\":\"ea8471d55f180ddc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/blockIds.js\":\"d36f62e5d4d960b6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/content.js\":\"83167c198c75ead5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/effect.js\":\"eadc63b89e62c9e9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/ids.js\":\"303fec4a192a9516\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/import.js\":\"4f6ade26d41abf10\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/index.js\":\"db252a7b875ad8bf\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/plan.js\":\"e99c4e42f778607d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/plugin.js\":\"0b685cc9d2962423\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/promotion.js\":\"5925984b54298538\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/properties.js\":\"fe5417bdac838662\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/references.js\":\"973d2c5be7f8e001\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/report.js\":\"7ae7dec7fa453071\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/roamMemo.js\":\"5acb0197857e4e1f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/runtime.js\":\"8d02abc0c7a2f4e6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/schemaReconciliation.js\":\"cb24647b7c6b0b77\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/srsMarkers.js\":\"ef27fd1734df70d8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/todo.js\":\"cc139cda8717413e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/typeCandidates.js\":\"725aeadb401d7228\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/types.js\":\"4bfe9abc988d6d56\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/search-health/index.js\":\"7e57ebd164431d7e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/search-health/store.js\":\"43cab39ac2b9ada6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/shortcut-help/HeaderItem.js\":\"8c4905c97a5db1a3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"7d12b4663ec81571\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/shortcut-help/index.js\":\"f29be12cb6d7f7b5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/shortcut-help/model.js\":\"a2ba4cf455730538\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/shortcut-help/toggleStore.js\":\"ce3e345220c6f377\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/shortcut-help/useKeyInspector.js\":\"41b053b426a07011\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"3caf2fa32253db8b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/spatial-navigation/ShellDecorator.js\":\"1d6807cc687b833c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/spatial-navigation/actions.js\":\"18b381f03fd0eeb0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/spatial-navigation/exclusionsFacet.js\":\"c8aeefc2653573e5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/spatial-navigation/index.js\":\"b6ade8e7b054a058\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/spatial-navigation/shell.js\":\"e029c939cc74dbc3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/spatial-navigation/surface.js\":\"1c652ab1c488675f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/spatial-navigation/walker.js\":\"510d22e4baa1e7f2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/RescheduleToast.js\":\"e49f2dad33b23981\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/dataExtension.js\":\"be08804a09d226a3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/index.js\":\"e4e8ba4ff5558b90\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/indicator.js\":\"6d2cd012c35b10f4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/moveSrsState.js\":\"7ca6a252b47b67ab\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"2bc70011c09680c7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/scheduler.js\":\"5008e1706611e343\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/schema.js\":\"7ae022b1fda10211\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"d94f5fb349843721\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/srsClipboard.js\":\"cca2da8618bb9013\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"e4ccc7cb4be52c36\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/DailyNoteReviewHint.js\":\"d83000d80f40ac3d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/DeckPicker.js\":\"a3f3d5ee3ecca940\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/ReviewControls.js\":\"2ddb537adae68455\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/ReviewDeckRenderer.js\":\"3384af474d23148b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/ReviewSession.js\":\"d9d1e9075e57d995\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/actions.js\":\"8efd361f6fd60488\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/archive.js\":\"cc4560a9b39125b6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/dataExtension.js\":\"caea147fcc607ee9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/deck.js\":\"6e8e6a938fa2e8cd\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/dueQuery.js\":\"0c86cf0dd6e069af\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/gradeDecision.js\":\"10f1bab89d9ae33a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/index.js\":\"9c30285ef2430100\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/keyHints.js\":\"388f857f02cc2962\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/reviewCardLayout.js\":\"47c28ac0783d576b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/reviewProgress.js\":\"76a44aaec5f253c2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/schema.js\":\"39d5c926ad1f8e3d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/useDueCards.js\":\"9dff94476f143b68\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/startup-metrics/index.js\":\"d5484b64a52f8315\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/startup-metrics/record.js\":\"caf7b57ff87eeb88\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/storage-persistence/index.js\":\"0c0dcc4de05bf152\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/storage-persistence/persistenceStatus.js\":\"29b86388fb7119bb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/storage-persistence/requestAction.js\":\"010282f941cca93c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/supertags/TypeChipsDecorator.js\":\"43df5a345b144ba8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/supertags/codeMirrorExtensions.js\":\"ffa4f9c400c89b30\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/supertags/index.js\":\"41fa29b8dcf95de2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/supertags/typeAutocomplete.js\":\"63ecda80515c9ad9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"298bb10c9fee4857\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/swipe-quick-actions/actions.js\":\"b0d42d33eb894f0a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/swipe-quick-actions/anchor.js\":\"45bc2017ce3202c0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/swipe-quick-actions/events.js\":\"a5b7fdf963756c9c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/swipe-quick-actions/gestureActions.js\":\"ca378c1eb6783163\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/swipe-quick-actions/index.js\":\"deb7129dba1d6754\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"6f4669793eb49891\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/sync-metrics/collect.js\":\"9170c9a742ef39e6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/sync-metrics/index.js\":\"fae75235e354015c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/sync-metrics/record.js\":\"091fed12198b3db2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/system-status/RejectionDialog.js\":\"7d5437ef2abc28d0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/system-status/SystemStatusHeaderItem.js\":\"b02625a19f1ba7b2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/system-status/index.js\":\"4f452fe5521e77c0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/system-status/model.js\":\"c97cf167dbb3264a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/system-status/queueCounts.js\":\"08c690a3511e6a16\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/system-status/rejectedHelpers.js\":\"c74cfa13b7f5face\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/system-status/rematerializeAction.js\":\"eb9bb165b4436354\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/system-status/useHysteresis.js\":\"0675d2854311798e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/ColumnHeaders.js\":\"092f9cf06210f4ae\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/QueryUi.js\":\"cf73f684b0f26150\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/TableLayout.js\":\"933e1fa7fd468172\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/actions.js\":\"6da0004ba2921708\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/cellEdits.js\":\"1f05df1fedc90ec6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/childrenViews.js\":\"21dd35d00058ddaf\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/columns.js\":\"493f85cb94c3da4b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/controller.js\":\"3c3cb72b291f487c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/convert.js\":\"bfb2d30370da377d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/dataExtension.js\":\"048bd7f219919df7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/index.js\":\"dbf07fa669276085\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/keys.js\":\"6fdb37440cbb58fd\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/model.js\":\"bfcae5d0b9dc0bbc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/query/QueryText.js\":\"fbd7cbf9adf2788c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/query/backfill.js\":\"0b98ee827e2e1b6c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/query/completion.js\":\"798e34d91d8a45b3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/query/format.js\":\"88fbf04c1c458634\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/query/parse.js\":\"2ded3874f7e0b06c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/query/queryValue.js\":\"e3f937cebd24489e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/query/registrations.js\":\"06cf7e0931c389dc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/query/source.js\":\"e741f11efd6003a4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/registry.js\":\"0af8ffdc26011ed6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/rowGutter.js\":\"0774981af02b26eb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/rowVerbs.js\":\"257c6b474c6c2049\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/schema.js\":\"f54f0645a763f1fa\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/sort.js\":\"92ca2e0132fa84fe\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/theme-toggle/effect.js\":\"154dd434e51f7ff9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/theme-toggle/index.js\":\"fa33341fe646285e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/theme-toggle/theme.js\":\"6dd537caaecc4045\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/todo/actions.js\":\"27f1d86ca471658a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/todo/dataExtension.js\":\"5dc4c100ebfcecb7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/todo/index.js\":\"0601f01b51c042a3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/todo/schema.js\":\"355b4400f3aea442\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/touch-selection/TouchSelectionLayer.js\":\"2343711c1446859a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/touch-selection/actions.js\":\"8b3e7939b4259c1b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/touch-selection/defaultItems.js\":\"c1f367d2e619773f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/touch-selection/facet.js\":\"5164af6ac6c6133c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/touch-selection/holdRecognizer.js\":\"69dd0b3de9f8392e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/touch-selection/index.js\":\"98a70f81a383dcbb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/update-indicator/UpdateIndicator.js\":\"575c8d9e3e49c789\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/update-indicator/index.js\":\"b77394c3951972a0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/update-indicator/loadTimes.js\":\"7096ddcd34dd38d5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/VideoNotesRenderer.js\":\"31f19649052630fb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/VideoPlayerRenderer.js\":\"2974429e2e3ca005\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/VideoTimeStamp.js\":\"9dd99569a1d13b47\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/actions.js\":\"3c9591c62fa73ec6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/index.js\":\"d93f1603aa550a81\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/markdown.js\":\"9b13ab001d5df317\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/notes.js\":\"3af091b7a326936e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/registry.js\":\"e086ee07341d01bb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/remark-timestamps.js\":\"5f6c0e44c5d73948\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/view.js\":\"fa3df612d5d66834\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/vim-link-hints/LinkHints.js\":\"aaf5439a3dda3ef4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/vim-link-hints/index.js\":\"47fed3067dce31b8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/vim-link-hints/model.js\":\"f5463a1fdc76ce61\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/vim-link-hints/settings.js\":\"fc69b58c75a4b018\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/vim-normal-mode/actions.js\":\"87bca28e51af23c2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/vim-normal-mode/index.js\":\"2f92b20b4ab2fe20\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/vim-normal-mode/interactions.js\":\"6f687b92944e8e9e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/workspace-header/index.js\":\"41617de9625d6b53\",\"/knowledge-medium/pr-preview/pr-1935/src/registerServiceWorker.js\":\"5d1bf800a0344106\",\"/knowledge-medium/pr-preview/pr-1935/src/requestPersistentStorage.js\":\"044841ab58c2400f\",\"/knowledge-medium/pr-preview/pr-1935/src/services/authRequestDeadline.js\":\"c4a819fb853c5a0c\",\"/knowledge-medium/pr-preview/pr-1935/src/services/authStorage.js\":\"335dfd284a8a2e32\",\"/knowledge-medium/pr-preview/pr-1935/src/services/powersync.js\":\"812089f58c472dbf\",\"/knowledge-medium/pr-preview/pr-1935/src/services/supabase.js\":\"e414346ace8e6b11\",\"/knowledge-medium/pr-preview/pr-1935/src/services/uploadErrorClassifier.js\":\"d7abba96f408a48c\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/ActiveContexts.js\":\"c07d35068028d194\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/HotkeyReconciler.js\":\"e6196e0ec5a5504c\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/WipeLocalDataDialog.js\":\"68df928a411190db\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/actionDispatch.js\":\"433449da41fae61f\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/actionKeyHints.js\":\"0bb3424bcc211927\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/actionRefItems.js\":\"3519b233b861ddf1\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/applyKeybindingOverrides.js\":\"0013bdeddab8dfae\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/blockActions.js\":\"db4c569a8ba9dd60\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/blockMergeGesture.js\":\"bb602e15bd26af86\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/canonicalizeChord.js\":\"bb6215c7415fe1f4\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/defaultContexts.js\":\"0c1187dd910a4d4d\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/defaultShortcuts.js\":\"e4bd226356d53d8c\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/effectiveActions.js\":\"295ffa6fa4210eda\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/formatChord.js\":\"a24aa772b22b1896\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/gestureAction.js\":\"a9e085015c1585fc\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/gestureBinding.js\":\"8752fc3f3b41f058\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/holdRegistry.js\":\"d76e7f954d41b481\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/keybindingConflicts.js\":\"fdb53b79ac1c297b\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/keybindingOverrides.js\":\"96afa9bcb553eb3d\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/pointerAction.js\":\"a73e45b8d16cda95\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/resolve.js\":\"beb1d19bdb4f4c25\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/runAction.js\":\"ceaae54a5f86de81\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/sequenceMatcher.js\":\"cd8afb4ca1a1cb3b\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/types.js\":\"cfed4245b14eab02\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/useActionContext.js\":\"af881b1f6bc582f8\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/useActionDiscovery.js\":\"0f8f4f9c67866bd8\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/utils.js\":\"9e17ba2cb328550d\",\"/knowledge-medium/pr-preview/pr-1935/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1935/src/sw/bootStore.js\":\"f862864a18c29407\",\"/knowledge-medium/pr-preview/pr-1935/src/sw/previewDatabases.js\":\"d8d9cd30204ad723\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/byteTransform.js\":\"969ae67500e5dca3\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/attachmentCleaner.js\":\"560f9978df159b28\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/bundle/attachmentParts.js\":\"2bf2a547a58573cd\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/bundle/bundleParts.js\":\"dd3f20adb96e928d\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/bundle/bundleRecord.js\":\"9a6956747ec09bf7\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/bundle/manifest.js\":\"064db7fd907c5556\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/bundle/takeBundle.js\":\"651f2efdc972c062\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/bundle/verifyBundle.js\":\"6c3ff6876e485289\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/cleaningStage.js\":\"07841055e77b6792\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/conversionKey.js\":\"bea3f93af06d4d68\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/conversionServer.js\":\"401e0acf13c18453\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/flip.js\":\"a5f7d2d471601eb7\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/flipAttempts.js\":\"1a287eb38f68b067\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/pages.js\":\"227cc0c3ec4cca92\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/preflight.js\":\"45a1dddc9e46a119\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/reseal.js\":\"275ab8589dd32ac1\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/runConversion.js\":\"a592fa6ddb5eb144\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/runLock.js\":\"b191a3aa01cf2d86\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/sealing.js\":\"91cc0f9062a9d44f\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/sealingStage.js\":\"e3d6b85a62785778\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/stage.js\":\"439911a975a43b22\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/verifyReseal.js\":\"c2c10be6dd0dd952\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/aad.js\":\"356595d19afccb9d\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/aead.js\":\"46b2212136a31c66\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/base32.js\":\"d1b2b557e2b9b0fe\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/base64url.js\":\"1c783d48a9aba635\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/binaryEnvelope.js\":\"fae6da0cfcce5527\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/byteAead.js\":\"570b31c8d52f00ff\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/canary.js\":\"3dfe95a7a1e7077b\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/contentHash.js\":\"701398517311bcad\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/contentKey.js\":\"18005f4cd717027a\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/derivedIdNamespace.js\":\"d5d94257ccce503a\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/envelope.js\":\"0ca7d89280ea2a33\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/hex.js\":\"8987f65eda9b1a7e\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/sha256Hex.js\":\"a356864c6f4db6ea\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/workspaceKey.js\":\"095bdcb6072ff5d9\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/conversionState.js\":\"df4afdd5cc0d5d1e\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/flows/createEncryptedWorkspace.js\":\"f09029ddfa428bf6\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/flows/pastedKey.js\":\"10964a6c6969e748\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"cb4f13872e0fd55c\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/flows/upgradeWorkspacePin.js\":\"67607c7739777873\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/keyStore.js\":\"43a5ecbde9f07fae\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/mintWorkspaceKey.js\":\"4f581f3d3b45707f\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/modePin.js\":\"5d198a7e1491eb5a\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/openWorkspaceKeys.js\":\"ebce82e3ab3f7867\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/resolveWorkspaceEntry.js\":\"7c50d31ba07fef98\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/resolver.js\":\"c48ac8ec0531a41c\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/workspaceAccess.js\":\"eeb87f21c42f2a1c\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/transform.js\":\"1f00864bc76e1089\",\"/knowledge-medium/pr-preview/pr-1935/src/themeBootDefaults.js\":\"5a7fbb034cbb14b6\",\"/knowledge-medium/pr-preview/pr-1935/src/types.js\":\"42279ff43a612d4b\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/ClientLocalSettings.js\":\"96b9888e57b28ecb\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/abortableSleep.js\":\"bfa3dacacdac0c9d\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/array.js\":\"29dcf90a799209c7\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/backlinkAutocomplete.js\":\"9ed5efb29ec3bd59\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/blockCrumbs.js\":\"31978aaf5023d701\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/blockrefAutocomplete.js\":\"1ba79fd955e48115\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/cadencedIdleJob.js\":\"2460dde2eeeee81b\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/callbackSet.js\":\"a9f70a142d7632ba\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/clientId.js\":\"d894e6e6981cc174\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/codemirror.js\":\"25af5b969623a659\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/codemirrorCompletion.js\":\"f512d2ce0f9667cd\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/copy.js\":\"c9b35c2754122be0\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/dailyPage.js\":\"686d02e7b8d5d5f9\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/dbForensics.js\":\"c5e01f3a8c8fa6bc\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/dbForensicsHooks.js\":\"b60279cae1634054\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/deleteBlockThroughUi.js\":\"76c6f4e36bc0370f\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/dialogs.js\":\"76059d00c5fd8c66\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/dom.js\":\"f8511911552299bb\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/downloadBlob.js\":\"4a8a5d523fceeca0\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/drawnWalk.js\":\"30a2f6f395ab985a\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/exportSqliteDb.js\":\"77fe59f8cf53a827\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/fileSystemAccess.js\":\"f475577bf2646ae3\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/flipSlide.js\":\"3e4f9bd446d9bba7\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/fnv1a.js\":\"559fec61dc6c1128\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/formatBytes.js\":\"49a2bec4f34d9c10\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/fuzzyRank.js\":\"208f1b40ccac1340\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/idbKeyedStore.js\":\"5d867bffdcae1263\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/idleCallbackPolyfill.js\":\"40fd4fea17bebbb3\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/keyboardAwareScroll.js\":\"5e7919d6b36a13bf\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/keyboardViewport.js\":\"719402f0b2f9eff7\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/lastWorkspace.js\":\"004f433a443ec214\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/layoutColumns.js\":\"d90886dd2ca3fd39\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/layoutSessionDom.js\":\"2abb6a3821d50f51\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/layoutSessionId.js\":\"d2d0bd4d86f79e9b\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/linkClickGestures.js\":\"8b780cb1642ef5c1\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/linkTargetAutocomplete.js\":\"39746b32ece7ed5c\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/localDbCorruption.js\":\"b2dc47184aec670e\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/localDbRecovery.js\":\"415e6eb0395ffed7\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/markdownParser.js\":\"7a0cdcb78ca1d150\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/memoize.js\":\"c3bb55fff35ed610\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/nameFieldCommit.js\":\"c1c8b68cdf8394de\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/nameList.js\":\"7f0d3f6f3b2021a2\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/navigation.js\":\"2b43caceb876b9d5\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/omnilinerNamespace.js\":\"fa82a4fe9c9e2a0d\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/opfsPageScan.js\":\"aa54ee33833d06dc\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/panelClearance.js\":\"1f4e0c6ce9bdaad7\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/panelHistory.js\":\"60d665a2182cb777\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/panelLanes.js\":\"ef7473dce4e9f34c\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/panelLayoutProjection.js\":\"943b40193ae62a85\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/panelScrollAnchor.js\":\"04f07d5a7c0d61dc\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/panelUrlFlags.js\":\"149fd4c83bc150ca\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/platform.js\":\"b264d1fb767a90ed\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/pluralize.js\":\"19f5654eb51707bc\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/propertyCreation.js\":\"387d433afbdadad7\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/propertyNavigation.js\":\"0b072b93af4fef4b\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/propertyValueContext.js\":\"fb0b17d7b663c402\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/react.js\":\"b0b1dbbafd38c754\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/relativeDate.js\":\"ed43629c0f26c26f\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/relativeTime.js\":\"5fe939dcb3ae5f4b\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/renderScope.js\":\"4361a21105e42d5c\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/resolvedThenable.js\":\"4d345e88ea46f5a8\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/routing.js\":\"26218819c137acb8\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/safeMode.js\":\"534ed8f398fdcaf4\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/scheduleIdle.js\":\"dcdf8a75cdf6af1a\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/screenWakeLock.js\":\"ff6cf9592ff297ba\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/selection.js\":\"a17c58995daec5a0\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/softKeyboardGrab.js\":\"12a27f19520280bd\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/startupTimeline.js\":\"9d2fa977f638d96a\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/state.js\":\"a8e2d3ac66f05126\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/string.js\":\"876bb6ada4ce33a5\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/surfaceZoom.js\":\"e032d63f12051040\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/time.js\":\"1d22cbf761166ecb\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/toast.js\":\"708e7fc47f73e219\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/toggleStore.js\":\"7b9622e0f06cb1d2\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/untilStopped.js\":\"a9558fdd8597b79b\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/userActivity.js\":\"09fc10c091c50838\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/viewTransition.js\":\"8b110be394fe1420\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/viewport.js\":\"66809dc4ca05b97b\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/webLock.js\":\"5cafb776213bb6c7\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/workspaceRecovery.js\":\"9d55eacd8a033fc3\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/workspaceSnapshotStore.js\":\"4e4d9b67d928a75a\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-compiler-runtime.js\":\"24106a538e68ff18\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-dom-client.js\":\"b4ae52867cd56efc\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-dom-server-edge.js\":\"53495408f7417907\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-dom-server.js\":\"aba265e5ed2cbd81\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-dom-static-edge.js\":\"8ae5650fe8cc8513\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-dom-static.js\":\"d8d727c7c3a5e511\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-dom-test-utils.js\":\"9d548f753a0a7da1\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-dom.js\":\"12989e09583e93b2\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-jsx-runtime.js\":\"db3b0af707a788d2\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react.js\":\"71ac157da7b00842\",\"/knowledge-medium/pr-preview/pr-1935/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1935/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1935/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

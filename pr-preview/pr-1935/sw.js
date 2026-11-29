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
		buildId: "3def5aaa3ffb-9b3d83fe",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1935/\":\"7bcfbbb251f31e4a\",\"/knowledge-medium/pr-preview/pr-1935/index.html\":\"7bcfbbb251f31e4a\",\"/knowledge-medium/pr-preview/pr-1935/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1935/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1935/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1935/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1935/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1935/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1935/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1935/assets/FacadeVFS-DwV6uYHa.js\":\"ff3a995b28fc6700\",\"/knowledge-medium/pr-preview/pr-1935/assets/OPFSCoopSyncVFS-D_sXn4cM.js\":\"c2f26a7bfc58aecc\",\"/knowledge-medium/pr-preview/pr-1935/assets/OPFSWriteAheadVFS-CfzX6nrP.js\":\"da4cda92e014f6df\",\"/knowledge-medium/pr-preview/pr-1935/assets/wa-sqlite-15Dblu_y.js\":\"65e39b7cee2dd58e\",\"/knowledge-medium/pr-preview/pr-1935/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1935/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1935/assets/wa-sqlite-async-BPj-LYOP.js\":\"84bcaebf02f36d2d\",\"/knowledge-medium/pr-preview/pr-1935/assets/worker-BpHY5kQy.js\":\"d2457c156b142f58\",\"/knowledge-medium/pr-preview/pr-1935/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1935/chunks/app-DIKpYAX4.js\":\"9efc3969e318adf5\",\"/knowledge-medium/pr-preview/pr-1935/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1935/index.js\":\"65a557095b3f5408\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1935/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1935/assets/AccessHandlePoolVFS-nejCimsY.js\":\"da1487e89d7cb755\",\"/knowledge-medium/pr-preview/pr-1935/assets/IDBBatchAtomicVFS-Da6kPA26.js\":\"64735830d6901e2a\",\"/knowledge-medium/pr-preview/pr-1935/assets/MemoryVFS-CgtI9axn.js\":\"1e1410db35963c1d\",\"/knowledge-medium/pr-preview/pr-1935/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1935/assets/mc-wa-sqlite-DeQ4lNFl.js\":\"1535d0e5e5b14541\",\"/knowledge-medium/pr-preview/pr-1935/assets/mc-wa-sqlite-async-_gK4pH0X.js\":\"2c7d91b646110805\",\"/knowledge-medium/pr-preview/pr-1935/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1935/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1935/chunks/AccessHandlePoolVFS-DClEgs_Q.js\":\"1a3026365d3f00bf\",\"/knowledge-medium/pr-preview/pr-1935/chunks/FacadeVFS-JN7mOzFT.js\":\"02b9cb2ec7d31223\",\"/knowledge-medium/pr-preview/pr-1935/chunks/IDBBatchAtomicVFS-BlPn4VGp.js\":\"b3426a1414f16a7c\",\"/knowledge-medium/pr-preview/pr-1935/chunks/MemoryVFS-gGtXJ3VS.js\":\"433974f7a8a05611\",\"/knowledge-medium/pr-preview/pr-1935/chunks/OPFSCoopSyncVFS-Ci5kOwhz.js\":\"25a831a23a09f73e\",\"/knowledge-medium/pr-preview/pr-1935/chunks/OPFSWriteAheadVFS-V_KOcBYt.js\":\"5f258fab620ea0b4\",\"/knowledge-medium/pr-preview/pr-1935/chunks/Preview-BpixlAW1.js\":\"897b66ef67384b3e\",\"/knowledge-medium/pr-preview/pr-1935/chunks/babel-BHJmTJNa.js\":\"e63d95d8ac2f299c\",\"/knowledge-medium/pr-preview/pr-1935/chunks/card-CSKgmSaz.js\":\"6852d9bfb5ac3729\",\"/knowledge-medium/pr-preview/pr-1935/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1935/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1935/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1935/chunks/dist-D7eeXyg1.js\":\"46081f02f865e40f\",\"/knowledge-medium/pr-preview/pr-1935/chunks/freezeExtensionImports-yavFb8cP.js\":\"bc42f290fe5c381d\",\"/knowledge-medium/pr-preview/pr-1935/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1935/chunks/lib-sLsWaEIT.js\":\"54ea87940a765649\",\"/knowledge-medium/pr-preview/pr-1935/chunks/mc-wa-sqlite-Bp5mqLOJ.js\":\"9e758e5fc04cfef8\",\"/knowledge-medium/pr-preview/pr-1935/chunks/mc-wa-sqlite-async-BYbFirgn.js\":\"cb6d7a93714209a1\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-7OQYy65L.js\":\"69e68df70ffdf344\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-AiTq-8Xy.js\":\"a7b71184a298e42a\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-BOBTJ-QC.js\":\"73c7fc31ef25ba45\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-BroxnhST.js\":\"80513f8a464e31aa\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-CVo1u4km.js\":\"7be6ece362279d3a\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-D11OFs9t.js\":\"eb83b54c5c4031ad\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-DCeRRMSa.js\":\"189b722391a185f0\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-F9Ap7jp2.js\":\"8480b40fcabc3f91\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-dom-server-legacy.browser.production-oTz1yShm.js\":\"5f4d968f11d08e59\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-dom-server.browser.production-BGVCfpaR.js\":\"3b8cca7eedbccbd7\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-dom-server.edge.production-DViinACJ.js\":\"5e6b095f76d6139a\",\"/knowledge-medium/pr-preview/pr-1935/chunks/server.browser-B-VFpz-T.js\":\"f0dac19f9c1299cb\",\"/knowledge-medium/pr-preview/pr-1935/chunks/textarea-DtrLF6yT.js\":\"17e5c80acc14d6da\",\"/knowledge-medium/pr-preview/pr-1935/chunks/ui-vu0XJfO9.js\":\"e38c96e26142875d\",\"/knowledge-medium/pr-preview/pr-1935/chunks/wa-sqlite-CzFdvUEf.js\":\"47c99d8861d4ce6f\",\"/knowledge-medium/pr-preview/pr-1935/chunks/wa-sqlite-async-HrndrYhK.js\":\"c5efbfcc794d23c7\",\"/knowledge-medium/pr-preview/pr-1935/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1935/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1935/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1935/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1935/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1935/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1935/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1935/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1935/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1935/src/App.js\":\"ead90c0b541d620b\",\"/knowledge-medium/pr-preview/pr-1935/src/appUpdate.js\":\"e740d581efe81688\",\"/knowledge-medium/pr-preview/pr-1935/src/appVersion.js\":\"880a1c102e56b618\",\"/knowledge-medium/pr-preview/pr-1935/src/bootstrap/initialLayout.js\":\"1083964700daaff2\",\"/knowledge-medium/pr-preview/pr-1935/src/bootstrap/openWorkspaceData.js\":\"d2293637b831709e\",\"/knowledge-medium/pr-preview/pr-1935/src/bootstrap/resolveWorkspace.js\":\"85b9b1cd65f089a9\",\"/knowledge-medium/pr-preview/pr-1935/src/bootstrap/workspaceBootstrap.js\":\"05fe8cb803faeb07\",\"/knowledge-medium/pr-preview/pr-1935/src/components/BlockComponent.js\":\"d53bf116c3328067\",\"/knowledge-medium/pr-preview/pr-1935/src/components/BlockCrumbs.js\":\"5ad5969dcfa77bc2\",\"/knowledge-medium/pr-preview/pr-1935/src/components/BlockEditor.js\":\"e4178c8108eb23ad\",\"/knowledge-medium/pr-preview/pr-1935/src/components/BlockLoadingPlaceholder.js\":\"c767cfef902c77a1\",\"/knowledge-medium/pr-preview/pr-1935/src/components/BlockProperties.js\":\"04f4ae3b4c5b5708\",\"/knowledge-medium/pr-preview/pr-1935/src/components/BlockSearchPicker.js\":\"3b1cdc9b183b6b40\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ConfirmBulkDeleteDialog.js\":\"3d5d085e67979479\",\"/knowledge-medium/pr-preview/pr-1935/src/components/DividerHandle.js\":\"be70c8e673124c7e\",\"/knowledge-medium/pr-preview/pr-1935/src/components/DraftEditor.js\":\"dbbd167a870d5937\",\"/knowledge-medium/pr-preview/pr-1935/src/components/GutterPill.js\":\"02f41595283d8734\",\"/knowledge-medium/pr-preview/pr-1935/src/components/Header.js\":\"e123db10aa3c7ef8\",\"/knowledge-medium/pr-preview/pr-1935/src/components/LazyBlockComponent.js\":\"bb68145eaecf0bb9\",\"/knowledge-medium/pr-preview/pr-1935/src/components/Login.js\":\"faee1a2adeed5b1c\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ZoomableSurface.js\":\"c62348753e2cb443\",\"/knowledge-medium/pr-preview/pr-1935/src/components/editModeKeepalive.js\":\"cf4e7e948563f24e\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyDisplay/PropertyDisplayScope.js\":\"dde4a9c16cd46830\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"2f1fa84a2ed88c94\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyEditors/RefPropertyEditor.js\":\"2e85d886b02b7ec2\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyEditors/RefTargetTypePicker.js\":\"cb6b4f0059cdcc7e\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyEditors/SelectPropertyEditor.js\":\"09b10e7908152d2e\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyEditors/TypesPropertyEditor.js\":\"e50131dc293f5755\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyEditors/defaults.js\":\"6c414e86488902b5\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyEditors/kernelValuePresets.js\":\"21f75332cd029280\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyEditors/selectablePresets.js\":\"813bebf42388eeda\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyEditors/typesPropertyUi.js\":\"42bc71825bce1571\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/AddPropertyForm.js\":\"3d230b94d754d59a\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/PropertyPicker.js\":\"76b3f9e0d51dcab8\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/PropertyRow.js\":\"b348931dc21218fa\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/Rows.js\":\"cfc9b8185d94a89d\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/actions.js\":\"c90cd24041b35a6a\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/declarationOnly.js\":\"28f1c81d68a1cee8\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/layout.js\":\"5bd78729c518a09a\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/model.js\":\"b1ee2b0454564540\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/shapeUi.js\":\"fbe5383a3c48ec3a\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/shapes.js\":\"fb1c5016e559e049\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/usePropertyEditingActivation.js\":\"9d0db391b4483073\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/visibility.js\":\"78d7d1ebbc06729e\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanelSections.js\":\"764d0b527d3dfadc\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/BlockEmbed.js\":\"1fa33eff571c3dbd\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/BlockLink.js\":\"25a243e87f45acab\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/BlockRef.js\":\"d725cb2f77174e96\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/CompactReferenceLink.js\":\"f95f7c5511cc8ea6\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/ReferenceLink.js\":\"6b7bb1c460904a58\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/cycleGuard.js\":\"03d84b215a066199\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/cycleGuardContext.js\":\"76f8e23f64a3e93d\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/linkInteraction.js\":\"a480c97d3d5e1c83\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/referenceLayout.js\":\"23e9b7fa8a52b263\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/useBlockRefAncestors.js\":\"774a46a5467864f3\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/BlockGutter.js\":\"642203a772c5fcf1\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/BlockInfoDialog.js\":\"22ff64f3de68d9aa\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/BlockReadText.js\":\"5f631ed170253e76\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/BlockTypeBlockRenderer.js\":\"278e517c0b5ce5bb\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/BulletHoverCard.js\":\"d95df99e845021be\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/CodeMirrorContentRenderer.js\":\"f761070bae342872\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"bb9e2f07669987e6\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/ColumnResizeHandles.js\":\"2a649791fdf5935a\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"b68eab3eaf1275a6\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/DefaultBlockRenderer.js\":\"1638b8bc4904c8b5\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/LayoutRenderer.js\":\"422fe4fc3c34cbf3\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/MarkdownContentRenderer.js\":\"7855ac71eebd83b3\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/MissingDataRenderer.js\":\"9d7e9259bb64f18f\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/PanelRenderer.js\":\"2cf022fc694824cb\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/PropertySchemaBlockRenderer.js\":\"e0bb6785f0386fc4\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/TopLevelRenderer.js\":\"934647e66bd97069\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/blockGutterMode.js\":\"d389918591bb44d3\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/blockTitleText.js\":\"43841ce2ae0b2040\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/fieldCreationKeydown.js\":\"ff7c25e7f722c56c\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/layoutRootContext.js\":\"facd3fd0570e7722\",\"/knowledge-medium/pr-preview/pr-1935/src/components/typeChip/TypeChip.js\":\"5948d4f1fc6d7a34\",\"/knowledge-medium/pr-preview/pr-1935/src/components/typeChip/chipStyle.js\":\"3c4bf718b968a18f\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/anchored-floating.js\":\"3fa1dbf7d5105808\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/button.js\":\"29c3086f7d33d0f8\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/card.js\":\"3f6fc49461f980a8\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/checkbox.js\":\"d042e489e9382b30\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/collapsible.js\":\"4cafb457963dd449\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/command.js\":\"3e7564f9602bab7c\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/context-menu.js\":\"8982525f27eddcef\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/dialog.js\":\"3b0d6b32becfdf6c\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/dropdown-menu.js\":\"cbdb32576a6f0328\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/floating-listbox.js\":\"a0a10e656f7a8b82\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/index.js\":\"b0593c67e9a01f8b\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/input.js\":\"d9eb88782e14926a\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/kbd.js\":\"8f9a53ad43f1f061\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/label.js\":\"b84305dab4bee4b3\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/textarea.js\":\"f2d54c8f97474ff2\",\"/knowledge-medium/pr-preview/pr-1935/src/components/useEditModeYieldKeepalive.js\":\"37b6d165652934ad\",\"/knowledge-medium/pr-preview/pr-1935/src/components/util/BootFallback.js\":\"acf93edc8520e360\",\"/knowledge-medium/pr-preview/pr-1935/src/components/util/FocusedRowLazyMount.js\":\"5612887d3c05d503\",\"/knowledge-medium/pr-preview/pr-1935/src/components/util/LazyViewportMount.js\":\"2c894a41eef037fd\",\"/knowledge-medium/pr-preview/pr-1935/src/components/util/LocalDbCorruptionFallback.js\":\"aab46eb4c59d1a31\",\"/knowledge-medium/pr-preview/pr-1935/src/components/util/error.js\":\"e8305e34fb5c5b55\",\"/knowledge-medium/pr-preview/pr-1935/src/components/util/lazyMountRegistry.js\":\"2c183759c94c7824\",\"/knowledge-medium/pr-preview/pr-1935/src/components/util/suspense.js\":\"4293db3c172227bf\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/CreateWorkspaceDialog.js\":\"07de8ff74d3cdbc3\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/PendingInvitations.js\":\"875a1efe9e05d008\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/SyncProgress.js\":\"699f5b3b71ddccb5\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/UnlockProgress.js\":\"cc9ff08491369426\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/WorkspaceKeyGate.js\":\"801e06d880634349\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/WorkspaceSettingsDialog.js\":\"252db690f7bfff22\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/WorkspaceSwitcher.js\":\"2fb9c7a1e77ce3fe\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/WorkspaceSyncGate.js\":\"2e21cb0a18288639\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/conversion/ConversionFlow.js\":\"de57d7578169e6b2\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/conversion/ConversionFlowHost.js\":\"ec8fea011ad77d50\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/conversion/EncryptionSection.js\":\"c8ed1c9dc10caed9\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/conversion/attachmentPrompts.js\":\"11039223506ed96a\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/conversion/bundleFolderPrompts.js\":\"d40e25f71376870c\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/conversion/conversionFlowDeps.js\":\"1c88b5de42961335\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/conversion/conversionFlowStore.js\":\"476596d5cc1d2bd5\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/conversion/flowUi.js\":\"0a1c9785616d6e19\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/conversion/useConversionRun.js\":\"3ac85f56cf143062\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/keyUi.js\":\"3c60d57e03456db7\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/useCloseOnKeyLoss.js\":\"74cc315951d483ed\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/useCloseOnServerE2ee.js\":\"246641bf52e2db63\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/workspaceUnlocked.js\":\"8fc00a46827c5a4a\",\"/knowledge-medium/pr-preview/pr-1935/src/context/backgroundSubtree.js\":\"2a60493a7c0fcfa2\",\"/knowledge-medium/pr-preview/pr-1935/src/context/block.js\":\"34818d5536bd19b5\",\"/knowledge-medium/pr-preview/pr-1935/src/context/layoutWsContext.js\":\"998b725cebbb3940\",\"/knowledge-medium/pr-preview/pr-1935/src/context/propertyDisplay.js\":\"8d0f5841b3c37748\",\"/knowledge-medium/pr-preview/pr-1935/src/context/repo.js\":\"8bfc78f87712daf1\",\"/knowledge-medium/pr-preview/pr-1935/src/data/aliasClaim.js\":\"c2f3b05800745f68\",\"/knowledge-medium/pr-preview/pr-1935/src/data/aliasSeatNamespace.js\":\"048f75c02f61edef\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/blockData.js\":\"8f39e37b2fa7adab\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/blockType.js\":\"5a8644ec0a0a5138\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/changeScope.js\":\"33462ab860dd1a5f\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/codecs.js\":\"d6e934b63ef6e61e\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/derivedData.js\":\"486fc330d7eeaf4b\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/errors.js\":\"67d1573ae6892e08\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/events.js\":\"482c70dee7bcb7b1\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/handle.js\":\"618d5ae2a79c1eff\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/index.js\":\"29e08f4c8e73740e\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/mutator.js\":\"14a0e4a16bb169e5\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/processor.js\":\"ce0bf9c6e047949f\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/propertySchema.js\":\"945af8fbbaab2d5b\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/query.js\":\"ef09a7d3940ae3f7\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/sameTxProcessor.js\":\"4d14ce59b3b57b48\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/schema.js\":\"618d5ae2a79c1eff\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/tx.js\":\"618d5ae2a79c1eff\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/typedBlockQuery.js\":\"e25234696766d04e\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/user.js\":\"905bea4b4dcb13ef\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/valuePresetCore.js\":\"3ef9d24920a3f259\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/valuePresets.js\":\"8b5ed5fa3a3f7f99\",\"/knowledge-medium/pr-preview/pr-1935/src/data/attachmentCleanerIOVerb.js\":\"b359a767a721783f\",\"/knowledge-medium/pr-preview/pr-1935/src/data/block.js\":\"e680d587c5f25f0e\",\"/knowledge-medium/pr-preview/pr-1935/src/data/blockCache.js\":\"3f4ddaa0e1298251\",\"/knowledge-medium/pr-preview/pr-1935/src/data/blockId.js\":\"34d7fe5c1783da27\",\"/knowledge-medium/pr-preview/pr-1935/src/data/blockLiveness.js\":\"253364b376b8de1d\",\"/knowledge-medium/pr-preview/pr-1935/src/data/blockMerge.js\":\"d7c7b8acd78db2a3\",\"/knowledge-medium/pr-preview/pr-1935/src/data/blockSchema.js\":\"3c9e8e6297d76cf8\",\"/knowledge-medium/pr-preview/pr-1935/src/data/blockTypeLookup.js\":\"80ba0f1e3683ac14\",\"/knowledge-medium/pr-preview/pr-1935/src/data/blockTypes.js\":\"b8070eaa996e9051\",\"/knowledge-medium/pr-preview/pr-1935/src/data/childrenView.js\":\"93f5f2742961f7ad\",\"/knowledge-medium/pr-preview/pr-1935/src/data/clientContext.js\":\"60e1ec3bc43a50e2\",\"/knowledge-medium/pr-preview/pr-1935/src/data/dbFileSiblings.js\":\"7ca8305de6b371c7\",\"/knowledge-medium/pr-preview/pr-1935/src/data/definitionSeeds.js\":\"1512f360cc418692\",\"/knowledge-medium/pr-preview/pr-1935/src/data/derivedIds.js\":\"9787aa8632c7892e\",\"/knowledge-medium/pr-preview/pr-1935/src/data/drawnSubtree.js\":\"0eef76fcb6f74dc6\",\"/knowledge-medium/pr-preview/pr-1935/src/data/facetBridge.js\":\"a28e2ed734f82e34\",\"/knowledge-medium/pr-preview/pr-1935/src/data/facets.js\":\"6c15b5ae7e97878e\",\"/knowledge-medium/pr-preview/pr-1935/src/data/globalState.js\":\"b6992217eba99eec\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/aliasClaimRederiveProcessor.js\":\"e5c4725caba77bd2\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/ancestorBatch.js\":\"fb819ae30bfcc219\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/blockTypeTypeifyProcessor.js\":\"633cf112128679fb\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/clientSchema.js\":\"83effaf9d1ced9b2\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/commitPipeline.js\":\"2b655fd552a8f7a0\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/devAssertions.js\":\"5c76e0fa7fb827da\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/firstSync.js\":\"53136bb2b89a7b73\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/freshInitialLoad.js\":\"bd6d9590f91eddbb\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/graphBackfillClaim.js\":\"2f449e2264ad89e8\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/handleStore.js\":\"616321b33ea39791\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/idleMarkerJobs.js\":\"58c38e248c620f92\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/initialDownload.js\":\"58fa241581058ee2\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/initializeClientDatabase.js\":\"6a46678e5218b10d\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/jsonCanonical.js\":\"4c912a57250e02ec\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/kernelInvalidation.js\":\"c48a515827df693b\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/kernelProcessors.js\":\"d2d74522b3270673\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/kernelQueries.js\":\"02db07390ea8c87b\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/mergeTypeMembershipProcessor.js\":\"cd2cde245dc0de0b\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/normalizeReferencesProcessor.js\":\"b376e51a43022bf5\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/poolInstrumentation.js\":\"9d65b93843f7a240\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/processorRunner.js\":\"d8fb4291f68ca914\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/propertyCellBackfill.js\":\"12708fe465eda5de\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/propertyChildMint.js\":\"b60d22a3a88eea3b\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/propertyChildrenProcessor.js\":\"7fd9218281929b1c\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/propertyDefinitionChangeProcessor.js\":\"7681e0ee35ffc9b2\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/propertyDefinitionSynthesis.js\":\"946ccf5b77e86576\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/propertyKeyScan.js\":\"faefdfeb7d77d4b5\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/propertySchemaResolution.js\":\"5f536ec221932b0d\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/propertyValueEdits.js\":\"53e99c315824b13f\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/raiseProtocol.js\":\"8c27acddfb92fc3d\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/readBatch.js\":\"9858b07dcc0a6848\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/refProjection.js\":\"099b847fc553ee51\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/referenceTargetLookups.js\":\"4125faf51c06d182\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/referenceTargetProcessor.js\":\"b03b01ace2367db9\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/replayMerge.js\":\"2efd5023f0e0b9a3\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/sqlBinds.js\":\"ec9395f2f0f24e6e\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"a31353eefbb6329a\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/syncObserver/arrivalProcessors.js\":\"92c08c40bbfd8010\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/syncObserver/invalidate.js\":\"7df4b12f859334e9\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/syncObserver/materialize.js\":\"4c9840825231c61f\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/syncObserver/observer.js\":\"a034a5e03f348fb9\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/syncObserver/reconcile.js\":\"88c4445e97d86e23\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/timingMetrics.js\":\"bdaffeacbe86348e\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/treeQueries.js\":\"359afde59c5cdd7e\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/txEngine.js\":\"29ed6f3e26a01cb0\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/txSnapshots.js\":\"fb7dedcec7921b09\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/typedBlockQuery.js\":\"8373b0a2ae35a748\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/undoManager.js\":\"1e75bd5802b1bc24\",\"/knowledge-medium/pr-preview/pr-1935/src/data/invalidation.js\":\"27d14336a8f52c38\",\"/knowledge-medium/pr-preview/pr-1935/src/data/kernelDataExtension.js\":\"a1a1f21b0a293ad3\",\"/knowledge-medium/pr-preview/pr-1935/src/data/kernelPage.js\":\"e15c0ce36032ca4d\",\"/knowledge-medium/pr-preview/pr-1935/src/data/kernelValuePresetCores.js\":\"ebec57e808c4419d\",\"/knowledge-medium/pr-preview/pr-1935/src/data/localDbCorruptionSignal.js\":\"cfdd7fa88fe94ea9\",\"/knowledge-medium/pr-preview/pr-1935/src/data/localDbStorage.js\":\"72e53d893afe41be\",\"/knowledge-medium/pr-preview/pr-1935/src/data/localDbVfs.js\":\"324d152887b2ce2b\",\"/knowledge-medium/pr-preview/pr-1935/src/data/localSchema.js\":\"97fdce113781c674\",\"/knowledge-medium/pr-preview/pr-1935/src/data/maintenance.js\":\"946ba55a7ad01ca1\",\"/knowledge-medium/pr-preview/pr-1935/src/data/mergeProperties.js\":\"b3e51a5b826a8a10\",\"/knowledge-medium/pr-preview/pr-1935/src/data/metricsConsoleHook.js\":\"2d9f6d106eb25c60\",\"/knowledge-medium/pr-preview/pr-1935/src/data/migrationsPage.js\":\"1dec05e6e3c816ac\",\"/knowledge-medium/pr-preview/pr-1935/src/data/mutators.js\":\"93571e37b11ce96d\",\"/knowledge-medium/pr-preview/pr-1935/src/data/orderKey.js\":\"73b135681b04bb3e\",\"/knowledge-medium/pr-preview/pr-1935/src/data/orderKeyPlacement.js\":\"a6ff2469d905d770\",\"/knowledge-medium/pr-preview/pr-1935/src/data/outlineSurface.js\":\"803fc6c6b5834941\",\"/knowledge-medium/pr-preview/pr-1935/src/data/pendingEditorContent.js\":\"f5564b3e19e2071d\",\"/knowledge-medium/pr-preview/pr-1935/src/data/pendingUploadsSql.js\":\"e1829a7f24b4906a\",\"/knowledge-medium/pr-preview/pr-1935/src/data/pluginStateExtensions.js\":\"bb7cb675f987af3f\",\"/knowledge-medium/pr-preview/pr-1935/src/data/powerSyncLogger.js\":\"cd2bb3c3f941d43a\",\"/knowledge-medium/pr-preview/pr-1935/src/data/projectorRuntime.js\":\"c60cafc3bea59768\",\"/knowledge-medium/pr-preview/pr-1935/src/data/properties.js\":\"56638c3b674ec4af\",\"/knowledge-medium/pr-preview/pr-1935/src/data/propertiesPage.js\":\"560acd72e2da29bb\",\"/knowledge-medium/pr-preview/pr-1935/src/data/propertyChildren.js\":\"6c2642155d23d584\",\"/knowledge-medium/pr-preview/pr-1935/src/data/propertyDefinitionFanout.js\":\"44e882b8e76dea64\",\"/knowledge-medium/pr-preview/pr-1935/src/data/propertyDefinitionMetadata.js\":\"24e16263c03f3ba3\",\"/knowledge-medium/pr-preview/pr-1935/src/data/propertyDefinitionRegistry.js\":\"b3d074d57fc0ef25\",\"/knowledge-medium/pr-preview/pr-1935/src/data/propertyDisplayMode.js\":\"b19c2526b9f1c029\",\"/knowledge-medium/pr-preview/pr-1935/src/data/propertyRowCreation.js\":\"562e56e1b52c13af\",\"/knowledge-medium/pr-preview/pr-1935/src/data/propertySchemaCreation.js\":\"30272d00f636a090\",\"/knowledge-medium/pr-preview/pr-1935/src/data/propertySeeds.js\":\"79f36e5f92d21de1\",\"/knowledge-medium/pr-preview/pr-1935/src/data/recentsPage.js\":\"1dafaa1a110836a4\",\"/knowledge-medium/pr-preview/pr-1935/src/data/refTargetComparableProperty.js\":\"c6c5f5ce68fe7cff\",\"/knowledge-medium/pr-preview/pr-1935/src/data/referenceBlock.js\":\"b80646ea121b6443\",\"/knowledge-medium/pr-preview/pr-1935/src/data/rejectedUploads.js\":\"96e4c91a2c408a24\",\"/knowledge-medium/pr-preview/pr-1935/src/data/releasePowerSyncConnection.js\":\"c9b733c9d3a34723\",\"/knowledge-medium/pr-preview/pr-1935/src/data/repo.js\":\"c82fec8bc377d5ba\",\"/knowledge-medium/pr-preview/pr-1935/src/data/repoProvider.js\":\"458f620d7ad8de2c\",\"/knowledge-medium/pr-preview/pr-1935/src/data/rowProperty.js\":\"191f0406e180eb8d\",\"/knowledge-medium/pr-preview/pr-1935/src/data/searchFilter.js\":\"6f658036be3628c9\",\"/knowledge-medium/pr-preview/pr-1935/src/data/seedIdentityLedger.js\":\"3613cd254bd6da18\",\"/knowledge-medium/pr-preview/pr-1935/src/data/stateBlocks.js\":\"3e518d60d031f5b1\",\"/knowledge-medium/pr-preview/pr-1935/src/data/structuralEditPolicy.js\":\"358efe955bacfaed\",\"/knowledge-medium/pr-preview/pr-1935/src/data/structuralInsert.js\":\"449daab381c8865c\",\"/knowledge-medium/pr-preview/pr-1935/src/data/subtreeDelete.js\":\"af483905724f5f60\",\"/knowledge-medium/pr-preview/pr-1935/src/data/syncStreamLock.js\":\"e55942592a1eb5ab\",\"/knowledge-medium/pr-preview/pr-1935/src/data/syncedTableSqlRecognizer.js\":\"b4a9218b287be712\",\"/knowledge-medium/pr-preview/pr-1935/src/data/syncedTableWriteGuard.js\":\"7aff5643e9b66b34\",\"/knowledge-medium/pr-preview/pr-1935/src/data/targets.js\":\"c20f20f06a5daad8\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typeColors.js\":\"ea20ac229ea815f5\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typeDefinitionMetadata.js\":\"0b04abd6f624c7e9\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typeDefinitionRegistry.js\":\"e1024c598f4ba3cd\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typeExtraction.js\":\"1a1943a23b9ff87a\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typeInitialValues.js\":\"7a2705237a52dabe\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typePropertyGroups.js\":\"d6963725c815c514\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typeSeeds.js\":\"1111192408611f0f\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typeTagger.js\":\"6fef3bf659fc5356\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typedRecords.js\":\"b3fdb7a2fa722d73\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typesPage.js\":\"1f2de73d21b37877\",\"/knowledge-medium/pr-preview/pr-1935/src/data/userPrefs.js\":\"60fc8ad14365a01f\",\"/knowledge-medium/pr-preview/pr-1935/src/data/userSchemasService.js\":\"fe6b49dac2737d53\",\"/knowledge-medium/pr-preview/pr-1935/src/data/userTypesService.js\":\"6acfe3f2434217a1\",\"/knowledge-medium/pr-preview/pr-1935/src/data/valuePresetRegistry.js\":\"be5086105c1e0509\",\"/knowledge-medium/pr-preview/pr-1935/src/data/visibleChildren.js\":\"64727c1030dde0a1\",\"/knowledge-medium/pr-preview/pr-1935/src/data/workspaceConversion.js\":\"1155afe93fe57653\",\"/knowledge-medium/pr-preview/pr-1935/src/data/workspaceFirstSync.js\":\"12abc0d7fabc35a6\",\"/knowledge-medium/pr-preview/pr-1935/src/data/workspaceIdNamespace.js\":\"a12db2e8c5129cae\",\"/knowledge-medium/pr-preview/pr-1935/src/data/workspaceSchema.js\":\"911a359e360670ee\",\"/knowledge-medium/pr-preview/pr-1935/src/data/workspaces.js\":\"d735617c280541bf\",\"/knowledge-medium/pr-preview/pr-1935/src/data/writeAheadLog.js\":\"1ee218358046d15b\",\"/knowledge-medium/pr-preview/pr-1935/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/BlockPasteShellDecorator.js\":\"1c83ad3f94abd4a8\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/atTrigger.js\":\"cb39faf598bdc806\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/autocomplete.js\":\"7e8a60858da7f471\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/codeMirrorExtensions.js\":\"8553b9957e7d4103\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/contentFlush.js\":\"8addadb7ee69b492\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/defaultInteractions.js\":\"7bb3c3b3afe39aa4\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/editSettleSignal.js\":\"5a8215f44acaefd9\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/insertImage.js\":\"fbcc218284646229\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/referenceCompletionRange.js\":\"a2cc993eb4e93dfa\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/referenceTargetTypes.js\":\"4e263a52ce2439dc\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/syntaxContext.js\":\"053ab03e3a47d499\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/triggerMatch.js\":\"ddb028bbea23175f\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/AppRuntimeProvider.js\":\"791e99c272e6c218\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/BlockFocusShellDecorator.js\":\"da61e8b9891b88a8\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/ExtensionRenderBoundary.js\":\"184585cf2386ccd7\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/PanelContentRecovery.js\":\"639e187654380d1e\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/apiCatalog.js\":\"8b44a4c00e4b1ce4\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/appRuntimeController.js\":\"d52eedbf313332eb\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/approveExtensionHere.js\":\"8d31e805e31a75fd\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/armedCutAppMount.js\":\"b39a2073cd2d0309\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/batchableKeyedStore.js\":\"d923ed3884801c35\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/blockInteraction.js\":\"b3fb4d9a9d1d92d3\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/blockSelectionAction.js\":\"cf9ccb8d892276ea\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/buildApprovalRecord.js\":\"4f760ee03be236c6\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/compileExtensionModule.js\":\"b3372f3028e5e11f\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/compiledModuleCache.js\":\"bb1283ef155d5228\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/continuousGestures.js\":\"5277662aa89cb265\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/core.js\":\"7acea3962d88cd37\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/defaultRenderers.js\":\"6c5ed9cae3e7bc66\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/definitionFanoutAppMount.js\":\"1ed6630ae32d65ab\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/dialogAppMount.js\":\"903a6b588938484c\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/dynamicExtensionSeeds.js\":\"9f2bc37f2bf8dfa7\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/dynamicExtensions.js\":\"d76f0650f2985dc5\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/exampleExtensions.js\":\"6c98103776a88b58\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/extensionApprovalStatus.js\":\"4c71eb4036ea1b52\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/extensionImportPolicy.js\":\"56e5071d8bf5bc8f\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/extensionLoadErrorToast.js\":\"2d733485b6150fca\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/extensionLoadErrors.js\":\"def3a0b24d16fbe5\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/extensionLookup.js\":\"758cb1e47fb51254\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/extensionToggles.js\":\"70c55f8ca2f13d4b\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/extensionUtilitiesCss.js\":\"73c40a8279788717\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/kernelPageDeletionGuard.js\":\"36f620cef55d76a4\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/liveRuntime.js\":\"945d88283afdb44b\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/normalizeExtensionSource.js\":\"ba739568d74cb7cb\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/openExtensionsSettings.js\":\"a701d94303928b2c\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/overridesCache.js\":\"74dc67da1c2b867a\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/pluginIds.js\":\"cc6ebaeb27f58e02\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/processorRejectionToast.js\":\"bf4774c6b31e2272\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/runtimeActions.js\":\"8d8622122837c122\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/runtimeContext.js\":\"60748f6519021af4\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/staticAppExtensions.js\":\"3636be0b59bd6fd2\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/staticDataExtensions.js\":\"038f735dd4070dea\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/toastAppMount.js\":\"00bbe3206b3166d8\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/transpileExtension.js\":\"9176fbea405a867a\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/useOverrides.js\":\"8d201ff29c77defb\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/useShortcutSurfaceActivations.js\":\"c8c553b9dddd21c6\",\"/knowledge-medium/pr-preview/pr-1935/src/facets/discoverToggleTree.js\":\"ef71f84e73117ef2\",\"/knowledge-medium/pr-preview/pr-1935/src/facets/facet.js\":\"5fd05b820259d2c3\",\"/knowledge-medium/pr-preview/pr-1935/src/facets/resolveAppRuntime.js\":\"d0f3b26ed83e76c8\",\"/knowledge-medium/pr-preview/pr-1935/src/facets/runtimeEvents.js\":\"fa12628f3f124ee9\",\"/knowledge-medium/pr-preview/pr-1935/src/facets/togglable.js\":\"bc58eecf0d4fd779\",\"/knowledge-medium/pr-preview/pr-1935/src/facets/variantFacet.js\":\"3381c4e38c54d758\",\"/knowledge-medium/pr-preview/pr-1935/src/facets/verbFacet.js\":\"c89db886c182e0fc\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/block.js\":\"b8cc55089df94a71\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/focusedChild.js\":\"99b6d2dabcb073de\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/propertySchemas.js\":\"fb49dc3a71afb6f8\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/typeRegistry.js\":\"ac03249a84671896\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useAncestorCrumbs.js\":\"ef40fe8967552002\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useAutocompleteListbox.js\":\"661f48f18aaf1f87\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useDebouncedSearch.js\":\"5ef190766dc505d0\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useDebouncedValue.js\":\"b9008a094a7aec35\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useFacetValue.js\":\"05a4b993885d487c\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useIsFocalRender.js\":\"18d27c1f9b8de3ae\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useIsReadOnly.js\":\"4b0e62c1f96ab221\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useMaterializeBacklog.js\":\"7a6444f6ef5ed2cd\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useMinuteClock.js\":\"5b851577d89b8f85\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/usePanelLayoutProjection.js\":\"4a3a55caa8b3184c\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/usePendingInvitations.js\":\"85280d165b58d6d4\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useRendererRegistry.js\":\"7ae3940ee8c66cd6\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useRetainedFieldRows.js\":\"d47956f830ff6f17\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useWorkspaces.js\":\"6df52441ea89a34b\",\"/knowledge-medium/pr-preview/pr-1935/src/lib/utils.js\":\"0e7fb2aa6c8a3050\",\"/knowledge-medium/pr-preview/pr-1935/src/main.js\":\"e73daa6033b48607\",\"/knowledge-medium/pr-preview/pr-1935/src/markdown/MarkdownImage.js\":\"69617282c1f7fa0c\",\"/knowledge-medium/pr-preview/pr-1935/src/markdown/blockSeparators.js\":\"8436a73348679906\",\"/knowledge-medium/pr-preview/pr-1935/src/markdown/context.js\":\"258d32a05ccf98b3\",\"/knowledge-medium/pr-preview/pr-1935/src/markdown/defaultMarkdownExtension.js\":\"198ea07ede80ddf5\",\"/knowledge-medium/pr-preview/pr-1935/src/markdown/extensions.js\":\"154ea9669c8d5cc4\",\"/knowledge-medium/pr-preview/pr-1935/src/markdown/renderMarkdownHtml.js\":\"eb49a1f4c76abfca\",\"/knowledge-medium/pr-preview/pr-1935/src/minimal-editor.js\":\"4d2ff40dde906be1\",\"/knowledge-medium/pr-preview/pr-1935/src/paste/armedCut.js\":\"e28274127142e54d\",\"/knowledge-medium/pr-preview/pr-1935/src/paste/captureMediaVerb.js\":\"54476913c4385859\",\"/knowledge-medium/pr-preview/pr-1935/src/paste/clipboard.js\":\"a53b978a1074477c\",\"/knowledge-medium/pr-preview/pr-1935/src/paste/decision.js\":\"c05bc068df1bca6c\",\"/knowledge-medium/pr-preview/pr-1935/src/paste/operations.js\":\"39cf47b083cb4f56\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/account-header/AccountHeaderItem.js\":\"620c95d5bd760399\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/account-header/index.js\":\"40f30ae6c46f3b16\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"1dc6699220a84f6d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/askAgent.js\":\"59e9052e2f7a611b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/askedStore.js\":\"62e212490b4a82b8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"d39a25e967a3831b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/chipState.js\":\"168ab1d7a8be8fb3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/dataExtension.js\":\"3e9e4cd813e39873\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/index.js\":\"9cd3b7b02ac3dcb3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"4443d5ce1277c4c5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/retryAgent.js\":\"b0d9d61e97da186d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/schema.js\":\"e91e22831e9df6ee\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/AgentTokensDialog.js\":\"33a86804ec980b80\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/BridgePairingDialog.js\":\"3d84672be4ec08e7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/addMedia.js\":\"e15827ebde032559\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/backlinks.js\":\"d451af30a04c3941\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/block.js\":\"26e4fca8d3992800\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/context.js\":\"dbd6859f6acfa461\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/displayIds.js\":\"acaa9ed5eae856da\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/index.js\":\"adbac1ea6b7a1f2a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/outline.js\":\"faeb705bf3812be4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/properties.js\":\"48f2fb6460c33388\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/refs.js\":\"744fe55ceafff9e5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"8e461a11bd560fa0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/search.js\":\"495da8db9cd23e12\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/shared.js\":\"edf590d345423b31\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"956a6a3c65771282\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/text.js\":\"28f4c996a0fd9309\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentWrites.js\":\"d4e34276c3046fae\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/authoringCatalog.js\":\"d60dad5158a526d7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/blockRefTargets.js\":\"ca3dc2b24e734fe4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/bridge.js\":\"bb376ba3e767d86f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/bridgeLoop.js\":\"f1e4c5cca6729772\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/changeHistory.js\":\"2b3b47933da513e5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/commands.js\":\"bcefd6e77c8c53da\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/commentsCommands.js\":\"6737a7e59c448824\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/dataExtension.js\":\"66d1becc9a06e01b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/dataModelGuide.js\":\"5b7356ef6094e9d0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/dayPropertyInputs.js\":\"c759106e56347801\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/describeRuntime.js\":\"20e93b0908aa92ea\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/extensionLint.js\":\"5658ec494fa70b7c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/grainAudit.js\":\"21298e2ad19c7055\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/healthCommand.js\":\"4dc356b5335d3f20\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/index.js\":\"d18b3f504c2ef69f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/presetIdentity.js\":\"e52d95671c404679\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"f44baaa90559a50e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/readMedia.js\":\"02cf1bb506190753\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/schema.js\":\"81483f622d5b6c1f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/serialization.js\":\"d73dd0be46592027\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/targets.js\":\"f9e486803553dd25\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/tokens.js\":\"75d3c01233750b54\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/watchEvents.js\":\"95767ff023570074\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/workspaceGuard.js\":\"6ad3b15904cdc81c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/writeCommands.js\":\"f1273bbd24935ea2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/alias/AliasCollisionToast.js\":\"30f1c240a0cd3310\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/alias/DuplicateNameBanner.js\":\"b6b9617fb7734c6d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/alias/collisionMerge.js\":\"b4b61a45eb528c18\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/alias/dataExtension.js\":\"eeca7691b1af537d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/alias/index.js\":\"d5f913ede8f249a2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/alias/mergeCollisionAction.js\":\"c5016ae4bafd7d4f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/alias/pageStyling.js\":\"a4b4743ccbaf46c9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/alias/rejectionToast.js\":\"b1bac89e12319bb4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/alias/syncProcessor.js\":\"e6aa873981b7ab83\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/actions.js\":\"febb1d7cd83e933e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/addComment.js\":\"960ac8e34d4de1ce\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/anchor.js\":\"fe836e0dfa22cf1b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/anchorState.js\":\"7d92b79b91be11ed\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/commentCard.js\":\"f051c49fbab30d68\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/commentLinks.js\":\"b3e953521e13c155\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/commentMoveActions.js\":\"212f77e799b99a37\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/commentTargetPicker.js\":\"44fc2ec6b2dc9c66\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/confirmThreadDeletion.js\":\"405049602374197b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/container.js\":\"42bdfca5848b157f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/dataExtension.js\":\"04bd232635a0f565\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/deleteComment.js\":\"4747583ba521d54e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/highlights.js\":\"bf8270b142b46635\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/index.js\":\"41e08d0b3d21af66\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/linkedCommentsPill.js\":\"bebe01dc0c36c6b6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/margin.js\":\"18ad5c5fd5a8cd24\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/marginAnchorLinks.js\":\"945ded0cca375343\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/marginSchema.js\":\"287726e400de1473\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/newComment.js\":\"150eff93ba767474\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/placement.js\":\"aa5e5c43cd60f6ba\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/queries.js\":\"88bd52516248adad\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/quotePosition.js\":\"47d681c3ddc1622e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/quotedIn.js\":\"be5565270592eb16\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/quotedRange.js\":\"3e6bfb5481ebcb80\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/rangeRefs.js\":\"aebeb72068f10db6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/readHighlights.js\":\"1b878a63660d13b6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/readSelection.js\":\"2bdd13560c8a74af\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/readSelectionUi.js\":\"6a432137076b17e4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/reanchor.js\":\"f3465fc275694afa\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/schema.js\":\"3a6fb59c58791d0c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/scope.js\":\"a6c06e6532e62616\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/scopeThreads.js\":\"d607d76bd43f441e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/splitRetarget.js\":\"b3e2d3fb1a876be4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/suggestionCard.js\":\"27290263d8f0eb4d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/suggestions.js\":\"986d1c81871be33d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/summaries.js\":\"b1bf62437c17710e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/summaryBatch.js\":\"7bd8c96b8bb22f59\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/surface.js\":\"18c2956622fcdbcb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/threadNavigation.js\":\"498d96b845ee6a94\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/threads.js\":\"95055b84e3a0d00a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/ui.js\":\"c654cbb6e1ac1b1d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/uiStore.js\":\"01cf6a5b72b80989\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/app-intents/appIntents.js\":\"8d528873d33596ff\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/app-intents/index.js\":\"ae91c40d2084bd79\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/app-update-prompt/index.js\":\"2f8f7802847218fc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/app-update-prompt/status.js\":\"1d384d96f3c950e9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"43abbd90477ddf8f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/MediaBlockRenderer.js\":\"3971f539b74bea4b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/MediaDownLaneReplicator.js\":\"4be3b182e27080af\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/MediaUploadReconciler.js\":\"fdd1cb41edfad8df\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/assetDownLane.js\":\"787ea428fd894536\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/assetResolver.js\":\"d614e5fc4c7bb5e8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/assetUpload.js\":\"fb6ff035890f26d9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/attachmentCleanerIO.js\":\"93b433dd1126dc97\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/audit/supabaseAuditIO.js\":\"a8c494945774cc7b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/blobStore.js\":\"4b543bbe65897232\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/browserMedia.js\":\"3365833a78089838\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/byteStore.js\":\"801442020e6cfab7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/cleanerIO.js\":\"2fbf06c0efc55263\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/cleanupAttachments.js\":\"d7d9c7c092be867f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/dataExtension.js\":\"56ab93e89469eab9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/downLane.js\":\"68936b076593d313\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/index.js\":\"ef70259cb05f7015\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/insertImageContribution.js\":\"2ec7f93f34763b74\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/laneArming.js\":\"a63215526a63a31e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/laneLock.js\":\"a25c1d2f146ec9db\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/mediaBlock.js\":\"bd3be6e610429a8e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/mediaCapture.js\":\"2f41aa687f060560\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/mediaLanes.js\":\"14ad75d0133b2ee9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/mediaViewers.js\":\"4a6fa82a4819a0ad\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/mediaViewersFacet.js\":\"4f82bec58569aff1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/pasteCapture.js\":\"e9188b81abc2d3aa\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/resolver.js\":\"d769a9ffac38600d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/retryUploadsAction.js\":\"30746e3aa8a1703a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/storagePaths.js\":\"ed0c2161e3cf8b19\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/uploadDrain.js\":\"24fd55044d5eef17\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/uploadLaneStatus.js\":\"c88416c77202928a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/uploadReconcile.js\":\"d8595cfe68d377cf\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/uploadRecovery.js\":\"7f126ed1c1aa701e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/uploadStore.js\":\"c556b384dda42c02\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/useAssetObjectUrl.js\":\"24c918f544df2030\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"109a48789704bb33\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks-view/BacklinksViewSection.js\":\"11109460110ccdb8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks-view/facet.js\":\"5f85498cbef67270\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks-view/index.js\":\"d3fdbabb3200d77a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks-view/prop.js\":\"61afb4958c416416\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/BacklinkFilters.js\":\"6b5ced3a8fc4ad82\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"d14b316fa7b33d0d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/BlockEntry.js\":\"82a3af8cea57b774\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/LinkedReferences.js\":\"438f6da9c70e2ce4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"eb8faeea79b76847\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/dailyNoteDefaults.js\":\"55fe9ea55c290d33\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/dataExtension.js\":\"032327832fe86a2c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/edgeExclusions.js\":\"757bea6491d2532e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/filterProperty.js\":\"a821cb426125df6f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/index.js\":\"9a7cb5ebbceb9dbb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"5661a206ed03c519\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/inline-counts/applies.js\":\"edcd9b69fefaadf3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/inline-counts/countQuery.js\":\"0460917e6fc42a05\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/inline-counts/expansionStore.js\":\"6dfbd6483e1df387\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/inline-counts/index.js\":\"0eb5e62bc71a60d9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"db7046241b1331d8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/presentationInvalidation.js\":\"89b620721a32e5ef\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/propertyEditorOverride.js\":\"38715f69887d7f7a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/propertyFilter.js\":\"7b831ccdbf42b02b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/query.js\":\"42aae2cff9e4c39c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/resolveFilter.js\":\"6c3202eb66d73bcf\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/sourceBatch.js\":\"bf36ed6468c293cd\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/sources.js\":\"a09e64c12ad125f4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/useBacklinks.js\":\"89a3ea05fdeea129\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"d69160f4bebc92b8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/birthday/BirthdayCelebration.js\":\"9661773fca35f46b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/birthday/BirthdayOverlay.js\":\"d903f4b5db7317ed\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/birthday/gate.js\":\"fa37acc04303235c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/birthday/index.js\":\"9db9d584ccdd4bae\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/birthday/wolfTheme.js\":\"089b9ca501062c6e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-drag/BlockDragLayer.js\":\"63f76d3e94196878\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-drag/dragController.js\":\"bd616ca0037b6636\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-drag/dropTarget.js\":\"1820b167b61697bd\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-drag/index.js\":\"62437b5e62cff904\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-drag/projection.js\":\"d41d21186f8d48de\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-info/BlockMetaCard.js\":\"88b402a803560020\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-info/index.js\":\"4824d77de3be74a9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-tagging/AddTagDialog.js\":\"5f33599d592db9fc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"2618b04f434dc66c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-tagging/TagNameIssueHint.js\":\"95c9a99c480dfba0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-tagging/addTagAction.js\":\"ee66000140de9249\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-tagging/appendTag.js\":\"9220a99a336b87d5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-tagging/config.js\":\"7eedba1b8ed8552b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-tagging/dataExtension.js\":\"7c0d72ba55b0def9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-tagging/index.js\":\"3c8e5f76b9f2b7e0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-tagging/propertyEditorOverride.js\":\"63e5be518e8a5fba\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/breadcrumbs/BreadcrumbList.js\":\"768debd6f0ea5f21\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"77c8d978df984c91\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/breadcrumbs/Breadcrumbs.js\":\"ef6693251a4d9293\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"a3772340905ca559\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"16f15ea6a9e3e506\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/breadcrumbs/index.js\":\"0a14174b0409fbaa\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"158a075a60991c22\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/CharacterCountItem.js\":\"ef4c0e2c17cbdab0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/ProfilePropertyEditor.js\":\"7cbb2c5e36f276d7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/actions.js\":\"e4b632f4a7629acc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/blockType.js\":\"fe5ac92e95b4a863\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/charCount.js\":\"b6918efbe5886d05\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/dataExtension.js\":\"6a135839cc1bc81c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/index.js\":\"1e84a12ec70029ec\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/profiles.js\":\"9d10f26c3d2c140d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/properties.js\":\"a996e1b8cd436573\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/subtree.js\":\"d117f66df1a5a461\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/textCounts.js\":\"1247aad46ffe20fe\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/colemak-keybindings/index.js\":\"74311367f8587553\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/command-palette/CommandPalette.js\":\"8c09e2ea0a3ab7ed\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/command-palette/HeaderItem.js\":\"16cf0a5d26802e06\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/command-palette/context.js\":\"91c106b0d1de681d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/command-palette/index.js\":\"8b67d2431ed33e60\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/command-palette/selection.js\":\"af003edda3e37cf4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/command-palette/toggleStore.js\":\"03c1887fd0c3d81a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/command-palette/useCommandPaletteActions.js\":\"c5add1fdfb883f0e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/ContributorBadges.js\":\"efb6fc5ab37b4c26\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/ProfilePicture.js\":\"e57cc382a858d109\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/author.js\":\"30434366dd9aa2b3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/codeMirrorExtensions.js\":\"5cd77eb8123b2e47\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/dataExtension.js\":\"31fa857fa7466be5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/index.js\":\"b171f79198944d3a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/mentionAutocomplete.js\":\"f7032728af47a871\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/processor.js\":\"0006aaddf52e2bc1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/profiles.js\":\"b808f25161ddc99a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/queries.js\":\"26e6eec7fe3c1513\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/schema.js\":\"813b2b3630934ec4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/useCommentAuthor.js\":\"39f804ba47786d53\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"1e0b704821245e88\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/cursor-follows-scroll/followOrigin.js\":\"5369a6e12f71025e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/cursor-follows-scroll/index.js\":\"25fc39f6793ae604\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"0742cd1efb752566\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"b798a7c3f194a579\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/CalendarGrid.js\":\"5ec5cfc11e4c1123\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/DailyNotePicker.js\":\"cdf9e6a0500413af\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"c6528956d35b9f26\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/DateNavDecorator.js\":\"a0d96bd3d78a1697\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/DateScrubOverlay.js\":\"40e2c52315771bba\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/DayPropertyControl.js\":\"c8c4b28e02ea4758\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/DayValueReferenceControl.js\":\"0d1a72d91c5b0935\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/HeaderItem.js\":\"f4d5045d03d20009\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/ReschedulePicker.js\":\"353ab1420a22e5ca\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/SpreadDatesDialog.js\":\"9d51464f4759f235\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/actions.js\":\"3cf180acf155f839\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/blockDateAdapter.js\":\"52026bdd69cf6b32\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/calendar.js\":\"b617d11c2cf3142d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/dailyNotes.js\":\"dfdc4c17d0a1a857\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/dataExtension.js\":\"8e0b9aa3a460fa62\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/dateScrubActions.js\":\"0b8805c71781b416\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/dateScrubGesture.js\":\"f385902682158257\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/dateScrubGestureActions.js\":\"0c8c196b143315fe\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/dateScrubRecognizer.js\":\"59044941e2c9d243\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/dayProperty.js\":\"26faf958681387f7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"6222a40a9281de6f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/deletionGuard.js\":\"562bb013961f9093\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/dueQuery.js\":\"6d7aeea023f0296b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/index.js\":\"c0da9bb08602a55b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/landing.js\":\"36ca7e205312c59b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/localSchema.js\":\"2cb70972400a1b11\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/referenceDateAdapter.js\":\"ee1506f80354b879\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/rescheduleAction.js\":\"83daa730ed772dd9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/schema.js\":\"f67b437e0b967193\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/spreadBlockDates.js\":\"231a06f3fea1606c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/spreadDatesAction.js\":\"2d0fe3f3a04a4099\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/today.js\":\"6e12bbbf7e03cdee\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"f442c31fd3404223\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"0b2f6198987e6273\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/audit.js\":\"786ac737499fc558\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/auditAction.js\":\"9e9dc3bde884d209\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/auditRanges.js\":\"d71312d692d2c45c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/diagnosticsSource.js\":\"57b5382548f400b3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/divergenceScan.js\":\"db90584721297482\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/index.js\":\"dbb515a32fa94027\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/propertyChildrenChecks.js\":\"b62dafd9593b624c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/referencesMirror.js\":\"028c3c56ef0d3d5c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/rowJson.js\":\"4cc9f4178c23334c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/schedule.js\":\"0f04394931cab828\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/store.js\":\"064476cfb0ffe69d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-maintenance/action.js\":\"77f2721873cb18fb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-maintenance/index.js\":\"4c3234b1cab82f6f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-maintenance/plugin.js\":\"d78f948f5d6c2732\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"e27e29babcd59716\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/actions.js\":\"5455992782c6ef92\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/changeMarker.js\":\"d244a75016192475\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/diagnostics.js\":\"f69e01da2dd114de\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/fileSystemAccess.js\":\"88cfc696e716c93d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/filenames.js\":\"79cc90c7f7affa80\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/index.js\":\"ee4883b7096c1f8b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/mirror.js\":\"ad605e263cbc9125\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/runLock.js\":\"06f3b9f733f2fd3b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/runtimeHealth.js\":\"a04ea001b5c5d56b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/schedule.js\":\"6871606022ee145f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/store.js\":\"d8de9b6a7dfc9757\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/default-themes/index.js\":\"46e96637495000ce\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/default-themes/themes.js\":\"f89e1b588ec8b073\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/diagnostics/facet.js\":\"23de9572c7efc611\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/diagnostics/useDiagnostics.js\":\"1070116f1e53f724\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extension-prompts/dismissals.js\":\"0eae98a274758779\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extension-prompts/index.js\":\"04c857d854fabd19\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extension-prompts/status.js\":\"07496e0c855f7879\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extension-prompts/store.js\":\"cd4d58aa4c6763aa\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"dab615fb735e4aa4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extensions-settings/ExtensionsSettings.js\":\"8162f77713cd0b60\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extensions-settings/actions.js\":\"539eb4743e5142b0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extensions-settings/config.js\":\"130881f60fe1542e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extensions-settings/dataExtension.js\":\"f7ea7ba0f8c4365f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extensions-settings/effect.js\":\"8ca776fb580ccb2d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extensions-settings/index.js\":\"28878b34369c71a7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extensions-settings/propertyEditorOverride.js\":\"14c2b1ecd2686ca6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extensions-settings/useToggleTree.js\":\"ecb10ccbef7a6155\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extract-type/ExtractTypeDialog.js\":\"1ab91dfb62137919\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"ca472812f2810cec\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extract-type/PropertyShapePicker.js\":\"4bd1869c795d6248\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extract-type/action.js\":\"db567eaf2794dbeb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extract-type/index.js\":\"b3b649682a7516b9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/find-replace/FindReplaceDialog.js\":\"dda9f34772564561\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/find-replace/HeaderItem.js\":\"4fcfc4e2c08734e8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/find-replace/dataExtension.js\":\"5fbc1df9c298ea44\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/find-replace/index.js\":\"2974edffa5d0df27\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/find-replace/search.js\":\"7b36d9ea1d08e5d9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/find-replace/toggleStore.js\":\"908a1c55bc980516\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/LocationPropertyEditor.js\":\"9e1be10514edaf06\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/MapView.js\":\"512fd68ff290c2ee\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/blockTypes.js\":\"70b42b19e1c2a2f3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/codeMirrorExtensions.js\":\"122c525f9c4278e3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/createOrFindPlace.js\":\"1ae5c99ab12c2dec\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/currentLocation.js\":\"424e8b5c08383421\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/dataExtension.js\":\"abe4c8564b7a965b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/geoContentDecorator.js\":\"ecd04b6f8b74b3b3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/googlePlacesClient.js\":\"a147a89a943f6837\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/index.js\":\"900a56accffe7e4f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/locationsPage.js\":\"322e42d20ea46f7b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/mapViewport.js\":\"a7e0fe0f39dcd828\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/pickCurrentLocation.js\":\"54bef320e142a53f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/placeAutocomplete.js\":\"887aedc435190727\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/placeNameCollision.js\":\"0e41d8bf3268a944\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/properties.js\":\"2790377bc49fa140\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/propertyEditorOverrides.js\":\"30f083197cd49b07\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/query.js\":\"92bdfd31816b569d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/usePlaceSearch.js\":\"679acfd6ac8532a2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"845e7adcf2019327\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"90c65bfef419eb94\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"392966659d242374\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/config.js\":\"2db7c82fc4f8a333\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/dataExtension.js\":\"5e391bc651b82edd\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/facet.js\":\"c8e0bd65730256d9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/grouping.js\":\"a4d9df7bbd0d9d99\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/index.js\":\"167a1dc4edcec2f6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"ebb8dab3fd42e334\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/query.js\":\"d761117e58a483ee\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/resolveConfig.js\":\"27c722de161b40d3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"0092dbdfd8ea2a44\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"79a8c9d11088f154\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/HtmlDocumentContent.js\":\"400879c1aa4491dd\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/HtmlFrame.js\":\"f1268f3d64ba8ff5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/actions.js\":\"8a2bce66af77b414\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/blockType.js\":\"01018990430584a5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/confirmRunScripts.js\":\"46ad2867f240962f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/dataExtension.js\":\"75e8f135edb28cc9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/frameAnnotations.js\":\"8e2aa7ca3ce30986\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/frameDocument.js\":\"35c56e3aa77baf8c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/frameTheme.js\":\"80110acb11918d3a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/index.js\":\"0fb18d596696d969\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/scriptConsent.js\":\"13ed0c979280bcca\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/sourceMap.js\":\"7491bb0df8d2a3b4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/useDocumentScripts.js\":\"b7424471cfbe3ce8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/interaction-metrics/index.js\":\"12b7cbd195024aaa\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/interaction-metrics/record.js\":\"d02897bfc00ed382\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/interaction-metrics/recordStore.js\":\"f59ffeb94f459bf2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/interaction-metrics/responsiveness.js\":\"b3b82de0e72d37b1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/interaction-metrics/schedule.js\":\"e4fe9c606c6d089e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/interaction-metrics/sessionContext.js\":\"4f3f01b08268f1f0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"ddf7da5d23394e18\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"958d681e56c55b66\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/actions.js\":\"cec4764b2a5d21e7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/config.js\":\"4a3c1f57143c1561\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/dataExtension.js\":\"11c2682c3bd7d4bb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/effect.js\":\"3250ea0bdbcad9a4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/index.js\":\"dea97ae991036452\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/keyCapture.js\":\"b8557e46da28c2f7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/overrideStore.js\":\"825fc629679fa80d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"ba62161cc3c152bd\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/left-sidebar/HeaderItem.js\":\"7c29a94650ba3bdb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/left-sidebar/LeftSidebar.js\":\"7a67d94dec1ff0ab\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/left-sidebar/actions.js\":\"e5490627ddf029bb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/left-sidebar/facet.js\":\"847f613990d97671\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/left-sidebar/index.js\":\"8a2874d09730978f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/left-sidebar/shortcuts.js\":\"8fa63df9a9dd9e6a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/left-sidebar/toggleStore.js\":\"592b9101df8fb378\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/merge-blocks/MergePicker.js\":\"b52cc43933bfa53f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/merge-blocks/index.js\":\"ba897ccac3868d49\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/merge-blocks/mergeAction.js\":\"62d414ec37c8195e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/merge-blocks/strategy.js\":\"8647ab634300119f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-bottom-nav/Button.js\":\"b1731dc5dd6e94a9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"e45edd57f8a044e5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-bottom-nav/defaultItems.js\":\"c9ebdc40740186a9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-bottom-nav/facet.js\":\"6fb9884f3d3fc7e7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-bottom-nav/index.js\":\"ee24fa8206eb31a6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"2d6031fed20dc761\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-keyboard-toolbar/actions.js\":\"86626ee1223daf79\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"466578ecf2b3e686\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-keyboard-toolbar/facet.js\":\"36d34d6403a8add1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-keyboard-toolbar/index.js\":\"ae982881a436cf84\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/move-blocks/MoveDestinationPicker.js\":\"ecff6fcb1ca8877f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/move-blocks/blockSubtreeMembership.js\":\"2c946017de32d882\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/move-blocks/contextMenuItem.js\":\"302ced84ad69f403\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/move-blocks/index.js\":\"5216c094d22ef238\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/move-blocks/moveAction.js\":\"64a08ed90b80c705\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/move-blocks/moveBlocks.js\":\"c8dccf140c40fd83\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/move-blocks/selectionAfterMove.js\":\"ac288bf62c67d911\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/onboarding/TutorialBanner.js\":\"40232e8831f5c05c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/onboarding/action.js\":\"2e53ea2bb04ebafc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/onboarding/bannerDismissal.js\":\"d419bc2031cfd416\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/onboarding/documents/cheatSheet.js\":\"9831f45b73aedb96\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/onboarding/index.js\":\"5ca51247ea5fd67d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/onboarding/keys.js\":\"0a85123d0617774c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/onboarding/landing.js\":\"16227e3f9d469bb1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/onboarding/outline.js\":\"3871f106f6ebef8a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/onboarding/seed.js\":\"65905fc2cec53052\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/PerfTrendDialog.js\":\"df24c787e36195b4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/analyze.js\":\"0a458ea951c30163\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/diagnosticsSource.js\":\"2a4f3cce2a4fed0c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/index.js\":\"90112d91ce98f609\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/load.js\":\"9c6e8ad178706bb6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/monitorRun.js\":\"f77e65fbdc78c3ab\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/schedule.js\":\"9185c4ce3e394904\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/series.js\":\"1cb9758d25016d98\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/store.js\":\"2454309336c4cfe6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/trendAction.js\":\"32dbcc60b2d7ff6d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/verdict.js\":\"e7ee80db78fa384d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/plain-outliner/clickToEditAction.js\":\"d486e3a2987542df\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/plain-outliner/index.js\":\"7a4e594a5f6bf1a3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/plain-outliner/interactions.js\":\"8c5c91ebb759a775\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"4359d7eeeb809bc2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/properties-migration/MigrationGate.js\":\"c40dcc4e17629c6b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/properties-migration/MigrationGateDialog.js\":\"b45b69485cd5fa9e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/properties-migration/action.js\":\"5fd4abfac86c9364\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/properties-migration/index.js\":\"cdd2e84e14cdcb8a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/properties-migration/localRunMessage.js\":\"9fcf87b88e2c63b2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/properties-migration/plugin.js\":\"317926a39293dcf3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/properties-migration/progressReport.js\":\"1669ef1f43c7fb6e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/properties-migration/sweepProgress.js\":\"bbbf086bf6ce4138\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/property-rows/FieldRowRenderer.js\":\"6acd2ca6ad3b4c23\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/property-rows/ValueRowRenderer.js\":\"f117046d9b29acc3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/property-rows/actions.js\":\"b71116a97806eb2b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/property-rows/autocomplete.js\":\"e8fc107a987cf642\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/property-rows/fieldRow.js\":\"4ad3055a6f3ef9b9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/property-rows/index.js\":\"42c1feba6d34e1b8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/property-rows/referenceWarning.js\":\"eefad1814e760150\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/property-rows/valueAutocomplete.js\":\"1cd771e82b3a825e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/property-rows/valueSchema.js\":\"eacd3a9653ed5e9d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/quick-find/HeaderItem.js\":\"042bd898ee29cdea\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/quick-find/QuickFind.js\":\"448182f83a4a80d6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/quick-find/index.js\":\"d8943a094021f06b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/quick-find/recents.js\":\"ddded287a06d2c48\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/quick-find/resultItems.js\":\"a41f4e2662925e30\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/quick-find/selection.js\":\"0234310bc8a1c05a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/quick-find/toggleStore.js\":\"f144288bb43134bf\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/recents/HeaderItem.js\":\"ef343023f97ff93b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/recents/RecentsPageBlockRenderer.js\":\"1f4bd5fcb9c2ebad\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/recents/grouping.js\":\"7955334b964921d4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/recents/index.js\":\"4f60aca6fcb00024\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/recents/target.js\":\"2b41f8c19a11b163\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/codeMirrorExtensions.js\":\"9742d42fced27206\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/contentPrefill.js\":\"db12c81d68af5510\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/dataExtension.js\":\"d300c2d1c8a9aff8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/index.js\":\"8fb7eee6d8e97e51\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"26640cc702daa2d9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/invalidation.js\":\"9d4f3b422efbe0e3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/localSchema.js\":\"6db505a8072a74a0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/markdown/blockrefs/index.js\":\"6c661a11a905d231\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"14e5ea78a3464ee0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/markdown/index.js\":\"b0c51c6c63d26da0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/markdown/referenceNode.js\":\"2ea8bda4e1d2d219\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/markdown/remark-reference-occurrences.js\":\"4d38f871b6b6739d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"7efa8ee7b708e389\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/markdown/wikilinks/index.js\":\"b8049ae8b993c61b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"c9c4b8c08e0e9ec4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"d7ea6def976a35f9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/mergeRetargetProcessor.js\":\"cd326a57251c65f2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/parseFence.js\":\"1f2d2b9fb175ca9f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/referenceParser.js\":\"1ffeeb3c80adb248\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/referenceProjection.js\":\"cedcd7223fe83208\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/referencesProcessor.js\":\"4508b6358965a059\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/renameProcessor.js\":\"3068183cb3b2dbd8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/spanReplacement.js\":\"f0ee198265d24017\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/rich-paste/htmlToOutline.js\":\"8b12c3141dac8849\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/rich-paste/index.js\":\"6e0892ae462df5ec\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/rich-paste/normalizeClipboardDom.js\":\"35cbd07d8409c59e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/rich-paste/pasteDecision.js\":\"1885206c5c996866\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/action.js\":\"7c29e83376d25019\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/blockIds.js\":\"0d56ebb6582b2b32\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/content.js\":\"38a3f9f8ecc00419\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/effect.js\":\"3485848377dbab91\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/ids.js\":\"7382de02e60771ee\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/import.js\":\"f3d94132019b204c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/index.js\":\"456b2651bee75174\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/plan.js\":\"f05121c516afb617\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/plugin.js\":\"6afdbfe1c7faff31\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/promotion.js\":\"668e961de855569f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/properties.js\":\"5192b927e503bca7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/references.js\":\"87ad600bdc7c28e2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/report.js\":\"14bea551d0c5bdb1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/roamMemo.js\":\"047978dbf409f19f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/runtime.js\":\"dc32759e5951f495\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/schemaReconciliation.js\":\"11ba091362dbcbd7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/srsMarkers.js\":\"56f4c4b917332277\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/todo.js\":\"6cc29bc4a5d21eec\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/typeCandidates.js\":\"723f41490f0d7791\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/types.js\":\"3ffc68f7ea912010\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/search-health/index.js\":\"0e174846a928464d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/search-health/store.js\":\"4c6a38366b5f7c00\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/shortcut-help/HeaderItem.js\":\"ce56f452d51ccab4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"9e5b57808a105b50\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/shortcut-help/index.js\":\"fb607b824099c3c3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/shortcut-help/model.js\":\"0f489d54b4174cfb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/shortcut-help/toggleStore.js\":\"12991548775a705d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/shortcut-help/useKeyInspector.js\":\"af009cd40b1bf76e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"d6903c1327c8bc84\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/spatial-navigation/ShellDecorator.js\":\"2be57ae275b4bf13\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/spatial-navigation/actions.js\":\"f40b1fb0d4db349b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/spatial-navigation/exclusionsFacet.js\":\"fb1baae31e058c87\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/spatial-navigation/index.js\":\"d02006c51e0f075b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/spatial-navigation/shell.js\":\"49c0bccc6db4c9ae\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/spatial-navigation/surface.js\":\"b6e405f40d1b5adb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/spatial-navigation/walker.js\":\"d49526f7b7f7237f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/RescheduleToast.js\":\"35ecf1bb60b6b2f1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/dataExtension.js\":\"175f6b19f999e9d3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/index.js\":\"3358f27fb6bf75dc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/indicator.js\":\"dbe77786fde6b032\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/moveSrsState.js\":\"f2500d068e6b8922\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"8b3b6674517ca053\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/scheduler.js\":\"648c48b2e9b82aac\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/schema.js\":\"76fefd312ac63011\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"22a7091dfaee2093\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/srsClipboard.js\":\"f353dc1042802bc2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"eb57142a47273e88\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/DailyNoteReviewHint.js\":\"67f4c6855499487c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/DeckPicker.js\":\"e70b46558eb4179b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/ReviewControls.js\":\"76b844e2ff176af8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/ReviewDeckRenderer.js\":\"e47eb9dab273f74e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/ReviewSession.js\":\"10b90b379fc44cf7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/actions.js\":\"61db4e8f34810389\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/archive.js\":\"1f5c660d6b8aabc0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/dataExtension.js\":\"43f7fd0fa1ac0ff4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/deck.js\":\"3c1b22819a5894ed\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/dueQuery.js\":\"4f9374966d5f41f9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/gradeDecision.js\":\"8e7e498dce2361ce\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/index.js\":\"035b6ca013254bdf\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/keyHints.js\":\"62c43813b7a20083\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/reviewCardLayout.js\":\"656f8a03ced2b253\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/reviewProgress.js\":\"93936ecd2674e113\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/schema.js\":\"e7500e924dcfca5d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/useDueCards.js\":\"a9c7bb22ce0d93d6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/startup-metrics/index.js\":\"624c11ad9024302f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/startup-metrics/record.js\":\"43af0174d5888d70\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/storage-persistence/index.js\":\"501f63c4814d06b9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/storage-persistence/persistenceStatus.js\":\"9a6db5289a0e4ecb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/storage-persistence/requestAction.js\":\"8e61b4e07dce81e8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/supertags/TypeChipsDecorator.js\":\"ea1141e67b9e5750\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/supertags/codeMirrorExtensions.js\":\"b588e21cf8a329b2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/supertags/index.js\":\"ff3120959eae7faf\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/supertags/typeAutocomplete.js\":\"aa23fd76000e1815\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"a039d77e30f39526\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/swipe-quick-actions/actions.js\":\"10e9e365c62e13f0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/swipe-quick-actions/anchor.js\":\"c7e05993ef4057fd\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/swipe-quick-actions/events.js\":\"004b4f52a0aeb09c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/swipe-quick-actions/gestureActions.js\":\"f4c31f2a641c123b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/swipe-quick-actions/index.js\":\"4ed6f15ce883d72f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"b1f4b9f0c633670b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/sync-metrics/collect.js\":\"b9f893adcc2e1110\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/sync-metrics/index.js\":\"80a9daafe2ee9c4a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/sync-metrics/record.js\":\"cb3b5f0f30818a04\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/system-status/RejectionDialog.js\":\"dd180d9893c17c18\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/system-status/SystemStatusHeaderItem.js\":\"d83d0a2312780859\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/system-status/index.js\":\"77f9cb583dd19e3b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/system-status/model.js\":\"d4f91a9f51318900\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/system-status/queueCounts.js\":\"e7fe37c477fdc617\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/system-status/rejectedHelpers.js\":\"ecff81475ebfb246\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/system-status/rematerializeAction.js\":\"347f119e87303450\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/system-status/useHysteresis.js\":\"eaf686a286843392\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/ColumnHeaders.js\":\"4352897fea4bfb58\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/QueryUi.js\":\"5bb9a5fba750db69\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/TableLayout.js\":\"c79c012a0a063c03\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/actions.js\":\"ecd2880bdf8461e9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/cellEdits.js\":\"ef5e03157134be15\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/childrenViews.js\":\"bce9f7470c1787cd\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/columns.js\":\"d2dfa595499ea8b3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/controller.js\":\"6f55137a0e09a590\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/convert.js\":\"45c5eb25788806a6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/dataExtension.js\":\"48601b387b071990\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/index.js\":\"ab3d5448aa43aca2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/keys.js\":\"7eff90a69211678d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/model.js\":\"34336d12ddbc9d01\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/query/QueryText.js\":\"460c73e90e6cd91b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/query/backfill.js\":\"7e1431e4ab6c13eb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/query/completion.js\":\"c13e36b4a306d953\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/query/format.js\":\"568097a6370eb96a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/query/parse.js\":\"fc870ac60c24e8d0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/query/queryValue.js\":\"611b5c2c2ea167a1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/query/registrations.js\":\"c644da06fe88822c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/query/source.js\":\"285941b883297c5c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/registry.js\":\"06799497dbbbece0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/rowGutter.js\":\"090ee3830d7b1534\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/rowVerbs.js\":\"2ac4d4032dfc4784\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/schema.js\":\"431e3af589acb50f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/sort.js\":\"59e69d540c58d461\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/theme-toggle/effect.js\":\"0f47e9c78382dcef\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/theme-toggle/index.js\":\"9984e40fe4792147\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/theme-toggle/theme.js\":\"d3f20b043034052e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/todo/actions.js\":\"1f2986293e5f927a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/todo/dataExtension.js\":\"70fc072a6eb4f921\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/todo/index.js\":\"53d45445adde627b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/todo/schema.js\":\"deeb33e6f5174cd9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/touch-selection/TouchSelectionLayer.js\":\"0c890da4d9b3c141\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/touch-selection/actions.js\":\"8fc3341b0131eef3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/touch-selection/defaultItems.js\":\"a75de564280ddd74\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/touch-selection/facet.js\":\"6a3cb46ec5728b38\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/touch-selection/holdRecognizer.js\":\"0a11eb51f3117eb4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/touch-selection/index.js\":\"87866a34897d288c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/update-indicator/UpdateIndicator.js\":\"6dc2cf1f815eeeb1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/update-indicator/index.js\":\"73a754fb685b6e3b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/update-indicator/loadTimes.js\":\"2f523957b0d13371\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/VideoNotesRenderer.js\":\"9972b2b89fc9c22e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/VideoPlayerRenderer.js\":\"ca29548d3fffedfd\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/VideoTimeStamp.js\":\"a9a40daaad5545b3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/actions.js\":\"76f8510e08343d32\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/index.js\":\"8304989a498e577d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/markdown.js\":\"2d6c03933a0a5b8e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/notes.js\":\"401deff56dc9adbe\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/registry.js\":\"c1a909641fcac51d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/remark-timestamps.js\":\"ad78c2cd0ac9a7ea\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/view.js\":\"6bde66ab40cfd865\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/vim-link-hints/LinkHints.js\":\"055dad92ab991674\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/vim-link-hints/index.js\":\"4b6ebe3082d0f437\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/vim-link-hints/model.js\":\"7ccf7d95bf716f62\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/vim-link-hints/settings.js\":\"33593487853bc45c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/vim-normal-mode/actions.js\":\"76d935eb27cc3b91\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/vim-normal-mode/index.js\":\"5c393e43cddf877a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/vim-normal-mode/interactions.js\":\"dbff55f1514d4745\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/workspace-header/index.js\":\"e5837aa1bc61682a\",\"/knowledge-medium/pr-preview/pr-1935/src/registerServiceWorker.js\":\"5efa0364c30a8d63\",\"/knowledge-medium/pr-preview/pr-1935/src/requestPersistentStorage.js\":\"b4da8ee5f1baf831\",\"/knowledge-medium/pr-preview/pr-1935/src/services/authRequestDeadline.js\":\"6ad352aa8e830d8f\",\"/knowledge-medium/pr-preview/pr-1935/src/services/authStorage.js\":\"c32fd4f1d2ac44a2\",\"/knowledge-medium/pr-preview/pr-1935/src/services/powersync.js\":\"c1fd4b3d4eda6248\",\"/knowledge-medium/pr-preview/pr-1935/src/services/supabase.js\":\"bb4d06a9d8a446d1\",\"/knowledge-medium/pr-preview/pr-1935/src/services/uploadErrorClassifier.js\":\"518209858718d9f4\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/ActiveContexts.js\":\"9e22e85565837a00\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/HotkeyReconciler.js\":\"42d26b29f80e0234\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/WipeLocalDataDialog.js\":\"bcdebbef3b0695a7\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/actionDispatch.js\":\"528e028dfa13d4f1\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/actionKeyHints.js\":\"b6ee55a318b62308\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/actionRefItems.js\":\"d55e19cf89d7a4b7\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/applyKeybindingOverrides.js\":\"9df969cc50c1c538\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/blockActions.js\":\"b4e0d24d2b095d25\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/blockMergeGesture.js\":\"92b8623baa606577\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/canonicalizeChord.js\":\"8b22c8693f9189f4\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/defaultContexts.js\":\"0c9fe70539c5407e\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/defaultShortcuts.js\":\"56de66246aab4494\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/effectiveActions.js\":\"d1b6f8a454a25ef1\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/formatChord.js\":\"b8049345ca12086d\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/gestureAction.js\":\"d2086ac44a7f1e00\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/gestureBinding.js\":\"6bb50be94c6f11de\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/holdRegistry.js\":\"d1f7390976a41c88\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/keybindingConflicts.js\":\"1a6ab17ce12d37c7\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/keybindingOverrides.js\":\"ce6580e5d3b3465f\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/pointerAction.js\":\"4ad8fbe2fe51b170\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/resolve.js\":\"8cce9f135182ef95\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/runAction.js\":\"ba8d98ee9a138227\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/sequenceMatcher.js\":\"451c50bbbb26ef3d\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/types.js\":\"1870fc777debe2a8\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/useActionContext.js\":\"e8b3560cb4b4d03d\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/useActionDiscovery.js\":\"6c11f66c20cd056a\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/utils.js\":\"9fe8611c86b58c33\",\"/knowledge-medium/pr-preview/pr-1935/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1935/src/sw/bootStore.js\":\"4c785e09ab1a0ff6\",\"/knowledge-medium/pr-preview/pr-1935/src/sw/previewDatabases.js\":\"baba5686ad5b1fd5\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/byteTransform.js\":\"74eb7055de7608dc\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/attachmentCleaner.js\":\"ea6e5e1c2ebbcd51\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/bundle/attachmentParts.js\":\"3d5da064941254e0\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/bundle/bundleParts.js\":\"0986741c6e7dfd74\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/bundle/bundleRecord.js\":\"a0ecd7a27d64a09f\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/bundle/manifest.js\":\"9eaa395b973536e7\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/bundle/takeBundle.js\":\"927423fdc0c631bc\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/bundle/verifyBundle.js\":\"45721ba07f8816f1\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/cleaningStage.js\":\"0bf9eab6299e2764\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/conversionKey.js\":\"fdf9a54fe4ef8faf\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/conversionServer.js\":\"951b69d4ab625de7\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/flip.js\":\"61c1d3d117c2bdd2\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/flipAttempts.js\":\"6f66a1d07104b27a\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/pages.js\":\"22559efbe520124c\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/preflight.js\":\"245e6302d29fef55\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/reseal.js\":\"5c7ab788b19245fd\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/runConversion.js\":\"135024521adcac30\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/runLock.js\":\"48e271a61e1b1b3a\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/sealing.js\":\"e1f58abc385f69bf\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/sealingStage.js\":\"049ea3cda9cb4eec\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/stage.js\":\"76648d847e3e8730\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/verifyReseal.js\":\"e0af3baf79bf19ea\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/aad.js\":\"e9e0cb8af9d81c6b\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/aead.js\":\"553c62075a14646d\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/base32.js\":\"dcf4b799d2346a2c\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/base64url.js\":\"fd27f031846873c8\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/binaryEnvelope.js\":\"6370bbe2b6a3a980\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/byteAead.js\":\"5df3f07777d28249\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/canary.js\":\"d901827287d41c4c\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/contentHash.js\":\"9fcda08786754b2c\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/contentKey.js\":\"ea523a8029564ffa\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/derivedIdNamespace.js\":\"057f8421e40e193e\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/envelope.js\":\"cdb08a23ef6163ec\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/hex.js\":\"16437a069821725f\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/sha256Hex.js\":\"563112ed0d933d5c\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/workspaceKey.js\":\"c3795e62a4e5f7ef\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/conversionState.js\":\"b9ccea6f85ec81d8\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/flows/createEncryptedWorkspace.js\":\"c1ef21d0b87fdb14\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/flows/pastedKey.js\":\"3b8e943d9e07507b\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"c724a63a1fcc7c01\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/flows/upgradeWorkspacePin.js\":\"910859eff8d51e66\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/keyStore.js\":\"42c6f941c00caea0\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/mintWorkspaceKey.js\":\"222f7597c3173fbe\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/modePin.js\":\"ab3d5df388dbb11b\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/openWorkspaceKeys.js\":\"76164982a1c4041a\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/resolveWorkspaceEntry.js\":\"117a6a4d3b9de7ea\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/resolver.js\":\"0504501dcaca394e\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/workspaceAccess.js\":\"3d90c7100e950157\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/transform.js\":\"8abaf5dd6a4c83c2\",\"/knowledge-medium/pr-preview/pr-1935/src/themeBootDefaults.js\":\"0b88e4d447161419\",\"/knowledge-medium/pr-preview/pr-1935/src/types.js\":\"6efc2f052f6ddcb1\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/ClientLocalSettings.js\":\"48531d6396d35dc5\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/abortableSleep.js\":\"9e2062c707a96d69\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/array.js\":\"1e895d1e67589afc\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/backlinkAutocomplete.js\":\"308da53d2e197949\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/blockCrumbs.js\":\"e995c10bbf4b8810\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/blockrefAutocomplete.js\":\"88246d35d499f835\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/cadencedIdleJob.js\":\"80d9d0e86f4b5375\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/callbackSet.js\":\"869c69004a9b0bfc\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/clientId.js\":\"8aa9f7e9e6edb82a\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/codemirror.js\":\"158aa8ad4febbe4b\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/codemirrorCompletion.js\":\"dda49cb4937ce60a\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/copy.js\":\"9ee76be8c93baa30\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/dailyPage.js\":\"9416dfdeb9d8258f\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/dbForensics.js\":\"4f8e527daa62c1fc\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/dbForensicsHooks.js\":\"8c837b52e7f654de\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/deleteBlockThroughUi.js\":\"26d8e77cf5859891\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/dialogs.js\":\"882fb7dff3325e31\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/dom.js\":\"03eb5dbd48965a8b\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/downloadBlob.js\":\"e0f4cfa798f9e4b2\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/drawnWalk.js\":\"a841e532f26e178e\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/exportSqliteDb.js\":\"59f820302782f198\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/fileSystemAccess.js\":\"52b1dce59f7c009e\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/flipSlide.js\":\"132d9911f11350e6\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/fnv1a.js\":\"447805ef4df1d4e8\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/formatBytes.js\":\"71c46483a3f7c3ba\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/fuzzyRank.js\":\"7cad05325557943b\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/idbKeyedStore.js\":\"e6d7f5979718b0e1\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/idleCallbackPolyfill.js\":\"aa9b7bb22d66ce39\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/keyboardAwareScroll.js\":\"b46c1354eb055100\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/keyboardViewport.js\":\"391afb3f9f730d03\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/lastWorkspace.js\":\"03ee7e1b4f88f9a0\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/layoutColumns.js\":\"a0fafb5a922c24d9\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/layoutSessionDom.js\":\"b433275dd49ca8c3\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/layoutSessionId.js\":\"1bf6a0bc5d8624d5\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/linkClickGestures.js\":\"943a6f357866fa4a\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/linkTargetAutocomplete.js\":\"634338dc46724360\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/localDbCorruption.js\":\"4d4d44bb9c9f04d6\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/localDbRecovery.js\":\"4245679857876221\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/markdownParser.js\":\"a7a94bf65a2fef75\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/memoize.js\":\"e4a83a22db424769\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/nameFieldCommit.js\":\"7e332300276dfc78\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/nameList.js\":\"da32ecb3546fe599\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/navigation.js\":\"f0b8cd73ff4404fc\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/omnilinerNamespace.js\":\"7f7f1e4a987b0907\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/opfsPageScan.js\":\"b893611b2a62c20e\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/panelClearance.js\":\"538d219ac6fad45a\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/panelHistory.js\":\"baf66529e25c1270\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/panelLanes.js\":\"1f89a0ad3b2b391f\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/panelLayoutProjection.js\":\"2dcb83170bdf3b3f\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/panelScrollAnchor.js\":\"287fc44a25e7147e\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/panelUrlFlags.js\":\"5ab98db26b8660ee\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/platform.js\":\"27f10ab3882466bd\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/pluralize.js\":\"a09a1b9fb73300ae\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/propertyCreation.js\":\"3408a2851ab1315e\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/propertyNavigation.js\":\"85eaac56ea3d7552\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/propertyValueContext.js\":\"f337498aa4898710\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/react.js\":\"3be88a9499350f9b\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/relativeDate.js\":\"445b34fe12b9f18b\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/relativeTime.js\":\"926922352b65e23e\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/renderScope.js\":\"65a9052256b282b9\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/resolvedThenable.js\":\"bfa4dbff754fbe3d\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/routing.js\":\"9ed5fc38c4736609\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/safeMode.js\":\"733dc4b13bf628cd\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/scheduleIdle.js\":\"789947060c414ab2\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/screenWakeLock.js\":\"4d3eb49967ad0c5e\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/selection.js\":\"b8468c3780fe94a9\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/softKeyboardGrab.js\":\"c40727c84e720cc6\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/startupTimeline.js\":\"ac2d984dfe698aa0\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/state.js\":\"53c7e3e7be8495bc\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/string.js\":\"f386e8ddcef2daf1\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/surfaceZoom.js\":\"ae241d0cbf8a67e7\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/time.js\":\"e28aa333f588f4eb\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/toast.js\":\"b0e12e7e31eaf7e1\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/toggleStore.js\":\"445ff20c8b57578c\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/untilStopped.js\":\"5dc21490471a0496\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/userActivity.js\":\"c4da7c96827d636f\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/viewTransition.js\":\"2291c524c0333b64\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/viewport.js\":\"c333af9de4b12569\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/webLock.js\":\"1423435b61fee9fc\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/workspaceRecovery.js\":\"da196543ac890827\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/workspaceSnapshotStore.js\":\"c9e59c543947a07f\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-compiler-runtime.js\":\"c833a4a28f4e4d81\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-dom-client.js\":\"968873bdfd2fcafc\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-dom-server-edge.js\":\"682b636d8c1d25f8\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-dom-server.js\":\"9d28473113481522\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-dom-static-edge.js\":\"e4aacced329a78d2\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-dom-static.js\":\"d4baede619d30f34\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-dom-test-utils.js\":\"40a9b2a570b86f36\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-dom.js\":\"97fcd5a26d7b76a9\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-jsx-runtime.js\":\"f24283058ba4e757\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react.js\":\"3cbb148bd3239923\",\"/knowledge-medium/pr-preview/pr-1935/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1935/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1935/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

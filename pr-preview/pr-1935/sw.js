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
		buildId: "754f3ac39bdc-2733c5e0",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1935/\":\"494c783d7a49b2b8\",\"/knowledge-medium/pr-preview/pr-1935/index.html\":\"494c783d7a49b2b8\",\"/knowledge-medium/pr-preview/pr-1935/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1935/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1935/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1935/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1935/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1935/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1935/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1935/assets/FacadeVFS-DwV6uYHa.js\":\"ff3a995b28fc6700\",\"/knowledge-medium/pr-preview/pr-1935/assets/OPFSCoopSyncVFS-D_sXn4cM.js\":\"c2f26a7bfc58aecc\",\"/knowledge-medium/pr-preview/pr-1935/assets/OPFSWriteAheadVFS-CfzX6nrP.js\":\"da4cda92e014f6df\",\"/knowledge-medium/pr-preview/pr-1935/assets/wa-sqlite-15Dblu_y.js\":\"65e39b7cee2dd58e\",\"/knowledge-medium/pr-preview/pr-1935/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1935/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1935/assets/wa-sqlite-async-BPj-LYOP.js\":\"84bcaebf02f36d2d\",\"/knowledge-medium/pr-preview/pr-1935/assets/worker-BpHY5kQy.js\":\"d2457c156b142f58\",\"/knowledge-medium/pr-preview/pr-1935/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1935/chunks/app-DQ0cp_j1.js\":\"ed38475ac86e970c\",\"/knowledge-medium/pr-preview/pr-1935/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1935/index.js\":\"f88f73092938b92f\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1935/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1935/assets/AccessHandlePoolVFS-nejCimsY.js\":\"da1487e89d7cb755\",\"/knowledge-medium/pr-preview/pr-1935/assets/IDBBatchAtomicVFS-Da6kPA26.js\":\"64735830d6901e2a\",\"/knowledge-medium/pr-preview/pr-1935/assets/MemoryVFS-CgtI9axn.js\":\"1e1410db35963c1d\",\"/knowledge-medium/pr-preview/pr-1935/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1935/assets/mc-wa-sqlite-DeQ4lNFl.js\":\"1535d0e5e5b14541\",\"/knowledge-medium/pr-preview/pr-1935/assets/mc-wa-sqlite-async-_gK4pH0X.js\":\"2c7d91b646110805\",\"/knowledge-medium/pr-preview/pr-1935/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1935/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1935/chunks/AccessHandlePoolVFS-DSEBNMEJ.js\":\"aadcbe2eb4084feb\",\"/knowledge-medium/pr-preview/pr-1935/chunks/FacadeVFS-WnYfyq6m.js\":\"7911f09f4ee4b1f7\",\"/knowledge-medium/pr-preview/pr-1935/chunks/IDBBatchAtomicVFS-BWYHNI2x.js\":\"0e26db449863f198\",\"/knowledge-medium/pr-preview/pr-1935/chunks/MemoryVFS-E3e7JTMi.js\":\"be3b0602a338809e\",\"/knowledge-medium/pr-preview/pr-1935/chunks/OPFSCoopSyncVFS-DfRqLAvP.js\":\"0813326d3da3d649\",\"/knowledge-medium/pr-preview/pr-1935/chunks/OPFSWriteAheadVFS-BcqoewGy.js\":\"c421eb692544a802\",\"/knowledge-medium/pr-preview/pr-1935/chunks/Preview-DfD7sqhw.js\":\"13040e98cc356655\",\"/knowledge-medium/pr-preview/pr-1935/chunks/babel-BHJmTJNa.js\":\"e63d95d8ac2f299c\",\"/knowledge-medium/pr-preview/pr-1935/chunks/card-DJb3Ingq.js\":\"dfbfc8a5fc50def8\",\"/knowledge-medium/pr-preview/pr-1935/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1935/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1935/chunks/dist-B-UTCsNA.js\":\"3610cd9900f1f61a\",\"/knowledge-medium/pr-preview/pr-1935/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1935/chunks/freezeExtensionImports-_1RN-Zwh.js\":\"efdfd1586b2d2a90\",\"/knowledge-medium/pr-preview/pr-1935/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1935/chunks/lib-sLsWaEIT.js\":\"54ea87940a765649\",\"/knowledge-medium/pr-preview/pr-1935/chunks/mc-wa-sqlite-Bp5mqLOJ.js\":\"9e758e5fc04cfef8\",\"/knowledge-medium/pr-preview/pr-1935/chunks/mc-wa-sqlite-async-BYbFirgn.js\":\"cb6d7a93714209a1\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-B1FwAAko.js\":\"05932bea946dfe3a\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-BaKC7oAf.js\":\"e1f5ef2230129086\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-Bq8m3Up8.js\":\"b4adef3f4c257932\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-Bs73p3bE.js\":\"f44170fbcdcfba44\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-CBQN-s1m.js\":\"862766fa3c4b9dee\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-CXH6jiyt.js\":\"e9cb3396abbcf2b1\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-Cy-zspq_.js\":\"637a4303a18a7fe3\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-UFsINGhQ.js\":\"16a353c108e4ed0a\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-dom-server-legacy.browser.production-dWGJUf4L.js\":\"0679cbdb036ed724\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-dom-server.browser.production-fVNzbrBh.js\":\"2d27a2074f746b2d\",\"/knowledge-medium/pr-preview/pr-1935/chunks/react-dom-server.edge.production-D1_TGSlD.js\":\"62daceb83b8e9183\",\"/knowledge-medium/pr-preview/pr-1935/chunks/server.browser-BxVogqRn.js\":\"3d6eccf1209272e5\",\"/knowledge-medium/pr-preview/pr-1935/chunks/textarea-BRFRnoPM.js\":\"b9ad12387e31eee1\",\"/knowledge-medium/pr-preview/pr-1935/chunks/ui-1ik7xbQ-.js\":\"dc82c5dd0fa7d45d\",\"/knowledge-medium/pr-preview/pr-1935/chunks/wa-sqlite-CzFdvUEf.js\":\"47c99d8861d4ce6f\",\"/knowledge-medium/pr-preview/pr-1935/chunks/wa-sqlite-async-HrndrYhK.js\":\"c5efbfcc794d23c7\",\"/knowledge-medium/pr-preview/pr-1935/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1935/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1935/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1935/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1935/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1935/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1935/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1935/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1935/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1935/src/App.js\":\"5863b71f3db94cf0\",\"/knowledge-medium/pr-preview/pr-1935/src/appUpdate.js\":\"e4fed72e9f68d4ca\",\"/knowledge-medium/pr-preview/pr-1935/src/appVersion.js\":\"3437e5c98d23846a\",\"/knowledge-medium/pr-preview/pr-1935/src/bootstrap/initialLayout.js\":\"a50cf287cd9960ac\",\"/knowledge-medium/pr-preview/pr-1935/src/bootstrap/openWorkspaceData.js\":\"df3562775892da38\",\"/knowledge-medium/pr-preview/pr-1935/src/bootstrap/resolveWorkspace.js\":\"faface30b9aa1efa\",\"/knowledge-medium/pr-preview/pr-1935/src/bootstrap/workspaceBootstrap.js\":\"f42ad7e4e62c0e19\",\"/knowledge-medium/pr-preview/pr-1935/src/components/BlockComponent.js\":\"f95dc7d51ec44f55\",\"/knowledge-medium/pr-preview/pr-1935/src/components/BlockCrumbs.js\":\"818e5a44a41720b0\",\"/knowledge-medium/pr-preview/pr-1935/src/components/BlockEditor.js\":\"e4126a7a2142e591\",\"/knowledge-medium/pr-preview/pr-1935/src/components/BlockLoadingPlaceholder.js\":\"82405323e42022d0\",\"/knowledge-medium/pr-preview/pr-1935/src/components/BlockProperties.js\":\"7510f946c7515e30\",\"/knowledge-medium/pr-preview/pr-1935/src/components/BlockSearchPicker.js\":\"71244cd92ff2b70c\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ConfirmBulkDeleteDialog.js\":\"cf1118e10d1f5ab2\",\"/knowledge-medium/pr-preview/pr-1935/src/components/DividerHandle.js\":\"b13a8ed31e5d73ec\",\"/knowledge-medium/pr-preview/pr-1935/src/components/DraftEditor.js\":\"b6b2f57d3a30471a\",\"/knowledge-medium/pr-preview/pr-1935/src/components/GutterPill.js\":\"1bfde39fbfab173d\",\"/knowledge-medium/pr-preview/pr-1935/src/components/Header.js\":\"c5b60c9b1349e9fb\",\"/knowledge-medium/pr-preview/pr-1935/src/components/LazyBlockComponent.js\":\"a45af380d4522a69\",\"/knowledge-medium/pr-preview/pr-1935/src/components/Login.js\":\"b8b19d2a90d6e777\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ZoomableSurface.js\":\"e55888e3c417cf4f\",\"/knowledge-medium/pr-preview/pr-1935/src/components/editModeKeepalive.js\":\"28e1985acdf355c8\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyDisplay/PropertyDisplayScope.js\":\"f7876be01e1889fb\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"16a70fb85e1b6d26\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyEditors/RefPropertyEditor.js\":\"dc8cf5a0428838eb\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyEditors/RefTargetTypePicker.js\":\"f932c1a1ec014d1d\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyEditors/SelectPropertyEditor.js\":\"07c9c80e506f4624\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyEditors/TypesPropertyEditor.js\":\"91a9907f43daaaef\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyEditors/defaults.js\":\"3c675693369659b0\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyEditors/kernelValuePresets.js\":\"c8cde7dc6c51b478\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyEditors/selectablePresets.js\":\"8144ab8041e02ca8\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyEditors/typesPropertyUi.js\":\"c684bcf82fa474d6\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/AddPropertyForm.js\":\"e972763a4ad7cd4c\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/PropertyPicker.js\":\"5c110904a577ca8a\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/PropertyRow.js\":\"cbfce608c8f3038f\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/Rows.js\":\"c82cd7808ea8bf3e\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/actions.js\":\"4e7dc54fe21f1116\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/declarationOnly.js\":\"a194622c3514170e\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/layout.js\":\"01a9e973f16a21d0\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/model.js\":\"59db18dce3edf216\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/shapeUi.js\":\"49307db4ca9f4daa\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/shapes.js\":\"b638dca19009af12\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/usePropertyEditingActivation.js\":\"02fe101264e622ca\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanel/visibility.js\":\"fed6d49c19530f45\",\"/knowledge-medium/pr-preview/pr-1935/src/components/propertyPanelSections.js\":\"57567c6a44d9c56d\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/BlockEmbed.js\":\"a6c39e938ef9cd8b\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/BlockLink.js\":\"831c76b5e69a0f3f\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/BlockRef.js\":\"b24201ce9ceb82f6\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/CompactReferenceLink.js\":\"2a8436776f8223c2\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/ReferenceLink.js\":\"4eaeed5ad5c0cc0b\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/cycleGuard.js\":\"d6201a0b02983303\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/cycleGuardContext.js\":\"746b6f3788a159fe\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/linkInteraction.js\":\"a813645d4edfd268\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/referenceLayout.js\":\"085478037a5765dc\",\"/knowledge-medium/pr-preview/pr-1935/src/components/references/useBlockRefAncestors.js\":\"ce1da9b5af9839d5\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/BlockGutter.js\":\"2a6c577a23df18ae\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/BlockInfoDialog.js\":\"eb13b844c6911999\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/BlockReadText.js\":\"40c09bc0077ffd7f\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/BlockTypeBlockRenderer.js\":\"ca09920b8e68dd68\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/BulletHoverCard.js\":\"8638458ac95b612c\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/CodeMirrorContentRenderer.js\":\"e201752e558ca903\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"f2d9cd20e8eb620f\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/ColumnResizeHandles.js\":\"7f5a5dc1e8cd2ffc\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"45100e205b96720a\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/DefaultBlockRenderer.js\":\"9bb77170d95c0c56\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/LayoutRenderer.js\":\"de3e34cdeaa70778\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/MarkdownContentRenderer.js\":\"91ffa6633fe8d61f\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/MissingDataRenderer.js\":\"67e68b4af015b14c\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/PanelRenderer.js\":\"bea3af60495dbff9\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/PropertySchemaBlockRenderer.js\":\"de60ef12449c596c\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/TopLevelRenderer.js\":\"50be62d71cda443a\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/blockGutterMode.js\":\"84310c9fefd7f2e2\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/blockTitleText.js\":\"eba6a5f16f6c77a4\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/fieldCreationKeydown.js\":\"f1c8756c51df3aa4\",\"/knowledge-medium/pr-preview/pr-1935/src/components/renderer/layoutRootContext.js\":\"1673611a31cb7903\",\"/knowledge-medium/pr-preview/pr-1935/src/components/typeChip/TypeChip.js\":\"bb0aaf339bfd1a47\",\"/knowledge-medium/pr-preview/pr-1935/src/components/typeChip/chipStyle.js\":\"782ac641c9320594\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/anchored-floating.js\":\"a9c5cec3d8829b95\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/button.js\":\"3d82de06a440ae42\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/card.js\":\"060c2fca690f9bc2\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/checkbox.js\":\"a68b47894ce7d7ed\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/collapsible.js\":\"49d2cd15e50361fb\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/command.js\":\"2a7c57ddaa8536ec\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/context-menu.js\":\"63dc2188c98409c6\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/dialog.js\":\"13794f23106d4ffb\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/dropdown-menu.js\":\"1d1b7734b62ba1e2\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/floating-listbox.js\":\"712d23718d4e0408\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/index.js\":\"441785b117bb405d\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/input.js\":\"31d74a8a2d12f7a9\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/kbd.js\":\"372d36afae52aaf2\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/label.js\":\"61526701058322bb\",\"/knowledge-medium/pr-preview/pr-1935/src/components/ui/textarea.js\":\"b0477ad14a8cea0a\",\"/knowledge-medium/pr-preview/pr-1935/src/components/useEditModeYieldKeepalive.js\":\"b4c3bf5190b81978\",\"/knowledge-medium/pr-preview/pr-1935/src/components/util/BootFallback.js\":\"84e31724646120bd\",\"/knowledge-medium/pr-preview/pr-1935/src/components/util/FocusedRowLazyMount.js\":\"2d8276b7a5b351e9\",\"/knowledge-medium/pr-preview/pr-1935/src/components/util/LazyViewportMount.js\":\"e72397ffdeed819e\",\"/knowledge-medium/pr-preview/pr-1935/src/components/util/LocalDbCorruptionFallback.js\":\"c74d7902fe3ef639\",\"/knowledge-medium/pr-preview/pr-1935/src/components/util/error.js\":\"7c62e7d1f861c2cd\",\"/knowledge-medium/pr-preview/pr-1935/src/components/util/lazyMountRegistry.js\":\"9aa75125777ac9b2\",\"/knowledge-medium/pr-preview/pr-1935/src/components/util/suspense.js\":\"1dc9289fec21268e\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/CreateWorkspaceDialog.js\":\"13845825a022b8d3\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/PendingInvitations.js\":\"ed0f8f50341bc39a\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/SyncProgress.js\":\"5b8a435a67fa55e9\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/UnlockProgress.js\":\"c723bb0e7e5312ba\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/WorkspaceKeyGate.js\":\"9b7ac02b40c256fa\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/WorkspaceSettingsDialog.js\":\"1e200ebdad1a1970\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/WorkspaceSwitcher.js\":\"32cc511bae9fd505\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/WorkspaceSyncGate.js\":\"0591883a5fdc92cc\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/conversion/ConversionFlow.js\":\"ba263fd8aa5366d2\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/conversion/ConversionFlowHost.js\":\"ef430b72901d86b5\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/conversion/EncryptionSection.js\":\"6f8c3154b5d0482b\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/conversion/attachmentPrompts.js\":\"d334ffb70e16d9a3\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/conversion/bundleFolderPrompts.js\":\"5b126f936284aa9c\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/conversion/conversionFlowDeps.js\":\"841a2f14e42d424a\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/conversion/conversionFlowStore.js\":\"b0d3b36176245ffd\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/conversion/flowUi.js\":\"f26bbedcde55e36d\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/conversion/useConversionRun.js\":\"11607c81288e4a46\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/keyUi.js\":\"f730d480f75e539c\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/useCloseOnKeyLoss.js\":\"8a4f0cf10ee99019\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/useCloseOnServerE2ee.js\":\"e9eaf39de38540ab\",\"/knowledge-medium/pr-preview/pr-1935/src/components/workspace/workspaceUnlocked.js\":\"15c48073db08eb58\",\"/knowledge-medium/pr-preview/pr-1935/src/context/backgroundSubtree.js\":\"11ea7cb6a44226ba\",\"/knowledge-medium/pr-preview/pr-1935/src/context/block.js\":\"8eb52d45c0c775d6\",\"/knowledge-medium/pr-preview/pr-1935/src/context/layoutWsContext.js\":\"b34bef963514f012\",\"/knowledge-medium/pr-preview/pr-1935/src/context/propertyDisplay.js\":\"f5b9843d3d20dc6a\",\"/knowledge-medium/pr-preview/pr-1935/src/context/repo.js\":\"b50cc8a6473bb2f5\",\"/knowledge-medium/pr-preview/pr-1935/src/data/aliasClaim.js\":\"97e1d159a29977d0\",\"/knowledge-medium/pr-preview/pr-1935/src/data/aliasSeatNamespace.js\":\"ef276c8da3f78ea1\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/blockData.js\":\"16dc23c79a912ea3\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/blockType.js\":\"6642bda9a41e4ab7\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/changeScope.js\":\"3d22d39832da7137\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/codecs.js\":\"aa4c4f9dcf9e6f1d\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/derivedData.js\":\"4c442b5327fa0423\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/errors.js\":\"f2006e067edae53b\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/events.js\":\"7739763fc58f1bab\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/handle.js\":\"743c22ce541ebd5e\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/index.js\":\"ae771e607b16f2fb\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/mutator.js\":\"ab16674e0bc0ab2c\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/processor.js\":\"2a890adf5ee3258d\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/propertySchema.js\":\"f5ec16dcaf73e95b\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/query.js\":\"5885214640bcedb5\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/sameTxProcessor.js\":\"f4f1def9a2d9b9a6\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/schema.js\":\"743c22ce541ebd5e\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/tx.js\":\"743c22ce541ebd5e\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/typedBlockQuery.js\":\"9a82cba1f43f3ca5\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/user.js\":\"a240a3fa9060c402\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/valuePresetCore.js\":\"b6ff5023174cce12\",\"/knowledge-medium/pr-preview/pr-1935/src/data/api/valuePresets.js\":\"bb518f5dbdc1a861\",\"/knowledge-medium/pr-preview/pr-1935/src/data/attachmentCleanerIOVerb.js\":\"d22572090f67a29f\",\"/knowledge-medium/pr-preview/pr-1935/src/data/block.js\":\"e01b147c629e2821\",\"/knowledge-medium/pr-preview/pr-1935/src/data/blockCache.js\":\"117149dff1c78a31\",\"/knowledge-medium/pr-preview/pr-1935/src/data/blockId.js\":\"e9a1b8d06c91219e\",\"/knowledge-medium/pr-preview/pr-1935/src/data/blockLiveness.js\":\"12c83bfe57290423\",\"/knowledge-medium/pr-preview/pr-1935/src/data/blockMerge.js\":\"6bca9912728e100c\",\"/knowledge-medium/pr-preview/pr-1935/src/data/blockSchema.js\":\"eeff841395ab1fc6\",\"/knowledge-medium/pr-preview/pr-1935/src/data/blockTypeLookup.js\":\"9e6d05a4a1174862\",\"/knowledge-medium/pr-preview/pr-1935/src/data/blockTypes.js\":\"e4076d2b7de888af\",\"/knowledge-medium/pr-preview/pr-1935/src/data/childrenView.js\":\"5e27d78d2918dbd4\",\"/knowledge-medium/pr-preview/pr-1935/src/data/clientContext.js\":\"f2503210699c7c1f\",\"/knowledge-medium/pr-preview/pr-1935/src/data/dbFileSiblings.js\":\"2b9f8422e0b17949\",\"/knowledge-medium/pr-preview/pr-1935/src/data/definitionSeeds.js\":\"0b0b6c114a8e8245\",\"/knowledge-medium/pr-preview/pr-1935/src/data/derivedIds.js\":\"2f323bb85fd06773\",\"/knowledge-medium/pr-preview/pr-1935/src/data/drawnSubtree.js\":\"7cfede9368f39ef3\",\"/knowledge-medium/pr-preview/pr-1935/src/data/facetBridge.js\":\"abcfcb855bea37b0\",\"/knowledge-medium/pr-preview/pr-1935/src/data/facets.js\":\"5a407057a6910ed2\",\"/knowledge-medium/pr-preview/pr-1935/src/data/globalState.js\":\"f6205fab760e1462\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/aliasClaimRederiveProcessor.js\":\"86bea41ad1540c33\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/ancestorBatch.js\":\"8c3686180a1e9ab1\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/blockTypeTypeifyProcessor.js\":\"49a4a5d12fc08d38\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/clientSchema.js\":\"ea713740fa6494d4\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/commitPipeline.js\":\"6089e9ad00ce9df9\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/devAssertions.js\":\"5887bcdcc69f44ca\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/firstSync.js\":\"ae4597a41b0cee43\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/freshInitialLoad.js\":\"87db2fa38034ccc9\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/graphBackfillClaim.js\":\"1187967386369157\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/handleStore.js\":\"ece34d55e561029c\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/idleMarkerJobs.js\":\"cf5c0d21329f334c\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/initialDownload.js\":\"5ae3cad6c7f19185\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/initializeClientDatabase.js\":\"5fd91c975edb7fb3\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/jsonCanonical.js\":\"d8dd7f8873fda82a\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/kernelInvalidation.js\":\"69ca01a95d1fec1e\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/kernelProcessors.js\":\"5629e1002ec5c492\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/kernelQueries.js\":\"652d2698dce70122\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/mergeTypeMembershipProcessor.js\":\"5826396ba744190d\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/normalizeReferencesProcessor.js\":\"12032aabcaf18589\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/poolInstrumentation.js\":\"85eae7b88528a1cb\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/processorRunner.js\":\"436c197ff9ca8118\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/propertyCellBackfill.js\":\"519f6620542f5012\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/propertyChildMint.js\":\"14dcfc15f5c78054\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/propertyChildrenProcessor.js\":\"b9b7b07c23d9a5e7\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/propertyDefinitionChangeProcessor.js\":\"7e142a063d948f92\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/propertyDefinitionSynthesis.js\":\"aca28960bdefbb21\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/propertyKeyScan.js\":\"52b92c2f31792076\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/propertySchemaResolution.js\":\"8976d6076b7c65f4\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/propertyValueEdits.js\":\"277e99f0774183d2\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/raiseProtocol.js\":\"359e63192658bacd\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/readBatch.js\":\"5dffe72d38a0b3f4\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/refProjection.js\":\"6e038d7e63a7160a\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/referenceTargetLookups.js\":\"630e799c95eb6809\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/referenceTargetProcessor.js\":\"e4e775e237ba299c\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/replayMerge.js\":\"7c282205dc1110b3\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/sqlBinds.js\":\"c8665d71f0c87096\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"20ecdf43a355e3fc\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/syncObserver/arrivalProcessors.js\":\"1f21e259f403dc37\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/syncObserver/invalidate.js\":\"65f716c9587827dd\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/syncObserver/materialize.js\":\"fee288bdd54f961a\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/syncObserver/observer.js\":\"8a1aee991cdc3533\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/syncObserver/reconcile.js\":\"e68a69e40ad694d6\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/timingMetrics.js\":\"cc915a52049b996a\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/treeQueries.js\":\"6f2b0aa1cb2996b3\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/txEngine.js\":\"956581fb98c716e7\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/txSnapshots.js\":\"ff58bfc36f7ee8d7\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/typedBlockQuery.js\":\"c0fe73f3da1f77ed\",\"/knowledge-medium/pr-preview/pr-1935/src/data/internals/undoManager.js\":\"b54a73715b8c50f4\",\"/knowledge-medium/pr-preview/pr-1935/src/data/invalidation.js\":\"af3278d80a0e7c8d\",\"/knowledge-medium/pr-preview/pr-1935/src/data/kernelDataExtension.js\":\"a01ca6d76e36283f\",\"/knowledge-medium/pr-preview/pr-1935/src/data/kernelPage.js\":\"29c00146cc7cb519\",\"/knowledge-medium/pr-preview/pr-1935/src/data/kernelValuePresetCores.js\":\"33a27b52179f6c5c\",\"/knowledge-medium/pr-preview/pr-1935/src/data/localDbCorruptionSignal.js\":\"55b5d2b0fe5a3868\",\"/knowledge-medium/pr-preview/pr-1935/src/data/localDbStorage.js\":\"ba7a6080d43f08ac\",\"/knowledge-medium/pr-preview/pr-1935/src/data/localDbVfs.js\":\"aa52757a36652b52\",\"/knowledge-medium/pr-preview/pr-1935/src/data/localSchema.js\":\"ec6f80eb9bbd318f\",\"/knowledge-medium/pr-preview/pr-1935/src/data/maintenance.js\":\"ab32caea1bd24417\",\"/knowledge-medium/pr-preview/pr-1935/src/data/mergeProperties.js\":\"e8f4db53f0c5853b\",\"/knowledge-medium/pr-preview/pr-1935/src/data/metricsConsoleHook.js\":\"0850a716bb600105\",\"/knowledge-medium/pr-preview/pr-1935/src/data/migrationsPage.js\":\"5794015cf919c3af\",\"/knowledge-medium/pr-preview/pr-1935/src/data/mutators.js\":\"85976f2866896b4b\",\"/knowledge-medium/pr-preview/pr-1935/src/data/orderKey.js\":\"929597c16d7572d8\",\"/knowledge-medium/pr-preview/pr-1935/src/data/orderKeyPlacement.js\":\"921bba1fd8ed695c\",\"/knowledge-medium/pr-preview/pr-1935/src/data/outlineSurface.js\":\"80d6599502a7b008\",\"/knowledge-medium/pr-preview/pr-1935/src/data/pendingEditorContent.js\":\"56b13d1199c08a28\",\"/knowledge-medium/pr-preview/pr-1935/src/data/pendingUploadsSql.js\":\"c04f13e5cb5c4897\",\"/knowledge-medium/pr-preview/pr-1935/src/data/pluginStateExtensions.js\":\"3a3740b2b18a6bc4\",\"/knowledge-medium/pr-preview/pr-1935/src/data/powerSyncLogger.js\":\"17bf3dc73559d1e4\",\"/knowledge-medium/pr-preview/pr-1935/src/data/projectorRuntime.js\":\"c3446e9481731023\",\"/knowledge-medium/pr-preview/pr-1935/src/data/properties.js\":\"ebc9adf647533d7f\",\"/knowledge-medium/pr-preview/pr-1935/src/data/propertiesPage.js\":\"6dc3faa1791cd35c\",\"/knowledge-medium/pr-preview/pr-1935/src/data/propertyChildren.js\":\"7cdca888f7d41b15\",\"/knowledge-medium/pr-preview/pr-1935/src/data/propertyDefinitionFanout.js\":\"f4f4de5364673609\",\"/knowledge-medium/pr-preview/pr-1935/src/data/propertyDefinitionMetadata.js\":\"ccbbca6ad036f65f\",\"/knowledge-medium/pr-preview/pr-1935/src/data/propertyDefinitionRegistry.js\":\"f7d61278d93d3640\",\"/knowledge-medium/pr-preview/pr-1935/src/data/propertyDisplayMode.js\":\"da1781c081b9381a\",\"/knowledge-medium/pr-preview/pr-1935/src/data/propertyRowCreation.js\":\"b6202d7352c567ae\",\"/knowledge-medium/pr-preview/pr-1935/src/data/propertySchemaCreation.js\":\"fd3b7a34f92a91ea\",\"/knowledge-medium/pr-preview/pr-1935/src/data/propertySeeds.js\":\"5a00fb20935369c5\",\"/knowledge-medium/pr-preview/pr-1935/src/data/recentsPage.js\":\"aa5645db5065e612\",\"/knowledge-medium/pr-preview/pr-1935/src/data/refTargetComparableProperty.js\":\"743a2183dd0ef8ed\",\"/knowledge-medium/pr-preview/pr-1935/src/data/referenceBlock.js\":\"7a22acf017f30071\",\"/knowledge-medium/pr-preview/pr-1935/src/data/rejectedUploads.js\":\"33d0aeefbeb0f9af\",\"/knowledge-medium/pr-preview/pr-1935/src/data/releasePowerSyncConnection.js\":\"b15475de6cae2b2c\",\"/knowledge-medium/pr-preview/pr-1935/src/data/repo.js\":\"9a9c82b1cdeea0aa\",\"/knowledge-medium/pr-preview/pr-1935/src/data/repoProvider.js\":\"ae9a13ba944c3b15\",\"/knowledge-medium/pr-preview/pr-1935/src/data/rowProperty.js\":\"2150e428e8676f92\",\"/knowledge-medium/pr-preview/pr-1935/src/data/searchFilter.js\":\"bc58211c999f1827\",\"/knowledge-medium/pr-preview/pr-1935/src/data/seedIdentityLedger.js\":\"438962bf45a6defa\",\"/knowledge-medium/pr-preview/pr-1935/src/data/stateBlocks.js\":\"3e8d31243db8bb0d\",\"/knowledge-medium/pr-preview/pr-1935/src/data/structuralEditPolicy.js\":\"ddd73394e25f5f78\",\"/knowledge-medium/pr-preview/pr-1935/src/data/structuralInsert.js\":\"1e2d9c0c6003249c\",\"/knowledge-medium/pr-preview/pr-1935/src/data/subtreeDelete.js\":\"af9fab68f3312e7d\",\"/knowledge-medium/pr-preview/pr-1935/src/data/syncStreamLock.js\":\"05c007a2a4e7aeb2\",\"/knowledge-medium/pr-preview/pr-1935/src/data/syncedTableSqlRecognizer.js\":\"3122ffa379156352\",\"/knowledge-medium/pr-preview/pr-1935/src/data/syncedTableWriteGuard.js\":\"0ce72c4c156d929c\",\"/knowledge-medium/pr-preview/pr-1935/src/data/targets.js\":\"129399dc1e844d62\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typeColors.js\":\"79664e7ee616da99\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typeDefinitionMetadata.js\":\"3f6deadde85c910a\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typeDefinitionRegistry.js\":\"78cbc091e4df7e24\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typeExtraction.js\":\"82947c98fd77f702\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typeInitialValues.js\":\"c136992c294cd2ab\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typePropertyGroups.js\":\"7faa3a02dfb21688\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typeSeeds.js\":\"99625c0d8e819176\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typeTagger.js\":\"d70f81b68ac18c81\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typedRecords.js\":\"201302654e0ebd2c\",\"/knowledge-medium/pr-preview/pr-1935/src/data/typesPage.js\":\"9abcb129fb5d7c87\",\"/knowledge-medium/pr-preview/pr-1935/src/data/userPrefs.js\":\"f5544685cd9d7647\",\"/knowledge-medium/pr-preview/pr-1935/src/data/userSchemasService.js\":\"9138c7a837e98f70\",\"/knowledge-medium/pr-preview/pr-1935/src/data/userTypesService.js\":\"b8f9653a1f3acb99\",\"/knowledge-medium/pr-preview/pr-1935/src/data/valuePresetRegistry.js\":\"40d856d758a87685\",\"/knowledge-medium/pr-preview/pr-1935/src/data/visibleChildren.js\":\"015b186c32799c25\",\"/knowledge-medium/pr-preview/pr-1935/src/data/workspaceConversion.js\":\"da281c3be2ec74a0\",\"/knowledge-medium/pr-preview/pr-1935/src/data/workspaceFirstSync.js\":\"8b54079cd57bb6cd\",\"/knowledge-medium/pr-preview/pr-1935/src/data/workspaceIdNamespace.js\":\"c7ed83dd47d5bd88\",\"/knowledge-medium/pr-preview/pr-1935/src/data/workspaceSchema.js\":\"a963643c5079202a\",\"/knowledge-medium/pr-preview/pr-1935/src/data/workspaces.js\":\"561da38dde1d1f36\",\"/knowledge-medium/pr-preview/pr-1935/src/data/writeAheadLog.js\":\"26664cdf6177138d\",\"/knowledge-medium/pr-preview/pr-1935/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/BlockPasteShellDecorator.js\":\"548955494684054f\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/atTrigger.js\":\"c8834876dfde8071\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/autocomplete.js\":\"87a29b91fb83b004\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/codeMirrorExtensions.js\":\"35758b49f0f568ab\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/contentFlush.js\":\"ec6fdeaf969c9485\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/defaultInteractions.js\":\"08404a159441bb23\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/editSettleSignal.js\":\"0373072467684631\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/insertImage.js\":\"98b43b7248ffce62\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/referenceCompletionRange.js\":\"0e0be86b3af260ad\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/referenceTargetTypes.js\":\"8f88e851e600005d\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/syntaxContext.js\":\"785f2c6e59f32e1b\",\"/knowledge-medium/pr-preview/pr-1935/src/editor/triggerMatch.js\":\"4941e1bca6a292ab\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/AppRuntimeProvider.js\":\"c020e920ff4fc110\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/BlockFocusShellDecorator.js\":\"6c0496ef69d520fd\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/ExtensionRenderBoundary.js\":\"65539e4f0f748ce4\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/PanelContentRecovery.js\":\"cbffaf2db1adbc1e\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/apiCatalog.js\":\"e8fedac583a379db\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/appRuntimeController.js\":\"8a83b4a2ead5f9a5\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/approveExtensionHere.js\":\"ba9d0f98041baa48\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/armedCutAppMount.js\":\"e459fcec58156489\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/batchableKeyedStore.js\":\"06aee7d164261cc5\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/blockInteraction.js\":\"fb0c2180a1dbd8f4\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/blockSelectionAction.js\":\"8c26d0abd70b7446\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/buildApprovalRecord.js\":\"9d4aa1f835e419b5\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/compileExtensionModule.js\":\"599525439732f532\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/compiledModuleCache.js\":\"57d9540cffe5e354\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/continuousGestures.js\":\"debd0f48ab8499d7\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/core.js\":\"1b886ce938c5a06f\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/defaultRenderers.js\":\"242963fbe622cefa\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/definitionFanoutAppMount.js\":\"2ee46fb2634db05e\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/dialogAppMount.js\":\"f7af1f8820a01b62\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/dynamicExtensionSeeds.js\":\"0501000572e94029\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/dynamicExtensions.js\":\"444962824e8b0d88\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/exampleExtensions.js\":\"7e418867478a0914\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/extensionApprovalStatus.js\":\"a68e4c38e666bc30\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/extensionImportPolicy.js\":\"ffdae7d113abcd53\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/extensionLoadErrorToast.js\":\"a195159ee2bc7b51\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/extensionLoadErrors.js\":\"9a43e3ce30ab82c1\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/extensionLookup.js\":\"3151f8cb8d6cf037\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/extensionToggles.js\":\"53c2ae7b728e596d\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/extensionUtilitiesCss.js\":\"d6024dfdf37a8b7a\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/kernelPageDeletionGuard.js\":\"70d7d0c0db560f5b\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/liveRuntime.js\":\"9bb5bfe61ff64f0d\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/normalizeExtensionSource.js\":\"a93e8c0eba54c024\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/openExtensionsSettings.js\":\"8f7da7df665f33d0\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/overridesCache.js\":\"1942f626e5ae793a\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/pluginIds.js\":\"d0470e011c8b2b6b\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/processorRejectionToast.js\":\"e7efe9a90398d03a\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/runtimeActions.js\":\"2615633f17a92d3c\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/runtimeContext.js\":\"6b193c6c8657f833\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/staticAppExtensions.js\":\"78ee62644fee3a39\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/staticDataExtensions.js\":\"a507ddafcb909872\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/toastAppMount.js\":\"5a2aa5752e4d77a8\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/transpileExtension.js\":\"e31058f1d9d52dd3\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/useOverrides.js\":\"44236c7357c2892d\",\"/knowledge-medium/pr-preview/pr-1935/src/extensions/useShortcutSurfaceActivations.js\":\"cd030fa4e8506ba8\",\"/knowledge-medium/pr-preview/pr-1935/src/facets/discoverToggleTree.js\":\"09f10d999d58df45\",\"/knowledge-medium/pr-preview/pr-1935/src/facets/facet.js\":\"73e41d8ac92fb4a1\",\"/knowledge-medium/pr-preview/pr-1935/src/facets/resolveAppRuntime.js\":\"2d6a5debd8ce5c4b\",\"/knowledge-medium/pr-preview/pr-1935/src/facets/runtimeEvents.js\":\"1564b9e5dd88f084\",\"/knowledge-medium/pr-preview/pr-1935/src/facets/togglable.js\":\"b9e671829411bac2\",\"/knowledge-medium/pr-preview/pr-1935/src/facets/variantFacet.js\":\"c7d91f08f86292b4\",\"/knowledge-medium/pr-preview/pr-1935/src/facets/verbFacet.js\":\"79510f0d7f5cc8bc\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/block.js\":\"b40ae7983f4187bd\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/focusedChild.js\":\"6912bdeeaa6a395a\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/propertySchemas.js\":\"8467dc7ff7037801\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/typeRegistry.js\":\"abb206382085bcca\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useAncestorCrumbs.js\":\"4e5f4023d44a894a\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useAutocompleteListbox.js\":\"37f033b52a94fa8c\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useDebouncedSearch.js\":\"54cbbc1b65d820d8\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useDebouncedValue.js\":\"d48b702235d4c122\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useFacetValue.js\":\"2ba83e4ebcac6281\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useIsFocalRender.js\":\"e6f5e914135f20b3\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useIsReadOnly.js\":\"85b000e24839108f\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useMaterializeBacklog.js\":\"4dd175798e52b0c7\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useMinuteClock.js\":\"fd0dcffacdb9e9a9\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/usePanelLayoutProjection.js\":\"a1b9806880d93a47\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/usePendingInvitations.js\":\"7708ff82d3d7bf7a\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useRendererRegistry.js\":\"fa871a497add5f31\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useRetainedFieldRows.js\":\"e4781a2c739f7375\",\"/knowledge-medium/pr-preview/pr-1935/src/hooks/useWorkspaces.js\":\"e3d909befb12a7c7\",\"/knowledge-medium/pr-preview/pr-1935/src/lib/utils.js\":\"b9a278d329d2b48f\",\"/knowledge-medium/pr-preview/pr-1935/src/main.js\":\"3f98e2cee5b6ef11\",\"/knowledge-medium/pr-preview/pr-1935/src/markdown/MarkdownImage.js\":\"40b41102c72b20f8\",\"/knowledge-medium/pr-preview/pr-1935/src/markdown/blockSeparators.js\":\"b0bdd3ae92d8b643\",\"/knowledge-medium/pr-preview/pr-1935/src/markdown/context.js\":\"17ebf73ead000037\",\"/knowledge-medium/pr-preview/pr-1935/src/markdown/defaultMarkdownExtension.js\":\"9021280f2d34f5ac\",\"/knowledge-medium/pr-preview/pr-1935/src/markdown/extensions.js\":\"dde3fef538994754\",\"/knowledge-medium/pr-preview/pr-1935/src/markdown/renderMarkdownHtml.js\":\"aeeb8d4f0c6775fc\",\"/knowledge-medium/pr-preview/pr-1935/src/minimal-editor.js\":\"084291aa830c0fb6\",\"/knowledge-medium/pr-preview/pr-1935/src/paste/armedCut.js\":\"563256c3a6b5a5f0\",\"/knowledge-medium/pr-preview/pr-1935/src/paste/captureMediaVerb.js\":\"0e3831e6c52e4ace\",\"/knowledge-medium/pr-preview/pr-1935/src/paste/clipboard.js\":\"25a72474da10edec\",\"/knowledge-medium/pr-preview/pr-1935/src/paste/decision.js\":\"19f82d92f06f9f47\",\"/knowledge-medium/pr-preview/pr-1935/src/paste/operations.js\":\"af26c5c03d08c0de\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/account-header/AccountHeaderItem.js\":\"2c99cff906be09d1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/account-header/index.js\":\"dba31abe59ba3141\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"5c11b13961b37667\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/askAgent.js\":\"d13be1f99c7588e0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/askedStore.js\":\"ab0c910613de6712\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"674a843d5e0c84b8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/chipState.js\":\"b9e5baa7f2491c6f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/dataExtension.js\":\"b8def5700d60d5e1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/index.js\":\"11af84686015c1d8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"b83d70954c81ac5a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/retryAgent.js\":\"686d88efa06a6319\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-dispatch-companion/schema.js\":\"b1bd81f1aab34373\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/AgentTokensDialog.js\":\"4e81815f89788dc0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/BridgePairingDialog.js\":\"016e53fe73ab7b65\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/addMedia.js\":\"cfa2b84cc5291ef1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/backlinks.js\":\"6f4009f6f21ecb86\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/block.js\":\"1e5389480a4d2c95\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/context.js\":\"dcf6080057907d39\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/displayIds.js\":\"3e628cb66d2ba8f3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/index.js\":\"5b6593a04644a771\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/outline.js\":\"e44f86976069f110\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/properties.js\":\"8962b94af62438b1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/refs.js\":\"2ebe40f90734da9a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"e2091743dce78868\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/search.js\":\"7eb099431e4f5e8c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/shared.js\":\"a8f71c3136ef5e79\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"a5cd137120c58b64\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentViews/text.js\":\"cfe7c0782cd3246c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/agentWrites.js\":\"d50e877e9f94d07c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/authoringCatalog.js\":\"9585e876e1f40421\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/blockRefTargets.js\":\"2cc48fe32cce2663\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/bridge.js\":\"f2afb5ae21fc9be4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/bridgeLoop.js\":\"d1974085f6f2b261\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/changeHistory.js\":\"796310ef8e38b332\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/commands.js\":\"2e4ed3c4db88ac8a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/commentsCommands.js\":\"de37e41f6ed07a1c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/dataExtension.js\":\"b317f86388822c3e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/dataModelGuide.js\":\"ffe53a617a471e42\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/dayPropertyInputs.js\":\"5bbbcde9a80351b1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/describeRuntime.js\":\"65ea78bd6877b90a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/extensionLint.js\":\"6e56169db118f7f9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/grainAudit.js\":\"2309d1e4ff0e221c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/healthCommand.js\":\"09f0c581d30666d1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/index.js\":\"894b142e91c8e25c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/presetIdentity.js\":\"3e0bfec6dbb91e5e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"ac08b248b003eaff\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/readMedia.js\":\"ec5ae55927fd77c9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/schema.js\":\"53838fc1eb70c8ee\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/serialization.js\":\"ebee2d5b7a9eadae\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/targets.js\":\"dc29c63fbaaf669e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/tokens.js\":\"c79fab763eaaad67\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/watchEvents.js\":\"264d137589c28a9e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/workspaceGuard.js\":\"fe527aed2056d371\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/agent-runtime/writeCommands.js\":\"31432c37f251b77f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/alias/AliasCollisionToast.js\":\"2b9e6ebf61f0f61f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/alias/DuplicateNameBanner.js\":\"ddd21b72b9e1641a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/alias/collisionMerge.js\":\"c6a2667e7f6b3cfe\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/alias/dataExtension.js\":\"6a1d9f43560e6359\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/alias/index.js\":\"330ab3d53323e7c0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/alias/mergeCollisionAction.js\":\"dc190d13d7da4737\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/alias/pageStyling.js\":\"4315e0af3cd42479\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/alias/rejectionToast.js\":\"ed23d7e7939748ca\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/alias/syncProcessor.js\":\"ddc88e682b571bc2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/actions.js\":\"16224ea31a7e96f2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/addComment.js\":\"b9c02a7e3a4e477e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/anchor.js\":\"2ebb55916327f9c0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/anchorState.js\":\"eec4713f239ab0b4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/commentLinks.js\":\"661ce86960bfe7f9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/commentTargetPicker.js\":\"c1c0e3a8424696cf\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/confirmThreadDeletion.js\":\"5269c72a36db4f46\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/container.js\":\"bee208a165ad4547\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/dataExtension.js\":\"0aa328a047d81cd4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/deleteComment.js\":\"38864bb9b816e4a3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/highlights.js\":\"854d693dca84545c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/index.js\":\"9a4f74742b3dec4a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/linkedCommentsPill.js\":\"7bb8a4746b1f27f2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/margin.js\":\"9cb1d8a0519bfebd\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/marginAnchorLinks.js\":\"3c41e84f52deb596\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/marginSchema.js\":\"dcb6f77a7a543eef\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/newComment.js\":\"d0d251755fa277b6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/placement.js\":\"14f330655db4fa3c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/queries.js\":\"721a30a70244cfba\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/quotePosition.js\":\"cbc467324903cbf0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/quotedIn.js\":\"df13bc7d4750e8a9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/quotedRange.js\":\"63be97afaeeee0e2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/rangeRefs.js\":\"3371bcfbb4bded2d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/readHighlights.js\":\"11d29394a46ef11f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/readSelection.js\":\"62b83b6a8e2d5577\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/readSelectionUi.js\":\"40510a9442af9a44\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/reanchor.js\":\"94f58ce12c18cf42\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/schema.js\":\"e07239cc350e469e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/scope.js\":\"b40698ec4e0766df\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/scopeThreads.js\":\"004a10c8561e5906\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/splitRetarget.js\":\"e9299f53752c43c4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/suggestionCard.js\":\"0e804a53a81ae281\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/suggestions.js\":\"24e57087483d0869\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/summaries.js\":\"54ff4f2be65798fe\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/summaryBatch.js\":\"5dfab9d4814ad8d4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/surface.js\":\"94e89ba038151d17\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/threadNavigation.js\":\"1cca636fac45fdcc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/threads.js\":\"f237209bdeff7159\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/ui.js\":\"ee5882499a353d2f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/annotations/uiStore.js\":\"621290c707fc834c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/app-intents/appIntents.js\":\"978a3bc43f6a7cec\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/app-intents/index.js\":\"00a19815a8871408\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/app-update-prompt/index.js\":\"ddb44ee8fb6e3d9a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/app-update-prompt/status.js\":\"2d65a399a2b2eeb4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"95e14b044fdf0c26\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/MediaBlockRenderer.js\":\"0a4edbe1057c953b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/MediaDownLaneReplicator.js\":\"17bd3f79baea7249\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/MediaUploadReconciler.js\":\"ed81907de89ebc24\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/assetDownLane.js\":\"b38827d3ad2ecce7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/assetResolver.js\":\"779ac55dff6b6c07\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/assetUpload.js\":\"aa59d38fa64b6f8e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/attachmentCleanerIO.js\":\"43248775e7f3a829\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/audit/supabaseAuditIO.js\":\"b12795f103444a42\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/blobStore.js\":\"dfb358b177cc7a4c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/browserMedia.js\":\"28c0263d586a8db9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/byteStore.js\":\"199a1eb8a3a19bfb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/cleanerIO.js\":\"7fe6693ebca8e592\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/cleanupAttachments.js\":\"dd222c94eb0ccb05\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/dataExtension.js\":\"e286f8906faa0e4f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/downLane.js\":\"a71b2dc3c09322ca\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/index.js\":\"2727f9f4918c85c0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/insertImageContribution.js\":\"31ebd6503aa3e6f5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/laneArming.js\":\"57df699852e818c9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/laneLock.js\":\"3fb02d8d5a4424a1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/mediaBlock.js\":\"a358cd65fd01f026\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/mediaCapture.js\":\"ae01afa9846ccdcb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/mediaLanes.js\":\"35a4b308e0aa6c70\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/mediaViewers.js\":\"60e4ae9eb7da2213\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/mediaViewersFacet.js\":\"a19729fd69e84260\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/pasteCapture.js\":\"d1e605582b0a189d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/resolver.js\":\"7d791956df07231b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/retryUploadsAction.js\":\"3199d6774b5bc91e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/storagePaths.js\":\"3fe7cdb174be4577\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/uploadDrain.js\":\"6b4d381ec193715f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/uploadLaneStatus.js\":\"61b53c67e1cafac0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/uploadReconcile.js\":\"71fc1dd32b09e41c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/uploadRecovery.js\":\"e51c5d07d8e6b9f1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/uploadStore.js\":\"6c12e21f009af741\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/attachments/useAssetObjectUrl.js\":\"ac1dae5d364759f1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"39d5409ff02b3d44\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks-view/BacklinksViewSection.js\":\"1a4bd50de309b07c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks-view/facet.js\":\"c97a058bb63321bc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks-view/index.js\":\"b308e012a21dde9e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks-view/prop.js\":\"86796865bfde7f96\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/BacklinkFilters.js\":\"1f1546e18062f057\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"d83ef32ab3cac475\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/BlockEntry.js\":\"acb11a4118af43bc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/LinkedReferences.js\":\"3052468b75924342\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"44ec4344b23c3c95\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/dailyNoteDefaults.js\":\"7b38cb0e30e226b9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/dataExtension.js\":\"a6ee02478241b6fa\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/edgeExclusions.js\":\"9898b5fce35a675b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/filterProperty.js\":\"f7e3dd907f4fbb82\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/index.js\":\"805f5b2ea23ed183\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"1f1d1325fd315bc6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/inline-counts/applies.js\":\"9b6061c55bf16ad6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/inline-counts/countQuery.js\":\"86b94dd926793dc5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/inline-counts/expansionStore.js\":\"77f4153922faa476\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/inline-counts/index.js\":\"94c8c441a005a5d0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"0fa9ccc0115dea09\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/presentationInvalidation.js\":\"fa958689c2b16511\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/propertyEditorOverride.js\":\"7354fa7169864d77\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/propertyFilter.js\":\"3e28344703dc6c4d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/query.js\":\"fb2fc843cccf814f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/resolveFilter.js\":\"f2bb24f0c1d4500a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/sourceBatch.js\":\"9a6a5eb90ef98d09\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/sources.js\":\"815dab358b480caf\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/useBacklinks.js\":\"5caf7bf9baf00caa\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"d18cebeda2d351ac\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/birthday/BirthdayCelebration.js\":\"eb128d09bbab10a8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/birthday/BirthdayOverlay.js\":\"d0b57ff2f433ea52\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/birthday/gate.js\":\"b1197f01e7566524\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/birthday/index.js\":\"44a26c321fac5110\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/birthday/wolfTheme.js\":\"75f641939c26de1f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-drag/BlockDragLayer.js\":\"7375013ff613af04\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-drag/dragController.js\":\"d730ef1c5330e819\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-drag/dropTarget.js\":\"945294fceff7eb95\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-drag/index.js\":\"b4565681215eb8fc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-drag/projection.js\":\"984642688efe2117\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-info/BlockMetaCard.js\":\"bf24a2fc56d4dd96\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-info/index.js\":\"3a68249b45e479fd\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-tagging/AddTagDialog.js\":\"986ea6ff92c467b4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"c71a9db0939a0b93\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-tagging/TagNameIssueHint.js\":\"43d5bcc1203b3050\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-tagging/addTagAction.js\":\"766e3f968d229a65\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-tagging/appendTag.js\":\"2f01e2a79e043c47\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-tagging/config.js\":\"54a664cf245edd36\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-tagging/dataExtension.js\":\"415446afeddcd5cf\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-tagging/index.js\":\"90f64c2f914083c5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/block-tagging/propertyEditorOverride.js\":\"bbe79a56af196b55\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/breadcrumbs/BreadcrumbList.js\":\"d1e7f372815d3df5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"2c44c8b397c7da9f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/breadcrumbs/Breadcrumbs.js\":\"e7a50034973ac58d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"4c64823460f175bb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"c9227c23801e5262\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/breadcrumbs/index.js\":\"394d51718db25ab3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"0fa355733b778ea4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/CharacterCountItem.js\":\"54d435c1fa12ff77\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/ProfilePropertyEditor.js\":\"3d9c88fd7c098e1f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/actions.js\":\"ecfdd087f37577b0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/blockType.js\":\"1e3b15fcbef91d44\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/charCount.js\":\"10bf8472a605f607\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/dataExtension.js\":\"efaa7b75ecb4bf1a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/index.js\":\"fb717aa64bd93cf7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/profiles.js\":\"4295e260afc7af74\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/properties.js\":\"63ae516032d2bad7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/subtree.js\":\"e956d607cae9eb5d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/character-counter/textCounts.js\":\"878b839c8acc67f5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/colemak-keybindings/index.js\":\"98f42224581c2605\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/command-palette/CommandPalette.js\":\"feedf1ce80013f58\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/command-palette/HeaderItem.js\":\"3314e33f6c5258c9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/command-palette/context.js\":\"254f6f0c92694a86\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/command-palette/index.js\":\"4befe2c5e62aca17\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/command-palette/selection.js\":\"a42987e2ee76f6c8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/command-palette/toggleStore.js\":\"105c83d63084c035\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/command-palette/useCommandPaletteActions.js\":\"d7fddb1462c21004\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/ContributorBadges.js\":\"ccc1d187c8649ffe\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/ProfilePicture.js\":\"e8bf113b7348bee0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/author.js\":\"7d6d22d2fe47522d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/codeMirrorExtensions.js\":\"39bb3e36d1689231\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/dataExtension.js\":\"4c0972c27ec4e7bd\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/index.js\":\"ee645fc99d8082d3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/mentionAutocomplete.js\":\"12387a44e0d9c586\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/processor.js\":\"8e3f01a49dd2bfc9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/profiles.js\":\"9c4ab92fbbedd9c1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/queries.js\":\"e17784905e041630\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/schema.js\":\"e2439a66b4b633e8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/contributors/useCommentAuthor.js\":\"b2ea1f6178a58aea\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"e2ce8326181466be\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/cursor-follows-scroll/followOrigin.js\":\"0af30d178ca3f16b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/cursor-follows-scroll/index.js\":\"c0896a8eb45ed7e9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"f598ce2af1beaec9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"c5bad657d0466a2c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/CalendarGrid.js\":\"2f9d5f3a5b9402a2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/DailyNotePicker.js\":\"1b6ba6021b81207b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"90153638eef74a93\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/DateNavDecorator.js\":\"ff51550bc681329b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/DateScrubOverlay.js\":\"2584dbd8165da9fb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/DayPropertyControl.js\":\"d93a0926b220cc59\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/DayValueReferenceControl.js\":\"0db403881cedfc0d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/HeaderItem.js\":\"9f1a650bdb729eca\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/ReschedulePicker.js\":\"d1ba0e7cc0cc279c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/SpreadDatesDialog.js\":\"397c817a1327092a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/actions.js\":\"562336fed531ba9b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/blockDateAdapter.js\":\"9567a8166c0499ce\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/calendar.js\":\"e8aa80aad6e7cf8b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/dailyNotes.js\":\"f27a71caac585608\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/dataExtension.js\":\"520b41e8edaf948b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/dateScrubActions.js\":\"34a9bb62118d7005\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/dateScrubGesture.js\":\"6813bd1cef9342bd\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/dateScrubGestureActions.js\":\"0e24d34f59a16e04\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/dateScrubRecognizer.js\":\"22f696aefc9cac97\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/dayProperty.js\":\"e78969b2bb2e9312\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"9106f93ef8390269\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/deletionGuard.js\":\"6a87f27b07e5d89e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/dueQuery.js\":\"c9e1956f578eb6dd\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/index.js\":\"75c94b867309f73e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/landing.js\":\"3c319be1b3868ee6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/localSchema.js\":\"14062a8e90a5cfdf\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/referenceDateAdapter.js\":\"975d0bc2a2f6fbd5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/rescheduleAction.js\":\"5bd70d5664882c3c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/schema.js\":\"8511abde883bdff3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/spreadBlockDates.js\":\"5bace4ff8130a2de\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/spreadDatesAction.js\":\"fb5ea54a488d235f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/today.js\":\"dfd8c525a88ba3b9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"728e13cc490152ff\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"04775234e3dd0dc3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/audit.js\":\"54cc5daf35d76cbc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/auditAction.js\":\"8facaabe7f6c8dae\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/auditRanges.js\":\"a9674fb04ec47b57\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/diagnosticsSource.js\":\"6d6bc60c28697209\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/divergenceScan.js\":\"426cedc82a57486b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/index.js\":\"7629cb6c5e3dd252\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/propertyChildrenChecks.js\":\"0441ace5c3f8851f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/referencesMirror.js\":\"b9161c64747c2537\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/rowJson.js\":\"0cd7196de284f1b9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/schedule.js\":\"e88cf9fec5c3edce\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/data-integrity/store.js\":\"084693667c2318db\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-maintenance/action.js\":\"5ac191d5e80be1fe\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-maintenance/index.js\":\"6cc3551db150d0d6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-maintenance/plugin.js\":\"2b0a72829e70a36f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"d5fc7ee750673df1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/actions.js\":\"c9b2734e5ed93628\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/changeMarker.js\":\"30be43178c0c3d35\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/diagnostics.js\":\"1b13e4a1134b4ff6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/fileSystemAccess.js\":\"8c2427d634b6d7a3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/filenames.js\":\"acfb6794fc7c4c42\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/index.js\":\"cbf3dc492014840c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/mirror.js\":\"002123bf4624b309\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/runLock.js\":\"428e12c22a7ee29f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/runtimeHealth.js\":\"ed394e3e5b824131\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/schedule.js\":\"6dba0c1b0fc0fbe9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/db-mirror/store.js\":\"514826ada2224357\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/default-themes/index.js\":\"44a874e210ac27d9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/default-themes/themes.js\":\"f76def08429dd1f1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/diagnostics/facet.js\":\"4591b16147ccf656\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/diagnostics/useDiagnostics.js\":\"453fd7256a91ce04\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extension-prompts/dismissals.js\":\"b4d3f028e21d2884\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extension-prompts/index.js\":\"6db9f57c6d440cae\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extension-prompts/status.js\":\"ef9222fd7431b8ad\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extension-prompts/store.js\":\"ff9a31f7ceb99408\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"5806b812196538d3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extensions-settings/ExtensionsSettings.js\":\"a53ca129717b9d90\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extensions-settings/actions.js\":\"a8f230134f1e31da\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extensions-settings/config.js\":\"92fe14573037ecfc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extensions-settings/dataExtension.js\":\"62b972a786a7253a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extensions-settings/effect.js\":\"aa6c8af54b530ce4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extensions-settings/index.js\":\"429ac0935a4accb7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extensions-settings/propertyEditorOverride.js\":\"76fe9fdc91f73841\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extensions-settings/useToggleTree.js\":\"fab0b7fe3eba22bb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extract-type/ExtractTypeDialog.js\":\"f0f8dd76d6fd5a73\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"7ece2d6345dbe16c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extract-type/PropertyShapePicker.js\":\"f7247536e42b6bd3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extract-type/action.js\":\"b7d6f6d893e1187d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/extract-type/index.js\":\"552918808bea3f1e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/find-replace/FindReplaceDialog.js\":\"860713a4e79ad466\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/find-replace/HeaderItem.js\":\"beefb351cab2111e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/find-replace/dataExtension.js\":\"0c0c884dc5c52abc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/find-replace/index.js\":\"6cff489a9369f455\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/find-replace/search.js\":\"90ddb8d3f367b384\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/find-replace/toggleStore.js\":\"7e1c6aaa4e2f307b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/LocationPropertyEditor.js\":\"5c853496c2677be0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/MapView.js\":\"d86233519a939bcc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/blockTypes.js\":\"7af19a5c1f825f47\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/codeMirrorExtensions.js\":\"04a30b4f5580f944\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/createOrFindPlace.js\":\"f1ab87ab0876af9a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/currentLocation.js\":\"8fd49ac90436bed3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/dataExtension.js\":\"161ea9635a9a32ca\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/geoContentDecorator.js\":\"52d2a0cf56dbcc4c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/googlePlacesClient.js\":\"061c1248c2930d15\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/index.js\":\"3f57d1ed2af58632\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/locationsPage.js\":\"b3d62c506f2d7e11\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/mapViewport.js\":\"181f0f7384590d35\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/pickCurrentLocation.js\":\"bedc7d17038f552b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/placeAutocomplete.js\":\"6aa4d2f58f7e981f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/placeNameCollision.js\":\"9d1d0ca8a4b34ee9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/properties.js\":\"5f19647bd50f00bd\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/propertyEditorOverrides.js\":\"c6b3fbfe6588307d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/query.js\":\"5ce5af9f7e76e525\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/geo/usePlaceSearch.js\":\"080d5b6e3a35eee7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"91fb76b3052f7421\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"95e29bbd5581c204\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"f77d6b7abaa93713\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/config.js\":\"a9bacba71739ce6d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/dataExtension.js\":\"6d202dce615c3d5d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/facet.js\":\"bca773bdd7f0fe87\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/grouping.js\":\"2724de63c853db95\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/index.js\":\"1565c4061b578835\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"1b3289755dda5157\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/query.js\":\"c0e49b61d436f627\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/resolveConfig.js\":\"6766c1bcada709d3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"8f14f5bee71a21f7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"cdbb430b26eec5cc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/HtmlDocumentContent.js\":\"f4b78ebbbc85f94e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/HtmlFrame.js\":\"ede46cfd30145ff5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/actions.js\":\"7de5afe044eba74c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/blockType.js\":\"5f8cdb35de2b03f9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/confirmRunScripts.js\":\"848987cef9ee57f7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/dataExtension.js\":\"c38f8b63649d3c81\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/frameAnnotations.js\":\"474395b5841b60f4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/frameDocument.js\":\"751781ae8954b47f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/frameTheme.js\":\"94cf2ccd00583789\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/index.js\":\"69f53bc925d8b8d7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/scriptConsent.js\":\"1f3df5ea9294ef14\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/sourceMap.js\":\"4626d1a1f4f5a962\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/html-document/useDocumentScripts.js\":\"e510c859d6c43a85\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/interaction-metrics/index.js\":\"b359a15bff211553\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/interaction-metrics/record.js\":\"e3d834059dca2d2a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/interaction-metrics/recordStore.js\":\"50599115172087a4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/interaction-metrics/responsiveness.js\":\"51bb8c16ce4cbbfb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/interaction-metrics/schedule.js\":\"c657ca60d58d1168\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/interaction-metrics/sessionContext.js\":\"a1b1653f712cdd67\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"0d0e2dce1dabc160\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"7f9d12f3003ac0c8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/actions.js\":\"f2ba654eab54658c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/config.js\":\"25c7bf825df0c003\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/dataExtension.js\":\"128e2c5714f7944c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/effect.js\":\"27b8df88495e7274\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/index.js\":\"d44233d12442fd42\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/keyCapture.js\":\"a312c4f5b53fcc36\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/overrideStore.js\":\"42989c8688de3fcc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"f1502e1b0a111832\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/left-sidebar/HeaderItem.js\":\"b7ce45518685543b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/left-sidebar/LeftSidebar.js\":\"2f5e45e532f89618\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/left-sidebar/actions.js\":\"ff2ff312cb751aaf\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/left-sidebar/facet.js\":\"7c119e34c934a594\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/left-sidebar/index.js\":\"4bde00cf50c5e797\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/left-sidebar/shortcuts.js\":\"a84858c4fd1743fb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/left-sidebar/toggleStore.js\":\"616be37ddc73f965\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/merge-blocks/MergePicker.js\":\"40a9bdbce655c8fa\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/merge-blocks/index.js\":\"27dcd7f8f515bbc4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/merge-blocks/mergeAction.js\":\"4940e161a2664489\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/merge-blocks/strategy.js\":\"b7070152c3281dad\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-bottom-nav/Button.js\":\"fd391554154bd5e0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"046bb4357e27e616\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-bottom-nav/defaultItems.js\":\"0cde8b0228934937\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-bottom-nav/facet.js\":\"da00007cdef3a6fb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-bottom-nav/index.js\":\"9ba4c66b2d08082b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"9f0c055321ab7212\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-keyboard-toolbar/actions.js\":\"c697ae634aececc9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"45b9201772239653\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-keyboard-toolbar/facet.js\":\"90753dfc336bc0f3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/mobile-keyboard-toolbar/index.js\":\"7e58b402198698fa\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/move-blocks/MoveDestinationPicker.js\":\"315344b22562b176\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/move-blocks/blockSubtreeMembership.js\":\"0be8682feb22f913\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/move-blocks/contextMenuItem.js\":\"cb1803bbf681f834\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/move-blocks/index.js\":\"89a9acab13515fdf\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/move-blocks/moveAction.js\":\"2114e6aea0c02433\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/move-blocks/moveBlocks.js\":\"344a69602dc80070\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/move-blocks/selectionAfterMove.js\":\"019794d57add6998\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/onboarding/TutorialBanner.js\":\"6234f2d3f5e7b17e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/onboarding/action.js\":\"c8e5b3a609bf8e2c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/onboarding/bannerDismissal.js\":\"6fbc35d51669987d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/onboarding/documents/cheatSheet.js\":\"24c9d3635d77d204\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/onboarding/index.js\":\"35e24d38fd3ab22d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/onboarding/keys.js\":\"15c67662f77445b9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/onboarding/landing.js\":\"94eb3296e6ca8566\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/onboarding/outline.js\":\"432d2651a3eb86fd\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/onboarding/seed.js\":\"6cae3d16fd284bbb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/PerfTrendDialog.js\":\"89447ccc01f3f0e3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/analyze.js\":\"212b1b9fabbec2d1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/diagnosticsSource.js\":\"54c49dc94bab1910\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/index.js\":\"8ca2a399ffd74f50\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/load.js\":\"07eb331a4e3772f3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/monitorRun.js\":\"7205d66582e12fa4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/schedule.js\":\"70213ba7e33cf787\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/series.js\":\"c966d7bd65072fb5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/store.js\":\"a5558c8ce189e333\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/trendAction.js\":\"e920afc4d13c40db\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/perf-monitor/verdict.js\":\"380be35262e6c53c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/plain-outliner/clickToEditAction.js\":\"d878155d2eae07c1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/plain-outliner/index.js\":\"ee73c0eaf5588134\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/plain-outliner/interactions.js\":\"7305f97077ef1207\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"e654c4a68332ad67\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/properties-migration/MigrationGate.js\":\"d96fdade85349dc8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/properties-migration/MigrationGateDialog.js\":\"1a35996e65c82130\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/properties-migration/action.js\":\"0e171cc253ead075\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/properties-migration/index.js\":\"0720f08983c7ee9f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/properties-migration/localRunMessage.js\":\"94b2dc1b0ed6b7bc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/properties-migration/plugin.js\":\"768046fb772ee63c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/properties-migration/progressReport.js\":\"8ba9f3967e0b4fb5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/properties-migration/sweepProgress.js\":\"48eeca66d7b75c8b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/property-rows/FieldRowRenderer.js\":\"261978c55a5fd10d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/property-rows/ValueRowRenderer.js\":\"a1e8fcfc4ff476cc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/property-rows/actions.js\":\"281a936cb46e7138\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/property-rows/autocomplete.js\":\"7d26f7b6da9b01ae\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/property-rows/fieldRow.js\":\"1c45d3782ea94359\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/property-rows/index.js\":\"9c8cd3c5b51476d0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/property-rows/referenceWarning.js\":\"cfff1c0d60ae1ba9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/property-rows/valueAutocomplete.js\":\"b4a409a232467f41\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/property-rows/valueSchema.js\":\"5171ac7ac52137b5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/quick-find/HeaderItem.js\":\"cf629b3d1977c32c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/quick-find/QuickFind.js\":\"c7d5f6085e33e17b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/quick-find/index.js\":\"a85e5bda6d7db3d4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/quick-find/recents.js\":\"e2ef5ce3944060a2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/quick-find/resultItems.js\":\"d036383068028422\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/quick-find/selection.js\":\"a35fd8f8a88662ea\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/quick-find/toggleStore.js\":\"34373499d27dad63\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/recents/HeaderItem.js\":\"1b312931a07d1a3d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/recents/RecentsPageBlockRenderer.js\":\"fe034b953395f054\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/recents/grouping.js\":\"e093568e4bf4d328\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/recents/index.js\":\"8093191109cc047a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/recents/target.js\":\"277fe09280fe79cd\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/codeMirrorExtensions.js\":\"96983b5c66756ebb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/contentPrefill.js\":\"8b4b577fbd1de1c3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/dataExtension.js\":\"7479dff6e501d8cd\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/index.js\":\"a70b8652eb5b885f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"11f85936726e7d33\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/invalidation.js\":\"d748bdbbea1f24e0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/localSchema.js\":\"59bba14bee6d36ce\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/markdown/blockrefs/index.js\":\"96e278ca2a52d5db\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"c3f3fbc9ebba32d0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/markdown/index.js\":\"bb9c92d05684179e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/markdown/referenceNode.js\":\"298b8535d2682c64\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/markdown/remark-reference-occurrences.js\":\"a70dfd14c5df687a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"491c887e3e6ab482\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/markdown/wikilinks/index.js\":\"bfc92bdb286be72a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"ba604b8dd618f2e1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"db06ae504c58278b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/mergeRetargetProcessor.js\":\"23b248c2f9161e36\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/parseFence.js\":\"93e71d9276624a83\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/referenceParser.js\":\"ba14401fb710f66a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/referenceProjection.js\":\"131d98e6ddfe8920\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/referencesProcessor.js\":\"4e78641982e0a4d1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/renameProcessor.js\":\"864b3fd690bcfa49\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/references/spanReplacement.js\":\"263b133d58139a8c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/rich-paste/htmlToOutline.js\":\"f9e2932119b14ed3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/rich-paste/index.js\":\"d0a0bae8d8cd1584\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/rich-paste/normalizeClipboardDom.js\":\"d5fd1ecb1280c6bb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/rich-paste/pasteDecision.js\":\"44a0f901455ef013\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/action.js\":\"d4ac0aba62b23aae\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/blockIds.js\":\"0adc26648d7faf6e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/content.js\":\"03b2dfc64f8926a5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/effect.js\":\"4390433b848413f0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/ids.js\":\"ed80bb4fb55fa117\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/import.js\":\"c6823419a357cc7e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/index.js\":\"44a0091d1ca2a979\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/plan.js\":\"a04cb1da2b966d7a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/plugin.js\":\"14a88e7f3d5ad02b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/promotion.js\":\"f0561373d9e6d272\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/properties.js\":\"8c8cf7d8dad6f321\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/references.js\":\"89cf50fdc36259b2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/report.js\":\"1d380502afe0c546\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/roamMemo.js\":\"1b79171e4e042ec6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/runtime.js\":\"7154a1713390f29c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/schemaReconciliation.js\":\"739e65d007193b42\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/srsMarkers.js\":\"2ca33ece48402f3c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/todo.js\":\"4841e94d27ee1f15\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/typeCandidates.js\":\"db0768cefe4fbda9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/roam-import/types.js\":\"b543d9a4b04e6928\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/search-health/index.js\":\"9f0e3c60bc0b7bd1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/search-health/store.js\":\"b6d9aacf7fe09d0f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/shortcut-help/HeaderItem.js\":\"194b3fdedc58b7d4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"9f018cad3e49215d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/shortcut-help/index.js\":\"4d34eda6eb1508f2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/shortcut-help/model.js\":\"79d47f3da7fca271\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/shortcut-help/toggleStore.js\":\"86e27805abb26e3b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/shortcut-help/useKeyInspector.js\":\"8829f6540f06ade8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"5f84e6d149f503e8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/spatial-navigation/ShellDecorator.js\":\"41c2943e1d1336e7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/spatial-navigation/actions.js\":\"3307b33553112009\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/spatial-navigation/exclusionsFacet.js\":\"def5ee78615bdc89\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/spatial-navigation/index.js\":\"d4c82cec93aa6491\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/spatial-navigation/shell.js\":\"123f197316f3ab02\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/spatial-navigation/surface.js\":\"b3e6b34a0c236e2d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/spatial-navigation/walker.js\":\"455bdbbab84f04a4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/RescheduleToast.js\":\"538ece99f4a7dca9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/dataExtension.js\":\"8ad5d74cf74a724a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/index.js\":\"2a83f814f47c33d5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/indicator.js\":\"c5c3ea9bf33098fc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/moveSrsState.js\":\"5cd316f811ee6f84\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"029c0742c1ff6ce1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/scheduler.js\":\"08b0402170a9cb09\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/schema.js\":\"b21c96180ca4148d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"e81dbf70fb233e2b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/srsClipboard.js\":\"a2fbb55291c59893\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"cbbbf889621e8a38\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/DailyNoteReviewHint.js\":\"abe1f2cdd93d0852\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/DeckPicker.js\":\"b15ef4b3ef0e11a3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/ReviewControls.js\":\"6e045a9e6f600e09\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/ReviewDeckRenderer.js\":\"fcf8e714cbb0e78b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/ReviewSession.js\":\"437486888420fd87\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/actions.js\":\"e1bfeda73781e50e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/archive.js\":\"ff81f271a5a40377\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/dataExtension.js\":\"d2058ea5b7aa11a8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/deck.js\":\"3f745c15dc65236d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/dueQuery.js\":\"878d9490fe2d0575\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/gradeDecision.js\":\"c59ccf214462350f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/index.js\":\"e7e9e671098bd0dc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/keyHints.js\":\"678035723f1874da\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/reviewCardLayout.js\":\"9c55e45beb0a2e65\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/reviewProgress.js\":\"edb46aae4a9ee651\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/schema.js\":\"3e0b22dcd3aaf617\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/srs-review/useDueCards.js\":\"83d652b4da7878c8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/startup-metrics/index.js\":\"803ad73d652a699a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/startup-metrics/record.js\":\"1ae9de2587da3163\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/storage-persistence/index.js\":\"f62432ce1b925e20\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/storage-persistence/persistenceStatus.js\":\"ef641456cbcc7633\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/storage-persistence/requestAction.js\":\"828a6a745ab3347b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/supertags/TypeChipsDecorator.js\":\"ef410ed18f03e425\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/supertags/codeMirrorExtensions.js\":\"6950712e4a0bc609\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/supertags/index.js\":\"5893a4592b60bb46\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/supertags/typeAutocomplete.js\":\"e538555541a9d9de\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"b7bed1519b7d786c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/swipe-quick-actions/actions.js\":\"938aeddb93f63790\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/swipe-quick-actions/anchor.js\":\"d44e258b2c5d4f6c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/swipe-quick-actions/events.js\":\"979ec3140ce14443\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/swipe-quick-actions/gestureActions.js\":\"f9f556801b48216f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/swipe-quick-actions/index.js\":\"86feb94c182b3f3e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"cda28bcfa12f1a8d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/sync-metrics/collect.js\":\"53b7bbc888ac19a3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/sync-metrics/index.js\":\"c02889a1850f4d28\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/sync-metrics/record.js\":\"af9c2050ef4d78c1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/system-status/RejectionDialog.js\":\"79060a79148d7349\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/system-status/SystemStatusHeaderItem.js\":\"71080a6bd14f58ef\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/system-status/index.js\":\"284e0ab93e2f1597\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/system-status/model.js\":\"b8d7e08efb377b0c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/system-status/queueCounts.js\":\"d239d6ae5e95b601\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/system-status/rejectedHelpers.js\":\"5186df717afd7766\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/system-status/rematerializeAction.js\":\"aed73b116329b8dd\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/system-status/useHysteresis.js\":\"6cfbd16c72aec8e5\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/ColumnHeaders.js\":\"5e2d9172cff94756\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/QueryUi.js\":\"148c38be4d1316dd\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/TableLayout.js\":\"b3886627eb33f638\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/actions.js\":\"8da005b81ec10444\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/cellEdits.js\":\"a9f92a0fc841ea53\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/childrenViews.js\":\"4b309ff894415e5d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/columns.js\":\"ce177b6a4b80a35e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/controller.js\":\"37f44fe523a49db6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/convert.js\":\"743fdd8d23cdd41d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/dataExtension.js\":\"ae3f611b73e46a32\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/index.js\":\"898ad7a3cb00fc86\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/keys.js\":\"006bc9579f5c9478\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/model.js\":\"a116c3fbea26c33d\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/query/QueryText.js\":\"a4e9a0617e80483f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/query/backfill.js\":\"8054014ab9d2fa26\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/query/completion.js\":\"acbd217044f36ccb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/query/format.js\":\"8cc6739261cd6ae1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/query/parse.js\":\"d977c03e5c5b0f52\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/query/queryValue.js\":\"41520a511f9bbe0c\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/query/registrations.js\":\"c0c2970a23f6a08e\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/query/source.js\":\"f5d7959f75e66dce\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/registry.js\":\"5744837796ac1dc4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/rowGutter.js\":\"b9dd385908a69d7a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/rowVerbs.js\":\"76d486f4e751c4f4\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/schema.js\":\"cc0b6686558697d3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/tables/sort.js\":\"7c7bbe93af2f8d92\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/theme-toggle/effect.js\":\"eef3412a2bf69195\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/theme-toggle/index.js\":\"5cd8504c370e385a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/theme-toggle/theme.js\":\"ce5476d7c793b49f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/todo/actions.js\":\"6be9687a80cc51a8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/todo/dataExtension.js\":\"ee952b92ac9369e2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/todo/index.js\":\"1eba78352fcbffa0\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/todo/schema.js\":\"bcc0a63f3be389b9\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/touch-selection/TouchSelectionLayer.js\":\"df841291950a7bd7\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/touch-selection/actions.js\":\"5de304e1b8525cc2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/touch-selection/defaultItems.js\":\"74eac99d7d4f654f\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/touch-selection/facet.js\":\"82b82f49d9cc07e8\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/touch-selection/holdRecognizer.js\":\"35f562d50529b158\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/touch-selection/index.js\":\"dba73565ee31c363\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/update-indicator/UpdateIndicator.js\":\"53e4cca9a184865b\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/update-indicator/index.js\":\"07b0c718951b7cce\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/update-indicator/loadTimes.js\":\"043c79feb1d848e1\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/VideoNotesRenderer.js\":\"90739b4f50c3ff89\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/VideoPlayerRenderer.js\":\"c293727a0c6594d2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/VideoTimeStamp.js\":\"2866275c2cbf5094\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/actions.js\":\"2bc221f96093ae76\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/index.js\":\"39e01f9cb9a61e5a\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/markdown.js\":\"aeeaa235f1f746fc\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/notes.js\":\"71537d4ac58ea258\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/registry.js\":\"600434da18b090fb\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/remark-timestamps.js\":\"d019a3882ba5d494\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/video-player/view.js\":\"8e574c3d067aa875\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/vim-link-hints/LinkHints.js\":\"3326f54bc362d533\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/vim-link-hints/index.js\":\"578721233ae44072\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/vim-link-hints/model.js\":\"7ec4adf606fc4905\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/vim-link-hints/settings.js\":\"89935ea56e9cabd6\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/vim-normal-mode/actions.js\":\"f82481054451f4b2\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/vim-normal-mode/index.js\":\"887948a9267246c3\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/vim-normal-mode/interactions.js\":\"c2d893afa02d8761\",\"/knowledge-medium/pr-preview/pr-1935/src/plugins/workspace-header/index.js\":\"523af647c59c7e71\",\"/knowledge-medium/pr-preview/pr-1935/src/registerServiceWorker.js\":\"330cc91474840dc9\",\"/knowledge-medium/pr-preview/pr-1935/src/requestPersistentStorage.js\":\"074d95370831f82f\",\"/knowledge-medium/pr-preview/pr-1935/src/services/authRequestDeadline.js\":\"a89b70ce609276f7\",\"/knowledge-medium/pr-preview/pr-1935/src/services/authStorage.js\":\"aeab2c057662d0fe\",\"/knowledge-medium/pr-preview/pr-1935/src/services/powersync.js\":\"a7b76de9ec852c1d\",\"/knowledge-medium/pr-preview/pr-1935/src/services/supabase.js\":\"a6e0dbb2c991d59d\",\"/knowledge-medium/pr-preview/pr-1935/src/services/uploadErrorClassifier.js\":\"79ab4de79b3c40dd\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/ActiveContexts.js\":\"028bc22c8ffb86fb\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/HotkeyReconciler.js\":\"a958f9d9018e377a\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/WipeLocalDataDialog.js\":\"0586aeee798bf0d5\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/actionDispatch.js\":\"b21adc6871f06364\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/actionKeyHints.js\":\"ed344c6fecffd728\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/actionRefItems.js\":\"ef5f349a2af7a13d\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/applyKeybindingOverrides.js\":\"3a76954dba4c89f4\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/blockActions.js\":\"b4324ff03e7ecbaf\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/blockMergeGesture.js\":\"8eed56e39e8efac8\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/canonicalizeChord.js\":\"969ee3ca79c7afe5\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/defaultContexts.js\":\"d0082346d572342c\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/defaultShortcuts.js\":\"b58dc4ebcad9350f\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/effectiveActions.js\":\"ae450b1af4530515\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/formatChord.js\":\"825f223889de6647\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/gestureAction.js\":\"3f8a9d387bf58811\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/gestureBinding.js\":\"97c5fbf7e437dfc7\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/holdRegistry.js\":\"c5586ecdb8d62f3c\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/keybindingConflicts.js\":\"f2c0d6b044614023\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/keybindingOverrides.js\":\"1f914296b52f8815\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/pointerAction.js\":\"66e02a057691f978\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/resolve.js\":\"97e7d988a5fff36f\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/runAction.js\":\"2d63cf4041b4fc09\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/sequenceMatcher.js\":\"453ede0f3fcef54b\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/types.js\":\"a4f13faeba41c746\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/useActionContext.js\":\"0ddf9a1940156b3c\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/useActionDiscovery.js\":\"9bc5c142718b840a\",\"/knowledge-medium/pr-preview/pr-1935/src/shortcuts/utils.js\":\"3d7f1f7f1885b440\",\"/knowledge-medium/pr-preview/pr-1935/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1935/src/sw/bootStore.js\":\"7fe81f64a5c3e66f\",\"/knowledge-medium/pr-preview/pr-1935/src/sw/previewDatabases.js\":\"8c5015ddadc8d71d\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/byteTransform.js\":\"d6eecbf9182060cd\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/attachmentCleaner.js\":\"0ce30796198a3329\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/bundle/attachmentParts.js\":\"e3860c9d645d5287\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/bundle/bundleParts.js\":\"c5a6a3bf39171acd\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/bundle/bundleRecord.js\":\"ad89af4b4435c604\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/bundle/manifest.js\":\"2045f2494df565f9\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/bundle/takeBundle.js\":\"3335d9e716c3d96e\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/bundle/verifyBundle.js\":\"5cc04bd01147aedf\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/cleaningStage.js\":\"174d1d3adc287b79\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/conversionKey.js\":\"3d23cace3ea17471\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/conversionServer.js\":\"9741e09a00f8afe7\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/flip.js\":\"8441b998531f94cf\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/flipAttempts.js\":\"0d7a5a2240e52f86\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/pages.js\":\"4252f18a03210053\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/preflight.js\":\"d88fe37be77c9109\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/reseal.js\":\"74ef56c221da3d6d\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/runConversion.js\":\"74a11ff445b15710\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/runLock.js\":\"faf40c9b7d3e0388\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/sealing.js\":\"58e9ea461f1c241b\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/sealingStage.js\":\"8f0ee2c941398213\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/stage.js\":\"1c1869e46c5e6003\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/conversion/verifyReseal.js\":\"4cc72e731f3c057c\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/aad.js\":\"3dae295d90758866\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/aead.js\":\"b897abed619657a5\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/base32.js\":\"efdffe7cac774857\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/base64url.js\":\"d9d6a33da5d1124d\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/binaryEnvelope.js\":\"7357d817fcdf4075\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/byteAead.js\":\"2a04a8e278a921c6\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/canary.js\":\"53aae982bc8f9278\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/contentHash.js\":\"66d3f1611acb8dce\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/contentKey.js\":\"e601d6bbb8c714dc\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/derivedIdNamespace.js\":\"eefff81dd9f9b2f0\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/envelope.js\":\"1da38527b334df71\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/hex.js\":\"b1d3952c581aba50\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/sha256Hex.js\":\"03dd3803e2a19d58\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/crypto/workspaceKey.js\":\"036fbf279a61da65\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/conversionState.js\":\"6813a3cb547465ef\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/flows/createEncryptedWorkspace.js\":\"9087eb17227c010e\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/flows/pastedKey.js\":\"d18a547d5723a133\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"f2a45db4a922c5e3\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/flows/upgradeWorkspacePin.js\":\"5b53575fadbc8b4d\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/keyStore.js\":\"91226a967ebd92c2\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/mintWorkspaceKey.js\":\"7052adeda052abb3\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/modePin.js\":\"68096fba9b3b37d1\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/openWorkspaceKeys.js\":\"c9a6a79f22e7c87a\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/resolveWorkspaceEntry.js\":\"3a6f53e47b585a04\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/resolver.js\":\"7be4add5084934c2\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/keys/workspaceAccess.js\":\"ded77ca31173f021\",\"/knowledge-medium/pr-preview/pr-1935/src/sync/transform.js\":\"8cd42609c9eca1f9\",\"/knowledge-medium/pr-preview/pr-1935/src/themeBootDefaults.js\":\"d39698c53bfbb589\",\"/knowledge-medium/pr-preview/pr-1935/src/types.js\":\"e4f0c17e12aa78d8\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/ClientLocalSettings.js\":\"da7b6a14c661f825\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/abortableSleep.js\":\"7e91b6d0a2294106\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/array.js\":\"d1b1817b9ca164d7\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/backlinkAutocomplete.js\":\"af024f77a8c3f1f4\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/blockCrumbs.js\":\"29c6c6cbd4a20174\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/blockrefAutocomplete.js\":\"c933e7d885ea9e5c\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/cadencedIdleJob.js\":\"98062c0fc3e45aa2\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/callbackSet.js\":\"806a7ff131cfc7b6\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/clientId.js\":\"cd91a8cf94c08017\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/codemirror.js\":\"f964feda8a203142\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/codemirrorCompletion.js\":\"e8030cedfae41410\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/copy.js\":\"e2df70dc352a46c8\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/dailyPage.js\":\"da468892bf6e4cfe\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/dbForensics.js\":\"73b27ac2ecfbdcdd\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/dbForensicsHooks.js\":\"27fc7c9a40dc9bac\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/deleteBlockThroughUi.js\":\"e5b866827f002aa7\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/dialogs.js\":\"c9cbb7a7cda76b73\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/dom.js\":\"27b1bc11c0595831\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/downloadBlob.js\":\"2c0fb62f3466ce43\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/drawnWalk.js\":\"8611120d58ff5d47\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/exportSqliteDb.js\":\"63e53f90a44ac7ef\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/fileSystemAccess.js\":\"67a8f0e83efc0afe\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/flipSlide.js\":\"19cc41641ffe2e51\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/fnv1a.js\":\"ee44153ba3a04d41\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/formatBytes.js\":\"08195302de88ab76\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/fuzzyRank.js\":\"f251b65c4cedbfa7\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/idbKeyedStore.js\":\"5d2d522ce531cec5\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/idleCallbackPolyfill.js\":\"6643bd2b3fd4a977\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/keyboardAwareScroll.js\":\"121bd8bbd647e667\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/keyboardViewport.js\":\"0cdb4186f632d945\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/lastWorkspace.js\":\"5b48c7b8a856a05a\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/layoutColumns.js\":\"7984041548f76ebf\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/layoutSessionDom.js\":\"09ff7d9d71e561da\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/layoutSessionId.js\":\"383bb9d0d3b83b40\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/linkClickGestures.js\":\"2d440a6aec13e042\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/linkTargetAutocomplete.js\":\"b7f4b35e6b48d5b4\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/localDbCorruption.js\":\"38af698e2e0aebbc\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/localDbRecovery.js\":\"149fd607b4c61efb\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/markdownParser.js\":\"8491fc577b0e8ef1\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/memoize.js\":\"6edfa626cdd50c50\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/nameFieldCommit.js\":\"10556d03a36e3077\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/nameList.js\":\"3e80b31671d62b82\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/navigation.js\":\"896363b45e647afa\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/omnilinerNamespace.js\":\"8de901c6126eb428\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/opfsPageScan.js\":\"faf019bd433d4d78\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/panelClearance.js\":\"0142ae1eef027e05\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/panelHistory.js\":\"f8de24baed30705c\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/panelLanes.js\":\"67cc02a2abff9656\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/panelLayoutProjection.js\":\"5a33ae6b2e2ab0a9\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/panelScrollAnchor.js\":\"b49d53d671b4a62b\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/panelUrlFlags.js\":\"72d28fc0a46f837b\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/platform.js\":\"d6980feb0ecc4230\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/pluralize.js\":\"ee1e1b6090958527\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/propertyCreation.js\":\"216aa5c5363aa76c\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/propertyNavigation.js\":\"00562b742dbd5115\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/propertyValueContext.js\":\"07d696093aeb463c\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/react.js\":\"faa5585c18afc9cc\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/relativeDate.js\":\"01ef8b4296adca92\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/relativeTime.js\":\"9f0d8527f5ecd06d\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/renderScope.js\":\"37be5d168565913c\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/resolvedThenable.js\":\"f056dbb4504b41f5\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/routing.js\":\"9d1652192164eba9\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/safeMode.js\":\"debefc123717fb10\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/scheduleIdle.js\":\"87b4489bf4d90869\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/screenWakeLock.js\":\"b8d6c22dfa284ba5\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/selection.js\":\"01b857c4a8d5302c\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/softKeyboardGrab.js\":\"23daf3623078eef3\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/startupTimeline.js\":\"257ab876b036ed91\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/state.js\":\"08add1d992e432e8\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/string.js\":\"0e77456ff82ec8fd\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/surfaceZoom.js\":\"6c8747648e9088f9\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/time.js\":\"24d305a93003431e\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/toast.js\":\"c7003da4a0e1a4a5\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/toggleStore.js\":\"6b952ecad471eec9\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/untilStopped.js\":\"02b7c9a46a5d67ac\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/userActivity.js\":\"c376106c99204444\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/viewTransition.js\":\"0317ed9b9071c9ad\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/viewport.js\":\"19a5bd5f90084b8d\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/webLock.js\":\"71c073915a9392fb\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/workspaceRecovery.js\":\"d3733c5f0a14e75b\",\"/knowledge-medium/pr-preview/pr-1935/src/utils/workspaceSnapshotStore.js\":\"a0db32b80b80b37b\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-compiler-runtime.js\":\"96065975524c60a5\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-dom-client.js\":\"af94659f969f36ae\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-dom-server-edge.js\":\"5ff4de4b2d63a90f\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-dom-server.js\":\"e8189fc9e9015e27\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-dom-static-edge.js\":\"5bcd232046f7ae2a\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-dom-static.js\":\"d90c3214704dc88e\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-dom-test-utils.js\":\"1a6527c04571b977\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-dom.js\":\"8c1cfb142df77af3\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react-jsx-runtime.js\":\"a195f0dc4a227698\",\"/knowledge-medium/pr-preview/pr-1935/src/vendor/react.js\":\"e33cdd9e6bbc530c\",\"/knowledge-medium/pr-preview/pr-1935/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1935/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1935/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

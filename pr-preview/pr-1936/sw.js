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
		buildId: "062ce290fced-f957c835",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1936/\":\"e7d92d175c3cf28f\",\"/knowledge-medium/pr-preview/pr-1936/index.html\":\"e7d92d175c3cf28f\",\"/knowledge-medium/pr-preview/pr-1936/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1936/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1936/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1936/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1936/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1936/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1936/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1936/assets/FacadeVFS-D0ueqoKc.js\":\"ebb891105daeb7d4\",\"/knowledge-medium/pr-preview/pr-1936/assets/OPFSCoopSyncVFS-DSlsib3u.js\":\"ab690645281a56df\",\"/knowledge-medium/pr-preview/pr-1936/assets/OPFSWriteAheadVFS-jqmw0dRp.js\":\"b161fc0fb189876b\",\"/knowledge-medium/pr-preview/pr-1936/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1936/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1936/assets/wa-sqlite-async-DSdgMkS2.js\":\"6021bb9f868a12c7\",\"/knowledge-medium/pr-preview/pr-1936/assets/wa-sqlite-n2yFAc89.js\":\"bc9a7181745cabb6\",\"/knowledge-medium/pr-preview/pr-1936/assets/worker-BfMxRRJw.js\":\"c382a1e5df37704b\",\"/knowledge-medium/pr-preview/pr-1936/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1936/chunks/app-BCR5Zu-R.js\":\"9df7dab7fdf6cb37\",\"/knowledge-medium/pr-preview/pr-1936/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1936/index.js\":\"c1b915445608ee2b\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1936/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1936/assets/AccessHandlePoolVFS-BbWmckh5.js\":\"177c08a269c0c971\",\"/knowledge-medium/pr-preview/pr-1936/assets/IDBBatchAtomicVFS-2B5YQibg.js\":\"07018de37877ae7a\",\"/knowledge-medium/pr-preview/pr-1936/assets/MemoryVFS-6KcoeA56.js\":\"48f1b0c5193bcb4e\",\"/knowledge-medium/pr-preview/pr-1936/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1936/assets/mc-wa-sqlite-Yj4iTyuM.js\":\"69d07a3cd069caf4\",\"/knowledge-medium/pr-preview/pr-1936/assets/mc-wa-sqlite-async-210M799w.js\":\"48a68dc5f6b7994f\",\"/knowledge-medium/pr-preview/pr-1936/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1936/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1936/chunks/AccessHandlePoolVFS-D4BcnA7I.js\":\"ab1b73d7cbef84bc\",\"/knowledge-medium/pr-preview/pr-1936/chunks/FacadeVFS-W-oVcbCC.js\":\"67fc2f2b90d8febe\",\"/knowledge-medium/pr-preview/pr-1936/chunks/IDBBatchAtomicVFS-C8jZO2yJ.js\":\"a3193a384a4ed248\",\"/knowledge-medium/pr-preview/pr-1936/chunks/MemoryVFS-HTUIdSvV.js\":\"b2ade6f411d7fc3f\",\"/knowledge-medium/pr-preview/pr-1936/chunks/OPFSCoopSyncVFS-DiLNtDtU.js\":\"671851551ec19d09\",\"/knowledge-medium/pr-preview/pr-1936/chunks/OPFSWriteAheadVFS-QZFRz8XK.js\":\"2b8f432980fd9baa\",\"/knowledge-medium/pr-preview/pr-1936/chunks/Preview-CDT8Pq8m.js\":\"3aa7030e8ba1c478\",\"/knowledge-medium/pr-preview/pr-1936/chunks/babel-BHJmTJNa.js\":\"e63d95d8ac2f299c\",\"/knowledge-medium/pr-preview/pr-1936/chunks/card-CTGNvkLx.js\":\"4cb85846ff92d74b\",\"/knowledge-medium/pr-preview/pr-1936/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1936/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1936/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1936/chunks/dist-CEf9Iwnh.js\":\"251346e2ade743d4\",\"/knowledge-medium/pr-preview/pr-1936/chunks/freezeExtensionImports-_LnqVXUc.js\":\"2a236befde89e21e\",\"/knowledge-medium/pr-preview/pr-1936/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1936/chunks/lib-sLsWaEIT.js\":\"54ea87940a765649\",\"/knowledge-medium/pr-preview/pr-1936/chunks/mc-wa-sqlite-BWvXg1BU.js\":\"09d6e95512a453ca\",\"/knowledge-medium/pr-preview/pr-1936/chunks/mc-wa-sqlite-async-C9B5s4Ee.js\":\"9615548dca8e5a7d\",\"/knowledge-medium/pr-preview/pr-1936/chunks/react-BGDxPRu8.js\":\"058983bf9d7831b7\",\"/knowledge-medium/pr-preview/pr-1936/chunks/react-Bd3kA6UC.js\":\"25b057b74feafeb1\",\"/knowledge-medium/pr-preview/pr-1936/chunks/react-C8ZkUNMF.js\":\"cfee5506f739c011\",\"/knowledge-medium/pr-preview/pr-1936/chunks/react-CHU7Tf4s.js\":\"1355140a0a39ccf2\",\"/knowledge-medium/pr-preview/pr-1936/chunks/react-CQYo723j.js\":\"6b47b8c254887fb7\",\"/knowledge-medium/pr-preview/pr-1936/chunks/react-SW7UbKQ8.js\":\"b4dafde974a2c34c\",\"/knowledge-medium/pr-preview/pr-1936/chunks/react-dom-server-legacy.browser.production-9XSoJtYs.js\":\"f444e04b95483e0e\",\"/knowledge-medium/pr-preview/pr-1936/chunks/react-dom-server.browser.production-BNTbgJi5.js\":\"2c9995e6fb0c6a9a\",\"/knowledge-medium/pr-preview/pr-1936/chunks/react-dom-server.edge.production-D0VPN6X4.js\":\"2d282bd6a9357d3c\",\"/knowledge-medium/pr-preview/pr-1936/chunks/react-g4MtTlv3.js\":\"b9388b9fa7372448\",\"/knowledge-medium/pr-preview/pr-1936/chunks/react-gWs2vzjr.js\":\"87a8832fb8b8f6c9\",\"/knowledge-medium/pr-preview/pr-1936/chunks/server.browser-Dp9psjfP.js\":\"5ae77c759beda3d8\",\"/knowledge-medium/pr-preview/pr-1936/chunks/textarea-B0tVGoTh.js\":\"f8ec45c1d5f0f109\",\"/knowledge-medium/pr-preview/pr-1936/chunks/ui-81iGTOrU.js\":\"70eaa169f6f45d2e\",\"/knowledge-medium/pr-preview/pr-1936/chunks/wa-sqlite-async-COrihOhz.js\":\"10f25c44d58fab34\",\"/knowledge-medium/pr-preview/pr-1936/chunks/wa-sqlite-bAlqoZHf.js\":\"87c12970d0a97b5a\",\"/knowledge-medium/pr-preview/pr-1936/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1936/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1936/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1936/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1936/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1936/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1936/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1936/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1936/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1936/src/App.js\":\"26c18516b916516b\",\"/knowledge-medium/pr-preview/pr-1936/src/appUpdate.js\":\"b0963894df65bcc6\",\"/knowledge-medium/pr-preview/pr-1936/src/appVersion.js\":\"29a416f68f2c7d0d\",\"/knowledge-medium/pr-preview/pr-1936/src/bootstrap/initialLayout.js\":\"3aa6bc4d9bef684d\",\"/knowledge-medium/pr-preview/pr-1936/src/bootstrap/openWorkspaceData.js\":\"f7fc4c8d34046742\",\"/knowledge-medium/pr-preview/pr-1936/src/bootstrap/resolveWorkspace.js\":\"a3a05579ec1637a9\",\"/knowledge-medium/pr-preview/pr-1936/src/bootstrap/workspaceBootstrap.js\":\"9712d4b4d8fe77ad\",\"/knowledge-medium/pr-preview/pr-1936/src/components/BlockComponent.js\":\"2e9e230720ff4a43\",\"/knowledge-medium/pr-preview/pr-1936/src/components/BlockCrumbs.js\":\"307e4ac6fae1b872\",\"/knowledge-medium/pr-preview/pr-1936/src/components/BlockEditor.js\":\"1a8246e9bcba04d6\",\"/knowledge-medium/pr-preview/pr-1936/src/components/BlockLoadingPlaceholder.js\":\"85e65264084fa764\",\"/knowledge-medium/pr-preview/pr-1936/src/components/BlockProperties.js\":\"6589556a7009c7f8\",\"/knowledge-medium/pr-preview/pr-1936/src/components/BlockSearchPicker.js\":\"9f31d05c3f1fb1ff\",\"/knowledge-medium/pr-preview/pr-1936/src/components/ConfirmBulkDeleteDialog.js\":\"70a859ac7851df51\",\"/knowledge-medium/pr-preview/pr-1936/src/components/DividerHandle.js\":\"7354f4f1ff6fe05d\",\"/knowledge-medium/pr-preview/pr-1936/src/components/DraftEditor.js\":\"a48c49ccc035f044\",\"/knowledge-medium/pr-preview/pr-1936/src/components/GutterPill.js\":\"bdddccd4ab4e40c8\",\"/knowledge-medium/pr-preview/pr-1936/src/components/Header.js\":\"00bc420bb6445d7c\",\"/knowledge-medium/pr-preview/pr-1936/src/components/LazyBlockComponent.js\":\"23f88c5fcfc33868\",\"/knowledge-medium/pr-preview/pr-1936/src/components/Login.js\":\"ca65b3cbc583b952\",\"/knowledge-medium/pr-preview/pr-1936/src/components/ZoomableSurface.js\":\"b1f32986940a2d09\",\"/knowledge-medium/pr-preview/pr-1936/src/components/editModeKeepalive.js\":\"7c19195a65d56320\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyDisplay/PropertyDisplayScope.js\":\"07a97a60da9b7d52\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"839c35efb091fe41\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyEditors/RefPropertyEditor.js\":\"d5d4c4c254e918e0\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyEditors/RefTargetTypePicker.js\":\"d0f248411a334030\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyEditors/SelectPropertyEditor.js\":\"7a2ec6070977ea73\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyEditors/TypesPropertyEditor.js\":\"0073847e952905f4\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyEditors/defaults.js\":\"220d32c935ca3e12\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyEditors/kernelValuePresets.js\":\"addf6decc4ebd976\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyEditors/selectablePresets.js\":\"8b011f736c98319b\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyEditors/typesPropertyUi.js\":\"fcf3d1f60158f70b\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyPanel/AddPropertyForm.js\":\"42d85e72372ba8f7\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyPanel/PropertyPicker.js\":\"a48a2a51b2385539\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyPanel/PropertyRow.js\":\"2067286a0e530a55\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyPanel/Rows.js\":\"47b92afae7b33a1c\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyPanel/actions.js\":\"0efb54a064f74eac\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyPanel/declarationOnly.js\":\"d0ec462e26b69af4\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyPanel/layout.js\":\"17aae7cf36d23337\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyPanel/model.js\":\"ce65c6b05e7b2c05\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyPanel/shapeUi.js\":\"68b1f2132a5c9404\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyPanel/shapes.js\":\"04a14d427359eed4\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyPanel/usePropertyEditingActivation.js\":\"c040386181654659\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyPanel/visibility.js\":\"dc9aca0b34860efd\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyPanelSections.js\":\"98b5a8101c647d6e\",\"/knowledge-medium/pr-preview/pr-1936/src/components/references/BlockEmbed.js\":\"92a20bc355e9b1a7\",\"/knowledge-medium/pr-preview/pr-1936/src/components/references/BlockLink.js\":\"6879f7ba9dbc998f\",\"/knowledge-medium/pr-preview/pr-1936/src/components/references/BlockRef.js\":\"9f477b7d7a9012cb\",\"/knowledge-medium/pr-preview/pr-1936/src/components/references/CompactReferenceLink.js\":\"c2bda78e1cf26b21\",\"/knowledge-medium/pr-preview/pr-1936/src/components/references/ReferenceLink.js\":\"e763ee4a6ff40d6d\",\"/knowledge-medium/pr-preview/pr-1936/src/components/references/cycleGuard.js\":\"687bb2f2c5cff9e8\",\"/knowledge-medium/pr-preview/pr-1936/src/components/references/cycleGuardContext.js\":\"47d52046d50f9a15\",\"/knowledge-medium/pr-preview/pr-1936/src/components/references/linkInteraction.js\":\"b3f1aff9497b6839\",\"/knowledge-medium/pr-preview/pr-1936/src/components/references/referenceLayout.js\":\"a3c3d016798db570\",\"/knowledge-medium/pr-preview/pr-1936/src/components/references/useBlockRefAncestors.js\":\"5b1f5dced80dfc74\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/BlockGutter.js\":\"e820087fff73b1be\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/BlockInfoDialog.js\":\"f46db1e2d617c92b\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/BlockReadText.js\":\"36a5712d2f6360b0\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/BlockTypeBlockRenderer.js\":\"7fc111da3659f46b\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/BulletHoverCard.js\":\"96b7b5cdc2ea4914\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/CodeMirrorContentRenderer.js\":\"65d476695cfef757\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"22c39e8e1bc6a29e\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/ColumnResizeHandles.js\":\"698b378d822c20c9\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"085cff4cf9834d36\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/DefaultBlockRenderer.js\":\"3fc41b009e99a2fd\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/LayoutRenderer.js\":\"d61717d28437e469\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/MarkdownContentRenderer.js\":\"3baf2ca5dafa7431\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/MissingDataRenderer.js\":\"e7ec81bb4b41ccd5\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/PanelRenderer.js\":\"65ddc89d74d867f0\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/PropertySchemaBlockRenderer.js\":\"b1c64ea3097f9921\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/TopLevelRenderer.js\":\"48a6006f403689c0\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/blockGutterMode.js\":\"5113ad6b16942cb7\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/blockTitleText.js\":\"5d937b646cf48da3\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/fieldCreationKeydown.js\":\"c240dff0e8838133\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/layoutRootContext.js\":\"2a0c9de788fce9b3\",\"/knowledge-medium/pr-preview/pr-1936/src/components/typeChip/TypeChip.js\":\"a9ee22ad10ee284f\",\"/knowledge-medium/pr-preview/pr-1936/src/components/typeChip/chipStyle.js\":\"42022dc0d476adec\",\"/knowledge-medium/pr-preview/pr-1936/src/components/ui/anchored-floating.js\":\"06592b3827e2d9c1\",\"/knowledge-medium/pr-preview/pr-1936/src/components/ui/button.js\":\"aa39950239f66002\",\"/knowledge-medium/pr-preview/pr-1936/src/components/ui/card.js\":\"7e6230537cbebb17\",\"/knowledge-medium/pr-preview/pr-1936/src/components/ui/checkbox.js\":\"5fa37bf6a183ba0e\",\"/knowledge-medium/pr-preview/pr-1936/src/components/ui/collapsible.js\":\"5b9fc606659ac2d6\",\"/knowledge-medium/pr-preview/pr-1936/src/components/ui/command.js\":\"ccb9fd0215b17570\",\"/knowledge-medium/pr-preview/pr-1936/src/components/ui/context-menu.js\":\"df5330824136c67b\",\"/knowledge-medium/pr-preview/pr-1936/src/components/ui/dialog.js\":\"3509c5cb7817e311\",\"/knowledge-medium/pr-preview/pr-1936/src/components/ui/dropdown-menu.js\":\"395c6ade1bb31e82\",\"/knowledge-medium/pr-preview/pr-1936/src/components/ui/floating-listbox.js\":\"14cf91b1a3ecd82b\",\"/knowledge-medium/pr-preview/pr-1936/src/components/ui/index.js\":\"706c42a4e14d60a0\",\"/knowledge-medium/pr-preview/pr-1936/src/components/ui/input.js\":\"a00240c828882e2c\",\"/knowledge-medium/pr-preview/pr-1936/src/components/ui/kbd.js\":\"b6f55ecc56c1b31a\",\"/knowledge-medium/pr-preview/pr-1936/src/components/ui/label.js\":\"4953f84835107eac\",\"/knowledge-medium/pr-preview/pr-1936/src/components/ui/textarea.js\":\"5a522116a0b09478\",\"/knowledge-medium/pr-preview/pr-1936/src/components/useEditModeYieldKeepalive.js\":\"a6475a6b8f81c59d\",\"/knowledge-medium/pr-preview/pr-1936/src/components/util/BootFallback.js\":\"952dbb65e293132f\",\"/knowledge-medium/pr-preview/pr-1936/src/components/util/FocusedRowLazyMount.js\":\"1b3fcd44feee5b09\",\"/knowledge-medium/pr-preview/pr-1936/src/components/util/LazyViewportMount.js\":\"be0f2b18b654ffe5\",\"/knowledge-medium/pr-preview/pr-1936/src/components/util/LocalDbCorruptionFallback.js\":\"4148825ed6cfc075\",\"/knowledge-medium/pr-preview/pr-1936/src/components/util/error.js\":\"973c4f05a2ea0f6f\",\"/knowledge-medium/pr-preview/pr-1936/src/components/util/lazyMountRegistry.js\":\"99d0619e3c143639\",\"/knowledge-medium/pr-preview/pr-1936/src/components/util/suspense.js\":\"b302fbf38ea05063\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/CreateWorkspaceDialog.js\":\"b21add36053dc3ff\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/PendingInvitations.js\":\"bdda78f0f5c165c4\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/SyncProgress.js\":\"796e36ba5d1278f4\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/UnlockProgress.js\":\"edfcac0e8621775e\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/WorkspaceKeyGate.js\":\"4b8c321b8cb7c855\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/WorkspaceSettingsDialog.js\":\"0f2767db3d6f0d1c\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/WorkspaceSwitcher.js\":\"9bda0ce5deba453c\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/WorkspaceSyncGate.js\":\"4aae837bf67cec29\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/conversion/ConversionFlow.js\":\"a9ba00dbc8111ddd\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/conversion/ConversionFlowHost.js\":\"318294c021687749\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/conversion/EncryptionSection.js\":\"e65c507816a67228\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/conversion/attachmentPrompts.js\":\"ba369ffb5b491d88\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/conversion/bundleFolderPrompts.js\":\"9be484c01a191c43\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/conversion/conversionFlowDeps.js\":\"dd4aac4bfb1af541\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/conversion/conversionFlowStore.js\":\"1092e53cc1fe953b\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/conversion/flowUi.js\":\"c16ddfa2b4144b6a\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/conversion/useConversionRun.js\":\"ff41a4e45c01b65f\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/keyUi.js\":\"773e43c22d82813d\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/useCloseOnKeyLoss.js\":\"41dfe893195153c9\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/useCloseOnServerE2ee.js\":\"11ac803565ce4e72\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/workspaceUnlocked.js\":\"5bd518b7cb0a1062\",\"/knowledge-medium/pr-preview/pr-1936/src/context/backgroundSubtree.js\":\"0789c9cfef70d712\",\"/knowledge-medium/pr-preview/pr-1936/src/context/block.js\":\"129d289a2c1fa894\",\"/knowledge-medium/pr-preview/pr-1936/src/context/layoutWsContext.js\":\"c214cf2c5fe3c32e\",\"/knowledge-medium/pr-preview/pr-1936/src/context/propertyDisplay.js\":\"5c82833e0518cad1\",\"/knowledge-medium/pr-preview/pr-1936/src/context/repo.js\":\"7adfebc3027e4d56\",\"/knowledge-medium/pr-preview/pr-1936/src/data/aliasClaim.js\":\"bbe522846448eb50\",\"/knowledge-medium/pr-preview/pr-1936/src/data/aliasSeatNamespace.js\":\"860828a3f88b9d94\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/blockData.js\":\"f42068c089d95168\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/blockType.js\":\"3b9fa64d8f7878a5\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/changeScope.js\":\"578334664b72162e\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/codecs.js\":\"c86ca0c7f241bf3e\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/derivedData.js\":\"f17e25e785181f6c\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/errors.js\":\"19899757c200d669\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/events.js\":\"8047c7aaa02bd43c\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/handle.js\":\"a11b2c81feb2f025\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/index.js\":\"85f0007c053280f0\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/mutator.js\":\"aa21ff27bfa0720b\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/processor.js\":\"be8e1f871a46f22b\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/propertySchema.js\":\"1d90125434d323b8\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/query.js\":\"4e915d0cbf986912\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/sameTxProcessor.js\":\"c48e5df4020b10f6\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/schema.js\":\"a11b2c81feb2f025\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/tx.js\":\"a11b2c81feb2f025\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/typedBlockQuery.js\":\"2417612e70ff4e46\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/user.js\":\"ea5fbe6ba647d45d\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/valuePresetCore.js\":\"77f450addd02d5cb\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/valuePresets.js\":\"a32f79c48b47d58a\",\"/knowledge-medium/pr-preview/pr-1936/src/data/attachmentCleanerIOVerb.js\":\"84d7daa9aa9f238c\",\"/knowledge-medium/pr-preview/pr-1936/src/data/block.js\":\"e563483f17cb720c\",\"/knowledge-medium/pr-preview/pr-1936/src/data/blockCache.js\":\"d59ad3f818331c54\",\"/knowledge-medium/pr-preview/pr-1936/src/data/blockId.js\":\"cfee638e230b812a\",\"/knowledge-medium/pr-preview/pr-1936/src/data/blockLiveness.js\":\"daff4d26c9edc249\",\"/knowledge-medium/pr-preview/pr-1936/src/data/blockMerge.js\":\"a3bcfbd232ca60cd\",\"/knowledge-medium/pr-preview/pr-1936/src/data/blockSchema.js\":\"c9e9aac2687a09e0\",\"/knowledge-medium/pr-preview/pr-1936/src/data/blockTypeLookup.js\":\"a36ab999da06747b\",\"/knowledge-medium/pr-preview/pr-1936/src/data/blockTypes.js\":\"6a62c6f33cf600e7\",\"/knowledge-medium/pr-preview/pr-1936/src/data/childrenView.js\":\"94242996c518cf27\",\"/knowledge-medium/pr-preview/pr-1936/src/data/clientContext.js\":\"db79949c20a7f970\",\"/knowledge-medium/pr-preview/pr-1936/src/data/dbFileSiblings.js\":\"9a1ffaba05a574a7\",\"/knowledge-medium/pr-preview/pr-1936/src/data/definitionSeeds.js\":\"4d2f7b9ab9a993ab\",\"/knowledge-medium/pr-preview/pr-1936/src/data/derivedIds.js\":\"1506a0d3fb96d709\",\"/knowledge-medium/pr-preview/pr-1936/src/data/drawnSubtree.js\":\"afc2ebe6d9abf6e5\",\"/knowledge-medium/pr-preview/pr-1936/src/data/facetBridge.js\":\"83a57233cc89071a\",\"/knowledge-medium/pr-preview/pr-1936/src/data/facets.js\":\"72ae4d8e1d1cc740\",\"/knowledge-medium/pr-preview/pr-1936/src/data/globalState.js\":\"9010e1379db4522b\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/aliasClaimRederiveProcessor.js\":\"c865a1dd67275b95\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/ancestorBatch.js\":\"643a50a5198e5b91\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/blockTypeTypeifyProcessor.js\":\"44bed110e06da2a0\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/clientSchema.js\":\"9745d03b89b836a6\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/commitPipeline.js\":\"c6976ab9979445d0\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/devAssertions.js\":\"f54b09fb513f173c\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/firstSync.js\":\"17d1b73a490da788\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/freshInitialLoad.js\":\"7e726f910f695b11\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/graphBackfillClaim.js\":\"bcd7fe26191354d9\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/handleStore.js\":\"4ede3979e321be6f\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/idleMarkerJobs.js\":\"20f9b2c1e19781bc\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/initialDownload.js\":\"665333fbb5c69f7e\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/initializeClientDatabase.js\":\"e33bd135797fb55c\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/jsonCanonical.js\":\"125f144079aabab8\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/kernelInvalidation.js\":\"6cddb4650a6cc510\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/kernelProcessors.js\":\"91a6d675ceb0ad6a\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/kernelQueries.js\":\"206843a02a661164\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/mergeTypeMembershipProcessor.js\":\"afe5841033208f2c\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/normalizeReferencesProcessor.js\":\"d622c2dbb90e0f5c\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/poolInstrumentation.js\":\"82200b1737103525\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/processorRunner.js\":\"e30c784c51be4ecd\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/propertyCellBackfill.js\":\"7a9d8598c00ae097\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/propertyChildMint.js\":\"b16104b3a1f3e70c\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/propertyChildrenProcessor.js\":\"49b7fd8c34832bba\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/propertyDefinitionChangeProcessor.js\":\"e9fc36a2909e672e\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/propertyDefinitionSynthesis.js\":\"1ab9ce4cb0ea223e\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/propertyKeyScan.js\":\"94dd03e6f8ecd225\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/propertySchemaResolution.js\":\"6beb58efd94929fe\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/propertyValueEdits.js\":\"e768dd26d543df89\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/raiseProtocol.js\":\"f574e60d3fc9a238\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/readBatch.js\":\"9354eb3707c5943d\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/refProjection.js\":\"a1db4e872572d4fe\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/referenceTargetLookups.js\":\"f7b27e637cf3712d\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/referenceTargetProcessor.js\":\"d0ea8d60274bddc9\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/replayMerge.js\":\"1b4af7858367b53f\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/sqlBinds.js\":\"26c7d5f9f6c1fc33\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"2e56c5a5985dd31c\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/syncObserver/arrivalProcessors.js\":\"2548ed7f7fdcafef\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/syncObserver/invalidate.js\":\"c4a20ebf1ce05bad\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/syncObserver/materialize.js\":\"623c6a710daaef6c\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/syncObserver/observer.js\":\"325979b71e81a14d\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/syncObserver/reconcile.js\":\"226f608738873570\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/timingMetrics.js\":\"de73ef2b9a40520e\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/treeQueries.js\":\"ae46197939070a04\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/txEngine.js\":\"180aa45273190ff7\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/txSnapshots.js\":\"8a2316b6fc6149d1\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/typedBlockQuery.js\":\"ad6c7bc261d2ca56\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/undoManager.js\":\"4a6f7b6128ecedcd\",\"/knowledge-medium/pr-preview/pr-1936/src/data/invalidation.js\":\"c7ef23fbe4956956\",\"/knowledge-medium/pr-preview/pr-1936/src/data/kernelDataExtension.js\":\"72c3a2c85f609b76\",\"/knowledge-medium/pr-preview/pr-1936/src/data/kernelPage.js\":\"85a9700ddb43863c\",\"/knowledge-medium/pr-preview/pr-1936/src/data/kernelValuePresetCores.js\":\"518a0295e2dd07e0\",\"/knowledge-medium/pr-preview/pr-1936/src/data/localDbCorruptionSignal.js\":\"8376fcb87159aeb5\",\"/knowledge-medium/pr-preview/pr-1936/src/data/localDbStorage.js\":\"eb1f49b6da82e0c3\",\"/knowledge-medium/pr-preview/pr-1936/src/data/localDbVfs.js\":\"293c9422d6c5cb90\",\"/knowledge-medium/pr-preview/pr-1936/src/data/localSchema.js\":\"093cca1ac4deca9a\",\"/knowledge-medium/pr-preview/pr-1936/src/data/maintenance.js\":\"56683cac7d8ead78\",\"/knowledge-medium/pr-preview/pr-1936/src/data/mergeProperties.js\":\"3c0b972df864478b\",\"/knowledge-medium/pr-preview/pr-1936/src/data/metricsConsoleHook.js\":\"bec4e43d53a42e56\",\"/knowledge-medium/pr-preview/pr-1936/src/data/migrationsPage.js\":\"2f1b32c65cd026f0\",\"/knowledge-medium/pr-preview/pr-1936/src/data/mutators.js\":\"405901050b67be96\",\"/knowledge-medium/pr-preview/pr-1936/src/data/orderKey.js\":\"9bfdf3947586009b\",\"/knowledge-medium/pr-preview/pr-1936/src/data/orderKeyPlacement.js\":\"9a8f64ffc6c03b95\",\"/knowledge-medium/pr-preview/pr-1936/src/data/outlineSurface.js\":\"04ea2f6fc692e69f\",\"/knowledge-medium/pr-preview/pr-1936/src/data/pendingEditorContent.js\":\"5e1f6b78b62f6bb5\",\"/knowledge-medium/pr-preview/pr-1936/src/data/pendingUploadsSql.js\":\"e8978b46c893d411\",\"/knowledge-medium/pr-preview/pr-1936/src/data/pluginStateExtensions.js\":\"9599df2899c706e9\",\"/knowledge-medium/pr-preview/pr-1936/src/data/powerSyncLogger.js\":\"bae1ca7ec39086a3\",\"/knowledge-medium/pr-preview/pr-1936/src/data/projectorRuntime.js\":\"01aa6410d096dd65\",\"/knowledge-medium/pr-preview/pr-1936/src/data/properties.js\":\"cb0a749169809b8e\",\"/knowledge-medium/pr-preview/pr-1936/src/data/propertiesPage.js\":\"63653084e7395e85\",\"/knowledge-medium/pr-preview/pr-1936/src/data/propertyChildren.js\":\"d72b98221dd8a420\",\"/knowledge-medium/pr-preview/pr-1936/src/data/propertyDefinitionFanout.js\":\"3c79c58e4794e61a\",\"/knowledge-medium/pr-preview/pr-1936/src/data/propertyDefinitionMetadata.js\":\"e8d68b45e874efde\",\"/knowledge-medium/pr-preview/pr-1936/src/data/propertyDefinitionRegistry.js\":\"577bc49d276a8410\",\"/knowledge-medium/pr-preview/pr-1936/src/data/propertyDisplayMode.js\":\"a7d4d3f84529c4ea\",\"/knowledge-medium/pr-preview/pr-1936/src/data/propertyRowCreation.js\":\"2eeaec1581823a59\",\"/knowledge-medium/pr-preview/pr-1936/src/data/propertySchemaCreation.js\":\"b05880b885f40493\",\"/knowledge-medium/pr-preview/pr-1936/src/data/propertySeeds.js\":\"4945ce262cccd8ff\",\"/knowledge-medium/pr-preview/pr-1936/src/data/recentsPage.js\":\"bbfed0802886c278\",\"/knowledge-medium/pr-preview/pr-1936/src/data/refTargetComparableProperty.js\":\"0476a7d9831d3f49\",\"/knowledge-medium/pr-preview/pr-1936/src/data/referenceBlock.js\":\"312a25f6777485f7\",\"/knowledge-medium/pr-preview/pr-1936/src/data/rejectedUploads.js\":\"46a220e50272781e\",\"/knowledge-medium/pr-preview/pr-1936/src/data/releasePowerSyncConnection.js\":\"96e5fa7ff7837f00\",\"/knowledge-medium/pr-preview/pr-1936/src/data/repo.js\":\"5b833471cda1f278\",\"/knowledge-medium/pr-preview/pr-1936/src/data/repoProvider.js\":\"c1f2e81dfdcf074f\",\"/knowledge-medium/pr-preview/pr-1936/src/data/rowProperty.js\":\"8afbf413c24f7fbc\",\"/knowledge-medium/pr-preview/pr-1936/src/data/searchFilter.js\":\"f45ec97035d560a2\",\"/knowledge-medium/pr-preview/pr-1936/src/data/seedIdentityLedger.js\":\"cd3cc49f444e2361\",\"/knowledge-medium/pr-preview/pr-1936/src/data/stateBlocks.js\":\"37f419be1fd77748\",\"/knowledge-medium/pr-preview/pr-1936/src/data/structuralEditPolicy.js\":\"167d9da3334d038a\",\"/knowledge-medium/pr-preview/pr-1936/src/data/structuralInsert.js\":\"c3ab292aaf25088e\",\"/knowledge-medium/pr-preview/pr-1936/src/data/subtreeDelete.js\":\"af7e9ba22faa384f\",\"/knowledge-medium/pr-preview/pr-1936/src/data/syncStreamLock.js\":\"6c447d7dd694f00f\",\"/knowledge-medium/pr-preview/pr-1936/src/data/syncedTableSqlRecognizer.js\":\"d1b983c348cb84f8\",\"/knowledge-medium/pr-preview/pr-1936/src/data/syncedTableWriteGuard.js\":\"7e9a4eaff4ed72b3\",\"/knowledge-medium/pr-preview/pr-1936/src/data/targets.js\":\"cc40b31b88010cba\",\"/knowledge-medium/pr-preview/pr-1936/src/data/typeColors.js\":\"436cc5a007491271\",\"/knowledge-medium/pr-preview/pr-1936/src/data/typeDefinitionMetadata.js\":\"6171537ffa8bedad\",\"/knowledge-medium/pr-preview/pr-1936/src/data/typeDefinitionRegistry.js\":\"523554f59af03689\",\"/knowledge-medium/pr-preview/pr-1936/src/data/typeExtraction.js\":\"8976bfee51d4f1c1\",\"/knowledge-medium/pr-preview/pr-1936/src/data/typeInitialValues.js\":\"afab85b3534d146a\",\"/knowledge-medium/pr-preview/pr-1936/src/data/typePropertyGroups.js\":\"f23c131d68dc9c88\",\"/knowledge-medium/pr-preview/pr-1936/src/data/typeSeeds.js\":\"911d26718a29044c\",\"/knowledge-medium/pr-preview/pr-1936/src/data/typeTagger.js\":\"524d22e6947a958f\",\"/knowledge-medium/pr-preview/pr-1936/src/data/typedRecords.js\":\"2f64a8e8a582af1d\",\"/knowledge-medium/pr-preview/pr-1936/src/data/typesPage.js\":\"c3d35a77272eb686\",\"/knowledge-medium/pr-preview/pr-1936/src/data/userPrefs.js\":\"7e053ac62ea97d7a\",\"/knowledge-medium/pr-preview/pr-1936/src/data/userSchemasService.js\":\"9f09d8b4ad237778\",\"/knowledge-medium/pr-preview/pr-1936/src/data/userTypesService.js\":\"df9818bd989981eb\",\"/knowledge-medium/pr-preview/pr-1936/src/data/valuePresetRegistry.js\":\"7a056c6a31eaba9b\",\"/knowledge-medium/pr-preview/pr-1936/src/data/visibleChildren.js\":\"5366ef623cae835c\",\"/knowledge-medium/pr-preview/pr-1936/src/data/workspaceConversion.js\":\"f3ebf2171cb5b149\",\"/knowledge-medium/pr-preview/pr-1936/src/data/workspaceFirstSync.js\":\"e55ef1c07d873642\",\"/knowledge-medium/pr-preview/pr-1936/src/data/workspaceIdNamespace.js\":\"d1bad75bbe9605e8\",\"/knowledge-medium/pr-preview/pr-1936/src/data/workspaceSchema.js\":\"3165e0a396e8c1ce\",\"/knowledge-medium/pr-preview/pr-1936/src/data/workspaces.js\":\"c9c7ecfe093c0be0\",\"/knowledge-medium/pr-preview/pr-1936/src/data/writeAheadLog.js\":\"8deea5433db9a3d7\",\"/knowledge-medium/pr-preview/pr-1936/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1936/src/editor/BlockPasteShellDecorator.js\":\"2297b8941ba2d635\",\"/knowledge-medium/pr-preview/pr-1936/src/editor/atTrigger.js\":\"33e57736c7832a75\",\"/knowledge-medium/pr-preview/pr-1936/src/editor/autocomplete.js\":\"23d4955a30ba9301\",\"/knowledge-medium/pr-preview/pr-1936/src/editor/codeMirrorExtensions.js\":\"4b15df2d92461472\",\"/knowledge-medium/pr-preview/pr-1936/src/editor/contentFlush.js\":\"58e215c01e757267\",\"/knowledge-medium/pr-preview/pr-1936/src/editor/defaultInteractions.js\":\"8a6c4fc13589855b\",\"/knowledge-medium/pr-preview/pr-1936/src/editor/editSettleSignal.js\":\"68c17ede6edc871b\",\"/knowledge-medium/pr-preview/pr-1936/src/editor/insertImage.js\":\"c330f9e878229967\",\"/knowledge-medium/pr-preview/pr-1936/src/editor/referenceCompletionRange.js\":\"87847b40c2216ff6\",\"/knowledge-medium/pr-preview/pr-1936/src/editor/referenceTargetTypes.js\":\"e67e9a39fc8fce83\",\"/knowledge-medium/pr-preview/pr-1936/src/editor/syntaxContext.js\":\"72fa02979d9b6173\",\"/knowledge-medium/pr-preview/pr-1936/src/editor/triggerMatch.js\":\"215f9ee281659861\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/AppRuntimeProvider.js\":\"33b71ed57a4295c3\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/BlockFocusShellDecorator.js\":\"cc3959cf39f81de4\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/ExtensionRenderBoundary.js\":\"6d2fe25c70f8f1d4\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/PanelContentRecovery.js\":\"45d22e405413b31f\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/apiCatalog.js\":\"4f7e5d7150efaebe\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/appRuntimeController.js\":\"8247c6539135d144\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/approveExtensionHere.js\":\"4d64747e361ea82e\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/armedCutAppMount.js\":\"604f7a5e19c2dde7\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/batchableKeyedStore.js\":\"0848abb045f234fa\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/blockInteraction.js\":\"12dc2dce12e3c2d0\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/blockSelectionAction.js\":\"f789a0f4bdda6934\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/buildApprovalRecord.js\":\"f31031895ba3e344\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/compileExtensionModule.js\":\"bdb1a6fdb769c0a0\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/compiledModuleCache.js\":\"3f593a891a53b6c5\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/continuousGestures.js\":\"40dba620662ef3bf\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/core.js\":\"052779e49b7dcbd4\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/defaultRenderers.js\":\"c0f104fc91788969\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/definitionFanoutAppMount.js\":\"d1f0f068d83214ec\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/dialogAppMount.js\":\"38dde8a6af190a9e\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/dynamicExtensionSeeds.js\":\"1b848ab05eae5e99\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/dynamicExtensions.js\":\"d090df24f65cddbc\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/exampleExtensions.js\":\"daf989372f7c587f\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/extensionApprovalStatus.js\":\"d3282b255181b3eb\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/extensionImportPolicy.js\":\"32edf6ffbd580a81\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/extensionLoadErrorToast.js\":\"940e640bc84ad489\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/extensionLoadErrors.js\":\"08474e7faf5daf26\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/extensionLookup.js\":\"f615ed230e70e45f\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/extensionToggles.js\":\"9a629b3645bcb5bc\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/extensionUtilitiesCss.js\":\"9dee82f5a3a840a6\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/kernelPageDeletionGuard.js\":\"bf2fa4dfbe1f2960\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/liveRuntime.js\":\"2413064585395ebf\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/normalizeExtensionSource.js\":\"93a7c1b196a836dd\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/openExtensionsSettings.js\":\"ba75500e6d7972a2\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/overridesCache.js\":\"040d07727adc2c33\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/pluginIds.js\":\"d56b1d0ee052699e\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/processorRejectionToast.js\":\"de8d183b22e009e6\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/runtimeActions.js\":\"93964a923669c774\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/runtimeContext.js\":\"cfb5feb212a81bd0\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/staticAppExtensions.js\":\"6bcac04987e8bb9c\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/staticDataExtensions.js\":\"5f6923c87e78a8dd\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/toastAppMount.js\":\"40c76d10d2df5eb0\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/transpileExtension.js\":\"985a7e5282a01b72\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/useOverrides.js\":\"3c9cafbc3758a713\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/useShortcutSurfaceActivations.js\":\"e75977aeb4fb19b6\",\"/knowledge-medium/pr-preview/pr-1936/src/facets/discoverToggleTree.js\":\"559c302bbfa75b23\",\"/knowledge-medium/pr-preview/pr-1936/src/facets/facet.js\":\"365a41442d5fb1c5\",\"/knowledge-medium/pr-preview/pr-1936/src/facets/resolveAppRuntime.js\":\"fb799b2d09818f0a\",\"/knowledge-medium/pr-preview/pr-1936/src/facets/runtimeEvents.js\":\"2741073ebd8b743c\",\"/knowledge-medium/pr-preview/pr-1936/src/facets/togglable.js\":\"efe6702d654d572e\",\"/knowledge-medium/pr-preview/pr-1936/src/facets/variantFacet.js\":\"d563b8e0cc5a0aaa\",\"/knowledge-medium/pr-preview/pr-1936/src/facets/verbFacet.js\":\"d8f2f70614535d62\",\"/knowledge-medium/pr-preview/pr-1936/src/hooks/block.js\":\"8bc910f85744753b\",\"/knowledge-medium/pr-preview/pr-1936/src/hooks/focusedChild.js\":\"26d7fe43c9e8715b\",\"/knowledge-medium/pr-preview/pr-1936/src/hooks/propertySchemas.js\":\"0c71d05502081e7b\",\"/knowledge-medium/pr-preview/pr-1936/src/hooks/typeRegistry.js\":\"683ee12b2ad1667c\",\"/knowledge-medium/pr-preview/pr-1936/src/hooks/useAncestorCrumbs.js\":\"6ee4d89db86999ab\",\"/knowledge-medium/pr-preview/pr-1936/src/hooks/useAutocompleteListbox.js\":\"29e881db53edd015\",\"/knowledge-medium/pr-preview/pr-1936/src/hooks/useDebouncedSearch.js\":\"01abe7050218271c\",\"/knowledge-medium/pr-preview/pr-1936/src/hooks/useDebouncedValue.js\":\"57f8ad644232dc5a\",\"/knowledge-medium/pr-preview/pr-1936/src/hooks/useFacetValue.js\":\"e9b8a3fda5c0240e\",\"/knowledge-medium/pr-preview/pr-1936/src/hooks/useIsFocalRender.js\":\"54939f83ef60d9d6\",\"/knowledge-medium/pr-preview/pr-1936/src/hooks/useIsReadOnly.js\":\"ae37088935664e87\",\"/knowledge-medium/pr-preview/pr-1936/src/hooks/useMaterializeBacklog.js\":\"372a210cd186b0e5\",\"/knowledge-medium/pr-preview/pr-1936/src/hooks/useMinuteClock.js\":\"f6e395aeb437a053\",\"/knowledge-medium/pr-preview/pr-1936/src/hooks/usePanelLayoutProjection.js\":\"5ac50fb1d619512b\",\"/knowledge-medium/pr-preview/pr-1936/src/hooks/usePendingInvitations.js\":\"f843e81d005f4c75\",\"/knowledge-medium/pr-preview/pr-1936/src/hooks/useRendererRegistry.js\":\"2dc699c62a7b4e8d\",\"/knowledge-medium/pr-preview/pr-1936/src/hooks/useRetainedFieldRows.js\":\"6ed4300ab4e2bd9e\",\"/knowledge-medium/pr-preview/pr-1936/src/hooks/useWorkspaces.js\":\"6201384af8df0fb0\",\"/knowledge-medium/pr-preview/pr-1936/src/lib/utils.js\":\"92e4ad58ac651693\",\"/knowledge-medium/pr-preview/pr-1936/src/main.js\":\"7cb9cd913d218ec5\",\"/knowledge-medium/pr-preview/pr-1936/src/markdown/MarkdownImage.js\":\"867cbc3a9b6332ce\",\"/knowledge-medium/pr-preview/pr-1936/src/markdown/blockSeparators.js\":\"30b4790dc8ae95cc\",\"/knowledge-medium/pr-preview/pr-1936/src/markdown/context.js\":\"7ce8e75b4db33516\",\"/knowledge-medium/pr-preview/pr-1936/src/markdown/defaultMarkdownExtension.js\":\"0b9c3aeca2f2cc18\",\"/knowledge-medium/pr-preview/pr-1936/src/markdown/extensions.js\":\"78ef1df37b9a76f6\",\"/knowledge-medium/pr-preview/pr-1936/src/markdown/renderMarkdownHtml.js\":\"0c6a70ca60a4e7ed\",\"/knowledge-medium/pr-preview/pr-1936/src/minimal-editor.js\":\"057bc347db7996d1\",\"/knowledge-medium/pr-preview/pr-1936/src/paste/armedCut.js\":\"a7152ffe52d735a3\",\"/knowledge-medium/pr-preview/pr-1936/src/paste/captureMediaVerb.js\":\"346551d77430df24\",\"/knowledge-medium/pr-preview/pr-1936/src/paste/clipboard.js\":\"86433078d8d92afe\",\"/knowledge-medium/pr-preview/pr-1936/src/paste/decision.js\":\"ac35be8066dbecfc\",\"/knowledge-medium/pr-preview/pr-1936/src/paste/operations.js\":\"2703f4472b761e21\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/account-header/AccountHeaderItem.js\":\"edc8956ad3f5c5ee\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/account-header/index.js\":\"95c4e93f84480525\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"26329d8a3626c248\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-dispatch-companion/askAgent.js\":\"92291a641adbcc09\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-dispatch-companion/askedStore.js\":\"6a77f9f60af4259f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"7dcaf5f475ad6b02\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-dispatch-companion/chipState.js\":\"f5abf336f3ab34d6\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-dispatch-companion/dataExtension.js\":\"7a92403aa3375037\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-dispatch-companion/index.js\":\"c48f11ac39a590a9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"7623281a49ed1511\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-dispatch-companion/retryAgent.js\":\"84751bd006a46c1f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-dispatch-companion/schema.js\":\"cfa456425a25055a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/AgentTokensDialog.js\":\"8714cb032dfd6f1c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/BridgePairingDialog.js\":\"2ae4aef8cba2013f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/addMedia.js\":\"d133579450005e56\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/agentViews/backlinks.js\":\"33a5b86e9ecec221\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/agentViews/block.js\":\"5f9809558427be74\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/agentViews/context.js\":\"e1eef1699051d6b9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/agentViews/displayIds.js\":\"87462808f5066035\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/agentViews/index.js\":\"ebce793e31d1743e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/agentViews/outline.js\":\"52bbec9c3c9fe279\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/agentViews/properties.js\":\"808508bd65447b0c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/agentViews/refs.js\":\"257191eed989ff8d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"e4c89bb608364b48\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/agentViews/search.js\":\"225aec80ce3bf51c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/agentViews/shared.js\":\"113cb6ae756328c0\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"71af7c043e499f73\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/agentViews/text.js\":\"ab63a361700ebef3\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/agentWrites.js\":\"08d2022f77d198cd\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/authoringCatalog.js\":\"c86d998565549793\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/blockRefTargets.js\":\"2c2b7deae82a8bc9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/bridge.js\":\"022aedadc7bfe7ac\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/bridgeLoop.js\":\"3bb1d8334d22c46e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/changeHistory.js\":\"c4d2798b5d454bfd\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/commands.js\":\"8af611b5485768ef\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/commentsCommands.js\":\"88088daea99a8299\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/dataExtension.js\":\"f1144a8f9a6f5b64\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/dataModelGuide.js\":\"7c8238584c90a124\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/dayPropertyInputs.js\":\"38d8e9a9790ff4d6\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/describeRuntime.js\":\"68f52cebd4126131\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/extensionLint.js\":\"9f9c539a5f065516\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/grainAudit.js\":\"9b12b71d8c4404dc\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/healthCommand.js\":\"d254e1793c422a1c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/index.js\":\"7d2574f710a24102\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/presetIdentity.js\":\"175274bb0b15b187\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"7ee8aaf0120b5076\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/readMedia.js\":\"21b85faa898c3274\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/schema.js\":\"a683b4a99b73480f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/serialization.js\":\"a70a58b1b066403c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/targets.js\":\"f6d81d71ec4f8ea6\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/tokens.js\":\"7f4e00207afe953b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/watchEvents.js\":\"15803d40843dfb17\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/workspaceGuard.js\":\"1d5fa9558e6519b5\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/writeCommands.js\":\"86b4b98273867383\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/alias/AliasCollisionToast.js\":\"f43eabf2d7591d6b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/alias/DuplicateNameBanner.js\":\"0d424a96eca7e641\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/alias/collisionMerge.js\":\"2bbffce686b173e4\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/alias/dataExtension.js\":\"c025803c414068dd\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/alias/index.js\":\"0c8c76d1f9f3dd3c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/alias/mergeCollisionAction.js\":\"d2401fa562cae0a9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/alias/pageStyling.js\":\"97e06cb4388a406d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/alias/rejectionToast.js\":\"d941441b2d1ff4a9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/alias/syncProcessor.js\":\"12ab7140db4262a6\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/actions.js\":\"6e7ef721b031736d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/addComment.js\":\"39286378df4a6aea\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/anchor.js\":\"c76364af425b75b1\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/anchorState.js\":\"ee1eb72125513a6d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/commentCard.js\":\"5f67cddc2c6bcd06\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/commentLinks.js\":\"da4f26752dc967c6\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/commentMoveActions.js\":\"59925e3ef96e54db\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/commentTargetPicker.js\":\"85042c589a1b873a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/confirmThreadDeletion.js\":\"5daf22d35815496b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/container.js\":\"b3c8584c331c23f2\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/dataExtension.js\":\"e9e06a7747ed8c9f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/deleteComment.js\":\"3b2f8796c088df23\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/highlights.js\":\"781b109406df5c9d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/index.js\":\"5d1f7287f0f45690\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/linkedCommentsPill.js\":\"09bf6c4b73f4c1dd\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/margin.js\":\"fe543450a9a2db32\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/marginAnchorLinks.js\":\"740b7709cbe9cdee\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/marginSchema.js\":\"8623e2b391cd094f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/newComment.js\":\"078d0e0e9a395e0b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/placement.js\":\"0673188885040813\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/queries.js\":\"519c40a2ce44c98f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/quotePosition.js\":\"5d0805a5ca10020b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/quotedIn.js\":\"d8caedf820528d8d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/quotedRange.js\":\"9d62594fd92c301d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/rangeRefs.js\":\"62e07d1bd3acebd2\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/readHighlights.js\":\"0d95d1a71444377a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/readSelection.js\":\"3273283cbc3312dd\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/readSelectionUi.js\":\"9a4c882b53c5160e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/reanchor.js\":\"daa6294f21f49290\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/schema.js\":\"c19b3df2bcb22c3f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/scope.js\":\"aaa59434575fd3ec\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/scopeThreads.js\":\"8376c092b47dc169\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/splitRetarget.js\":\"918b624df053db27\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/suggestionCard.js\":\"997c6a373a7a56d2\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/suggestions.js\":\"3362e4a7d7e2ad66\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/summaries.js\":\"c3b29d9d7d607dbe\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/summaryBatch.js\":\"5e1fa22a70d87308\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/surface.js\":\"ab73bca9fbd8ef03\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/threadNavigation.js\":\"9c65f047ffb37261\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/threads.js\":\"a15a2bef92683b2b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/ui.js\":\"74c5dbac203c9574\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/uiStore.js\":\"2c1948eba03517a3\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/app-intents/appIntents.js\":\"458e523eb2ed1679\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/app-intents/index.js\":\"fe5400226e841967\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/app-update-prompt/index.js\":\"fa53fc6ea1722ef7\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/app-update-prompt/status.js\":\"f9fea549bdb163b7\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"98211925b124d954\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/MediaBlockRenderer.js\":\"18b90357778bd23f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/MediaDownLaneReplicator.js\":\"a6a9bfd132c981bb\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/MediaUploadReconciler.js\":\"4a58e3dddd2b022b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/assetDownLane.js\":\"eca53829140fa293\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/assetResolver.js\":\"f188c2c56ec9cec2\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/assetUpload.js\":\"fc638bac964b9095\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/attachmentCleanerIO.js\":\"6f4f7f72e4e0bbd9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/audit/supabaseAuditIO.js\":\"113f8dd1a216c7e9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/blobStore.js\":\"9401a95c5fadbe7c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/browserMedia.js\":\"57c2ebc6994b8e04\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/byteStore.js\":\"3a4e9d9a22d93db0\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/cleanerIO.js\":\"845ed38824eb12b9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/cleanupAttachments.js\":\"2a387c535c8c4d15\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/dataExtension.js\":\"c0f62c718db58c88\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/downLane.js\":\"44e672bea6ecee50\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/index.js\":\"d877c8f60159c15c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/insertImageContribution.js\":\"1390e927cfe89677\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/laneArming.js\":\"ca4c16f1dc1c76c7\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/laneLock.js\":\"718efe3cd14c1c34\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/mediaBlock.js\":\"9cc92136cc6fef1a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/mediaCapture.js\":\"ef41869d51e3dd9c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/mediaLanes.js\":\"6bf329701e4ea3b2\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/mediaViewers.js\":\"1db0a4af9211a45f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/mediaViewersFacet.js\":\"17a1ac0de9727911\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/pasteCapture.js\":\"6e6daa43d0543239\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/resolver.js\":\"65898d4497afbb40\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/retryUploadsAction.js\":\"077deedabcd92a27\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/storagePaths.js\":\"11d98e5811c6ac8b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/uploadDrain.js\":\"91882138815b780b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/uploadLaneStatus.js\":\"09b5f4671d968ebc\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/uploadReconcile.js\":\"871170aca99a113d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/uploadRecovery.js\":\"f633d0b40028a352\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/uploadStore.js\":\"752ec1e031a481de\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/useAssetObjectUrl.js\":\"b6bb2133cfd8cdeb\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"c5563772883a415d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks-view/BacklinksViewSection.js\":\"ea5b3e0450c2099a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks-view/facet.js\":\"f416731f56e98bf8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks-view/index.js\":\"9eb38fbe20e891e6\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks-view/prop.js\":\"52655dadf7d306d0\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/BacklinkFilters.js\":\"e045f9e59d7feabd\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"8c8c2853ea38cce2\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/BlockEntry.js\":\"869c03cce5b09a2a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/LinkedReferences.js\":\"efc5d8e2a274d358\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"0f29bdcef2738489\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/dailyNoteDefaults.js\":\"26c9a5f46074c947\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/dataExtension.js\":\"a149f4b962b31aff\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/edgeExclusions.js\":\"56101eaf54ed3121\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/filterProperty.js\":\"9906297d955aa044\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/index.js\":\"5875859318d8ee7a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"232576248f00202e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/inline-counts/applies.js\":\"cbacf8b23dff8ec0\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/inline-counts/countQuery.js\":\"3feeb5edf233c15d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/inline-counts/expansionStore.js\":\"5f5f1e9a2e10e2dd\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/inline-counts/index.js\":\"fc7f8971bc83bbfb\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"272a3086609091d8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/presentationInvalidation.js\":\"db3ea463b0af0863\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/propertyEditorOverride.js\":\"4b85c1233c77550a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/propertyFilter.js\":\"5e4830e1f778099c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/query.js\":\"360a770a09d7dbe3\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/resolveFilter.js\":\"7f52b6d5e0f100b2\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/sourceBatch.js\":\"59dd1b1c5ca4ee57\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/sources.js\":\"884a7bbb81425986\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/useBacklinks.js\":\"8b072da8c954eaa5\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"dedd43d8dc5df7f0\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/birthday/BirthdayCelebration.js\":\"23e3c067b3515b25\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/birthday/BirthdayOverlay.js\":\"6fc5df46c91d38a2\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/birthday/gate.js\":\"f2fc365c1c5fa83c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/birthday/index.js\":\"5857e9434a5d95b5\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/birthday/wolfTheme.js\":\"3007f10477862e03\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/block-drag/BlockDragLayer.js\":\"4b01a2aa2051b0fb\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/block-drag/dragController.js\":\"5517c94aa9526d42\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/block-drag/dropTarget.js\":\"dba9ce267bfbd445\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/block-drag/index.js\":\"1640dcf3d08a4650\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/block-drag/projection.js\":\"d463c9c86271c347\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/block-info/BlockMetaCard.js\":\"6f330b8b7448c5fe\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/block-info/index.js\":\"d8670ae36cdc8f82\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/block-tagging/AddTagDialog.js\":\"931fa36682052ca9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"6bac02a612ffc2aa\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/block-tagging/TagNameIssueHint.js\":\"0eeb91d8c4ccff54\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/block-tagging/addTagAction.js\":\"9c75c9bc869e91da\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/block-tagging/appendTag.js\":\"9bb2a0f69e436a50\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/block-tagging/config.js\":\"b59a38571fd7699f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/block-tagging/dataExtension.js\":\"100f2ec2029f96e3\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/block-tagging/index.js\":\"b10ea7a54d17d98d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/block-tagging/propertyEditorOverride.js\":\"2d5305c920f0570a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/breadcrumbs/BreadcrumbList.js\":\"9dcba1f5c60d316d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"bf00375c19859f48\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/breadcrumbs/Breadcrumbs.js\":\"6709f25b151d97bb\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"938a42b1fcc3dd14\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"af9af02d1b7b4938\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/breadcrumbs/index.js\":\"bd996623ba71cd6f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"776eb7ed8d04b554\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/character-counter/CharacterCountItem.js\":\"c25d9393bb5864b7\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/character-counter/ProfilePropertyEditor.js\":\"762b2bea91ab3b83\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/character-counter/actions.js\":\"45a322384f500829\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/character-counter/blockType.js\":\"33fc718919071c9f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/character-counter/charCount.js\":\"09304a8967899df5\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/character-counter/dataExtension.js\":\"07cf12c66e07babe\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/character-counter/index.js\":\"47e82b2c1166b14a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/character-counter/profiles.js\":\"83b488649d5ffa88\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/character-counter/properties.js\":\"523d50a221cbebbb\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/character-counter/subtree.js\":\"8b10827be270cdda\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/character-counter/textCounts.js\":\"00c0fd088f947c81\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/colemak-keybindings/index.js\":\"431450bc92c30ef1\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/command-palette/CommandPalette.js\":\"8dd7cbe324f60f34\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/command-palette/HeaderItem.js\":\"844743a234907a61\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/command-palette/context.js\":\"cedd373acae31557\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/command-palette/index.js\":\"bba4593d668fa706\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/command-palette/selection.js\":\"04ecbab476c518d5\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/command-palette/toggleStore.js\":\"8781bc03252090bb\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/command-palette/useCommandPaletteActions.js\":\"d2d5115f080d657d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/contributors/ContributorBadges.js\":\"e7ec915b883e42b4\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/contributors/ProfilePicture.js\":\"c0fb4f373772bf06\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/contributors/author.js\":\"e70b9fcb7aff8992\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/contributors/codeMirrorExtensions.js\":\"da4be8b90332727a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/contributors/dataExtension.js\":\"e055203f446d256e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/contributors/index.js\":\"bf3d9d8c434d5f93\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/contributors/mentionAutocomplete.js\":\"d632823433cbc731\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/contributors/processor.js\":\"8bd97f6d610cacfa\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/contributors/profiles.js\":\"6b75568fc8a5c397\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/contributors/queries.js\":\"6f442e6d8ee54b6f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/contributors/schema.js\":\"eb1835aa31df576f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/contributors/useCommentAuthor.js\":\"76d09f4340c21dfd\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"590688feb2438e51\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/cursor-follows-scroll/followOrigin.js\":\"a061e5c56f1b1131\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/cursor-follows-scroll/index.js\":\"09a03ebcbef7edd5\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"6b661dca5b3307be\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"29cfc2d55ebf0938\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/CalendarGrid.js\":\"500f03167486cabc\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/DailyNotePicker.js\":\"a437d93fdf7438d9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"2bdc652d3b134ae1\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/DateNavDecorator.js\":\"4d721556dd0ac6c8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/DateScrubOverlay.js\":\"9f2a5c3b291b515b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/DayPropertyControl.js\":\"702625ff583772ac\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/DayValueReferenceControl.js\":\"d0608cef3ec20d7d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/HeaderItem.js\":\"b83ce42ba080354c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/ReschedulePicker.js\":\"b972bfaadae22823\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/SpreadDatesDialog.js\":\"9a7fc8745a2c8497\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/actions.js\":\"1c0bda21b11523d1\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/blockDateAdapter.js\":\"ac36f53789bbcf5b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/calendar.js\":\"1324b04ad89bc449\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/dailyNotes.js\":\"f4b6d51239743ed9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/dataExtension.js\":\"2833a31a80b014cb\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/dateScrubActions.js\":\"1666d3114d7c3d5d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/dateScrubGesture.js\":\"f3c7d61f79620c8a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/dateScrubGestureActions.js\":\"88c309e194d94b6a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/dateScrubRecognizer.js\":\"f4988f257e589cb9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/dayProperty.js\":\"1eb0cc26abb9ed50\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"e7659413700b2e19\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/deletionGuard.js\":\"d30734c3c5326f3c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/dueQuery.js\":\"d55b1488bc2e4df8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/index.js\":\"af176e8eb59783d3\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/landing.js\":\"8cffb9b22cb35af5\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/localSchema.js\":\"31f41e2d04176744\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/referenceDateAdapter.js\":\"ffc506be34b9bed4\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/rescheduleAction.js\":\"3f1dd2c07707aae8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/schema.js\":\"7c1baff06eb9d27e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/spreadBlockDates.js\":\"a412b77de0fb13d4\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/spreadDatesAction.js\":\"189144df0fa47446\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/today.js\":\"8f541f65e98a3327\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"d5e348a8121d649a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"72c9600c545d0184\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/data-integrity/audit.js\":\"004eb57b99b13bce\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/data-integrity/auditAction.js\":\"cb2a8d5760ffc784\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/data-integrity/auditRanges.js\":\"ca5b9d4e5b413c04\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/data-integrity/diagnosticsSource.js\":\"d46e405491ca8a40\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/data-integrity/divergenceScan.js\":\"1499e52f84e2704f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/data-integrity/index.js\":\"57f4c00d5d266582\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/data-integrity/propertyChildrenChecks.js\":\"4c8b702a8e3e074a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/data-integrity/referencesMirror.js\":\"4bc15b92d346c919\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/data-integrity/rowJson.js\":\"0976ee56512eff85\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/data-integrity/schedule.js\":\"d04ad2ebe2da2130\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/data-integrity/store.js\":\"3c433af9b830a0d1\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/db-maintenance/action.js\":\"ba97b27d66b1ea56\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/db-maintenance/index.js\":\"e9b9d53270d7c9a8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/db-maintenance/plugin.js\":\"8f7d43089a15b99c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"b03a5677bf03ba7e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/db-mirror/actions.js\":\"6b9da3a812f4438f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/db-mirror/changeMarker.js\":\"0a00ca37e0f2710a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/db-mirror/diagnostics.js\":\"fd58fab7888cf1c9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/db-mirror/fileSystemAccess.js\":\"3b339fcf81b24743\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/db-mirror/filenames.js\":\"1463818bf139bcb1\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/db-mirror/index.js\":\"f8e0012630ccd35a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/db-mirror/mirror.js\":\"8ff0c61c0e3e94f5\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/db-mirror/runLock.js\":\"4796cd9dce1eac9f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/db-mirror/runtimeHealth.js\":\"0466cc40aced98d8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/db-mirror/schedule.js\":\"8953a5292c15f5cb\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/db-mirror/store.js\":\"3a87290cbb2f9038\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/default-themes/index.js\":\"adef2cf9880d1c11\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/default-themes/themes.js\":\"af0979a7227256d6\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/diagnostics/facet.js\":\"b41f8120be9d336a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/diagnostics/useDiagnostics.js\":\"fe3c329ac9c52c93\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/extension-prompts/dismissals.js\":\"75ba2f04fccc619c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/extension-prompts/index.js\":\"e6f8eb75cd8e5b05\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/extension-prompts/status.js\":\"0f5dcd53f0c04719\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/extension-prompts/store.js\":\"defd77f13f286bd4\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"6771da1c519efce0\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/extensions-settings/ExtensionsSettings.js\":\"bb59ddab19f42356\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/extensions-settings/actions.js\":\"3145804c8b9fd56c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/extensions-settings/config.js\":\"d4b01a38f0490958\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/extensions-settings/dataExtension.js\":\"b4277e6a6d769c3a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/extensions-settings/effect.js\":\"105da3f1b72a3b46\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/extensions-settings/index.js\":\"593d3b1ea9a7238a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/extensions-settings/propertyEditorOverride.js\":\"2bb0e49b1624bf6c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/extensions-settings/useToggleTree.js\":\"f5a823279f4ef436\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/extract-type/ExtractTypeDialog.js\":\"2decce86d309da65\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"3e6fe60539efcff9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/extract-type/PropertyShapePicker.js\":\"94c64c5d5d322951\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/extract-type/action.js\":\"e6902f657c63b97c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/extract-type/index.js\":\"ab2343786e84e6de\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/find-replace/FindReplaceDialog.js\":\"26ea3f1cebdc58ed\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/find-replace/HeaderItem.js\":\"e940bb3cec427bb0\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/find-replace/dataExtension.js\":\"51373406e44ac1e8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/find-replace/index.js\":\"3ec61e03e1eb4773\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/find-replace/search.js\":\"d78d29ef52ce7b44\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/find-replace/toggleStore.js\":\"8869bfc5f17e4293\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/LocationPropertyEditor.js\":\"c34b76e29f2c10dc\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/MapView.js\":\"fd3e889bc1c9676f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/blockTypes.js\":\"a5cd7dc5143455c0\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/codeMirrorExtensions.js\":\"14a95c87b14036ca\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/createOrFindPlace.js\":\"45a508270a317391\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/currentLocation.js\":\"e2652bd5a35d4a09\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/dataExtension.js\":\"d3322e5e23f35ad8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/geoContentDecorator.js\":\"2b0fc7a12e8c3198\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/googlePlacesClient.js\":\"f45a9a657612c0d1\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/index.js\":\"8f877e512de56cb2\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/locationsPage.js\":\"425448833fa015e0\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/mapViewport.js\":\"500c395a78d708a6\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/pickCurrentLocation.js\":\"8dabd3db580163eb\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/placeAutocomplete.js\":\"0195f219ce24dd1f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/placeNameCollision.js\":\"16ad1b3a6a569b77\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/properties.js\":\"1f42d6e2a9876a20\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/propertyEditorOverrides.js\":\"4ccce2ca529f629f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/query.js\":\"b8a81e8a62cf6c44\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/usePlaceSearch.js\":\"300c1b399ab3922d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"bf4e625c692dc55c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"536c9c409ecad480\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"678db78c0b2c9add\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/grouped-backlinks/config.js\":\"b513bddb39712d73\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/grouped-backlinks/dataExtension.js\":\"17578a5a6fb4adbe\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/grouped-backlinks/facet.js\":\"87419949ff033f79\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/grouped-backlinks/grouping.js\":\"cac32f0f17ec4b09\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/grouped-backlinks/index.js\":\"7bf014b0eb3c417a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"62f56cf602104582\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/grouped-backlinks/query.js\":\"1b953ba5a11dd23c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/grouped-backlinks/resolveConfig.js\":\"a8a4e31e46c5ad8d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"a5f0a6ae28673421\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"70abd0fe96c63dcf\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/html-document/HtmlDocumentContent.js\":\"29a2060f1c6327b4\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/html-document/HtmlFrame.js\":\"4bb57f5678aaa555\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/html-document/actions.js\":\"5e0938ff4b0494f6\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/html-document/blockType.js\":\"cfa7fa1e8e01c58d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/html-document/confirmRunScripts.js\":\"d1f9aa05f99eb051\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/html-document/dataExtension.js\":\"52f6bd7341483e64\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/html-document/frameAnnotations.js\":\"399d0d1f58bac5e8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/html-document/frameDocument.js\":\"a4b2376c96da3b44\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/html-document/frameTheme.js\":\"d4c8d3c7930037e9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/html-document/index.js\":\"60d29450abfbb793\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/html-document/scriptConsent.js\":\"c56b5d73889ca2eb\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/html-document/sourceMap.js\":\"dd89a2a7c7b87e97\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/html-document/useDocumentScripts.js\":\"1a0ff0a9ce35f984\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/interaction-metrics/index.js\":\"5dc51c515ab6f86e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/interaction-metrics/record.js\":\"78c292aa087e1f57\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/interaction-metrics/recordStore.js\":\"06335a9148c1fa4b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/interaction-metrics/responsiveness.js\":\"37df6f3995cee5d1\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/interaction-metrics/schedule.js\":\"7a2536445c07e72b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/interaction-metrics/sessionContext.js\":\"699c2c807f1a9eb1\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"12a9ba7d9ab59cfc\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"43ee608649ad6927\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/keybindings-settings/actions.js\":\"dc9e7d5a47467f59\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/keybindings-settings/config.js\":\"67a17078a15d8983\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/keybindings-settings/dataExtension.js\":\"068406a501330237\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/keybindings-settings/effect.js\":\"64e60f540d1d3d8d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/keybindings-settings/index.js\":\"ee2790b32f9844bb\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/keybindings-settings/keyCapture.js\":\"ed8f1bc4eda71f6b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/keybindings-settings/overrideStore.js\":\"c26504ba7e3601d8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"cacb8ba065a62ff4\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/left-sidebar/HeaderItem.js\":\"8f799c994e3515f5\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/left-sidebar/LeftSidebar.js\":\"e321f0c2c656feed\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/left-sidebar/actions.js\":\"8074a6a38aa06eee\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/left-sidebar/facet.js\":\"4defcde6625a5554\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/left-sidebar/index.js\":\"6e87929fcfe94bab\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/left-sidebar/shortcuts.js\":\"2587234b3997d8dc\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/left-sidebar/toggleStore.js\":\"a0d23976e4cca8fd\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/merge-blocks/MergePicker.js\":\"664f09b0b568e96b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/merge-blocks/index.js\":\"dcb1ca6cd9169da8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/merge-blocks/mergeAction.js\":\"191e8302535ae8bf\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/merge-blocks/strategy.js\":\"0d393185db2dd81e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/mobile-bottom-nav/Button.js\":\"9ba242990ca50924\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"5034be89451f6062\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/mobile-bottom-nav/defaultItems.js\":\"020371a6399c488f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/mobile-bottom-nav/facet.js\":\"5207efba022a4b69\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/mobile-bottom-nav/index.js\":\"84ebf045816862c7\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"ba6e10c88fc56066\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/mobile-keyboard-toolbar/actions.js\":\"8563ff6d9d35ed9e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"36600e508cdd6d49\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/mobile-keyboard-toolbar/facet.js\":\"5bb947969c19486c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/mobile-keyboard-toolbar/index.js\":\"5f912878c94cb9f7\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/move-blocks/MoveDestinationPicker.js\":\"b1f9402efd5c276a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/move-blocks/blockSubtreeMembership.js\":\"ce24804ea69670b9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/move-blocks/contextMenuItem.js\":\"d7fd5de13d583a5f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/move-blocks/index.js\":\"c061b36d005573cf\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/move-blocks/moveAction.js\":\"0244cb01f75c5abc\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/move-blocks/moveBlocks.js\":\"a7794830b39def48\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/move-blocks/selectionAfterMove.js\":\"07df73010a163137\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/onboarding/TutorialBanner.js\":\"1dc47a6bc388313e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/onboarding/action.js\":\"6bb522334b2252d5\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/onboarding/bannerDismissal.js\":\"083dbe622f9c1e9b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/onboarding/documents/cheatSheet.js\":\"8cfe53fdf27cf1f1\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/onboarding/index.js\":\"1fd597c1359d4d8b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/onboarding/keys.js\":\"68282686540ac332\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/onboarding/landing.js\":\"5a578003aef14a7a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/onboarding/outline.js\":\"047a466e1d5fbd9f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/onboarding/seed.js\":\"6d3c99a827930133\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/perf-monitor/PerfTrendDialog.js\":\"63c9a8a2308eae94\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/perf-monitor/analyze.js\":\"d9172aa2c1f715c6\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/perf-monitor/diagnosticsSource.js\":\"b18e6fdad0b4b284\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/perf-monitor/index.js\":\"513e307a25436bc6\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/perf-monitor/load.js\":\"b6f73ead2dea0f11\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/perf-monitor/monitorRun.js\":\"849bc3b32acaea1d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/perf-monitor/schedule.js\":\"fb37710451dabe4d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/perf-monitor/series.js\":\"74290e0bfd4d6a2d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/perf-monitor/store.js\":\"d4d31176279ec418\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/perf-monitor/trendAction.js\":\"325958bd7c6a810a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/perf-monitor/verdict.js\":\"5dbbe634d0b6915d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/plain-outliner/clickToEditAction.js\":\"e5476692805585f0\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/plain-outliner/index.js\":\"15c95ce519e49aba\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/plain-outliner/interactions.js\":\"0ba65363f6c1b582\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"927386ee90529288\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/properties-migration/MigrationGate.js\":\"af03d3009f16849d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/properties-migration/MigrationGateDialog.js\":\"326822caa31ed787\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/properties-migration/action.js\":\"2c4d514217d66686\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/properties-migration/index.js\":\"0d498310bff3b110\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/properties-migration/localRunMessage.js\":\"eab61576e788e3a1\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/properties-migration/plugin.js\":\"6b3a12352bc2822b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/properties-migration/progressReport.js\":\"edd499657caf17e8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/properties-migration/sweepProgress.js\":\"a5a57739c3d51775\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/property-rows/FieldRowRenderer.js\":\"713972003b26bd7b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/property-rows/ValueRowRenderer.js\":\"f2ca2584a18ab738\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/property-rows/actions.js\":\"59f0357c280850fa\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/property-rows/autocomplete.js\":\"042563787f53a239\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/property-rows/fieldRow.js\":\"5e1b4d932e896020\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/property-rows/index.js\":\"5df58c122456bd91\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/property-rows/referenceWarning.js\":\"35997325acb9e92f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/property-rows/valueAutocomplete.js\":\"d6b6f2a9e7a250e6\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/property-rows/valueSchema.js\":\"9ca6791f931edc9c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/quick-find/HeaderItem.js\":\"3a4e1dce641d6488\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/quick-find/QuickFind.js\":\"ed2dc4697e292150\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/quick-find/index.js\":\"f892b80f1430383f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/quick-find/recents.js\":\"c8ae5e10f6a4eea4\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/quick-find/resultItems.js\":\"c574790a2be054d4\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/quick-find/selection.js\":\"3edfece835a1373b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/quick-find/toggleStore.js\":\"10c45ac5196295e2\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/recents/HeaderItem.js\":\"d9838a47ff20cb44\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/recents/RecentsPageBlockRenderer.js\":\"fa91629cd047d90c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/recents/grouping.js\":\"c4182e5c8e30a5d8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/recents/index.js\":\"1fdd5d8b4f312f41\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/recents/target.js\":\"d06770a781ccfe7b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/codeMirrorExtensions.js\":\"6a46b15675a5379d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/contentPrefill.js\":\"70434056ea747773\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/dataExtension.js\":\"bd235e8881f007ed\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/index.js\":\"7b6e84fbf4ee7642\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"09ea60a8bf630d1b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/invalidation.js\":\"e33708c4e2b3c983\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/localSchema.js\":\"84373a62bda78d73\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/markdown/blockrefs/index.js\":\"e1993e68ba31ef54\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"2ffabc93a7f16266\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/markdown/index.js\":\"4706ecab277c2c48\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/markdown/referenceNode.js\":\"47a9bc973643b81f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/markdown/remark-reference-occurrences.js\":\"e87712d0f0b5c328\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"97f7f938d98c521c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/markdown/wikilinks/index.js\":\"f1c7a66d6d92477a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"1e80799f8283a024\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"dad503b37ffeae9a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/mergeRetargetProcessor.js\":\"5c2e2326ef9edff9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/parseFence.js\":\"93de9aff1eb9a65d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/referenceParser.js\":\"be7c3b144456ca3d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/referenceProjection.js\":\"d83a637b1b606551\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/referencesProcessor.js\":\"f77a1e3915564fa6\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/renameProcessor.js\":\"7f87ea326ed561c9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/spanReplacement.js\":\"a445159301c522ec\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/rich-paste/htmlToOutline.js\":\"85e7353c45811179\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/rich-paste/index.js\":\"f22b217b4a0c7569\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/rich-paste/normalizeClipboardDom.js\":\"4dea8e9aa11230e8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/rich-paste/pasteDecision.js\":\"0446fe754d77e529\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/action.js\":\"8a48b091260dad48\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/blockIds.js\":\"a57e7b7ca3cfc42b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/content.js\":\"0302632740d680e8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/effect.js\":\"78b4de62646a2580\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/ids.js\":\"c608a4fffab096f4\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/import.js\":\"6a3969bc00b20cdc\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/index.js\":\"4b04f9c2c9467766\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/plan.js\":\"f38893ab0c0940bc\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/plugin.js\":\"adf80d4041167c0c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/promotion.js\":\"7761299ffe11b405\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/properties.js\":\"5e6ef25aa403099a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/references.js\":\"6bdc288aa62b4dc5\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/report.js\":\"030781247dcce0ba\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/roamMemo.js\":\"d5ae58212ebf91cc\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/runtime.js\":\"b1d190f67a50a06b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/schemaReconciliation.js\":\"33b6ee5d6ae3e7fd\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/srsMarkers.js\":\"c08a60abba32ff48\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/todo.js\":\"b822c85b95a3e02c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/typeCandidates.js\":\"867ad46d327a6b26\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/types.js\":\"69f73d86a48b5d24\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/search-health/index.js\":\"cfa24d8ba1eea1d3\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/search-health/store.js\":\"eec67a66aab55dc0\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/shortcut-help/HeaderItem.js\":\"d7e5b3c3adb7dc37\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"264e935bf7d8588e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/shortcut-help/index.js\":\"f605729608785090\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/shortcut-help/model.js\":\"2f5d72b2433dfc0b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/shortcut-help/toggleStore.js\":\"2261045ce9f13926\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/shortcut-help/useKeyInspector.js\":\"7a984ec855c3d7c2\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"7d9b1756652deeb1\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/spatial-navigation/ShellDecorator.js\":\"360feb422af6e7ab\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/spatial-navigation/actions.js\":\"38bc110026492235\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/spatial-navigation/exclusionsFacet.js\":\"7f03f4e486080d53\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/spatial-navigation/index.js\":\"bb47ebebcf34ba1b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/spatial-navigation/shell.js\":\"19d55a94a8082c74\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/spatial-navigation/surface.js\":\"9bec913f0a7aecd3\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/spatial-navigation/walker.js\":\"323e78b4ff11bd45\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-rescheduling/RescheduleToast.js\":\"1f6b8b49178b0d88\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-rescheduling/dataExtension.js\":\"d81988d02376b420\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-rescheduling/index.js\":\"167d610df772ba20\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-rescheduling/indicator.js\":\"9c3f3a2dec100444\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-rescheduling/moveSrsState.js\":\"20b27620891ba6f5\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"c532b9b48d3ed60b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-rescheduling/scheduler.js\":\"71121fdd0f3a50fa\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-rescheduling/schema.js\":\"49e1c09859f75483\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"c129468110931566\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-rescheduling/srsClipboard.js\":\"a8e9fcc50364658e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"ee678301b3867a77\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-review/DailyNoteReviewHint.js\":\"8f53f598f497643c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-review/DeckPicker.js\":\"a199a7eef7a98b94\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-review/ReviewControls.js\":\"f9c839c6489eff98\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-review/ReviewDeckRenderer.js\":\"04cce0284a229818\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-review/ReviewSession.js\":\"670fc27c25153939\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-review/actions.js\":\"75fa4e90c52cd44f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-review/archive.js\":\"671a1c2c2e0485fd\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-review/dataExtension.js\":\"8682fb33a5231595\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-review/deck.js\":\"4fe4ca118a03e7ef\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-review/dueQuery.js\":\"7a68fcfb22e8666d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-review/gradeDecision.js\":\"4770563f592c46cf\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-review/index.js\":\"5dbcc07b39dd3101\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-review/keyHints.js\":\"c0e64a0cfb23618a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-review/reviewCardLayout.js\":\"397823740984b1cf\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-review/reviewProgress.js\":\"e561e21d38c3fbd8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-review/schema.js\":\"df1933a2ff2cad4a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-review/useDueCards.js\":\"ad06d5ecb99cb595\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/startup-metrics/index.js\":\"7256fc4e78249b45\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/startup-metrics/record.js\":\"8840e37bd025b88b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/storage-persistence/index.js\":\"5211c7ebf2c0f299\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/storage-persistence/persistenceStatus.js\":\"f600a12a730fc98b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/storage-persistence/requestAction.js\":\"d559680ca46574f0\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/supertags/TypeChipsDecorator.js\":\"c0802792c518bd2e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/supertags/codeMirrorExtensions.js\":\"a5ae86152feb934f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/supertags/index.js\":\"21e260e8e4f6f7e7\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/supertags/typeAutocomplete.js\":\"2eff1da4dbacd212\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"971d1e92afa95ba0\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/swipe-quick-actions/actions.js\":\"0b4a131e507ec4ca\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/swipe-quick-actions/anchor.js\":\"ddc8bf62995e1e58\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/swipe-quick-actions/events.js\":\"765804455214b9c8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/swipe-quick-actions/gestureActions.js\":\"894e0531e39779cc\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/swipe-quick-actions/index.js\":\"7841438453aad38d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"ea1f837041ddf899\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/sync-metrics/collect.js\":\"a0154b5f00b026f9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/sync-metrics/index.js\":\"1447a38de975ab2b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/sync-metrics/record.js\":\"c5bad2a7ee5e34c9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/system-status/RejectionDialog.js\":\"f97ac1b2e2e4c973\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/system-status/SystemStatusHeaderItem.js\":\"f0882290c2e2d6b8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/system-status/index.js\":\"3ed61771d20e7e94\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/system-status/model.js\":\"ee10e8b0706e2335\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/system-status/queueCounts.js\":\"50330df7ce0187bb\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/system-status/rejectedHelpers.js\":\"2e5f2f770fa27d4f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/system-status/rematerializeAction.js\":\"0bb8e607b29659a0\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/system-status/useHysteresis.js\":\"393f849dc5a7ef6b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/ColumnHeaders.js\":\"41f4bd1def210283\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/QueryUi.js\":\"cfb5f6b07785afa8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/TableLayout.js\":\"cac07dbd2688a8b1\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/actions.js\":\"6623a9612e078a55\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/cellEdits.js\":\"c0e29c41717d95f6\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/childrenViews.js\":\"6f460ff025572630\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/columns.js\":\"5068c8e2ba11f7df\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/controller.js\":\"db0fc1fa6a3f48a9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/convert.js\":\"24a4487b8d9eb5e6\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/dataExtension.js\":\"789522cc5539664d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/index.js\":\"c05feba43335df59\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/keys.js\":\"e8b675be0a3d4d0f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/model.js\":\"fce887d370498489\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/query/QueryText.js\":\"b46a938aba9b2d5a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/query/backfill.js\":\"4bf98f3551ce39f8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/query/completion.js\":\"c6180d54f1dde24d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/query/format.js\":\"e3082dee040e0b89\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/query/parse.js\":\"ba44134dffc132c2\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/query/queryValue.js\":\"45883acb21f00141\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/query/registrations.js\":\"62f8f1f6302f5183\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/query/source.js\":\"bf172bfd8569cf98\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/registry.js\":\"d6e76121ee9faa54\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/rowGutter.js\":\"36893bbcc39068bd\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/rowVerbs.js\":\"b767a379010fa462\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/schema.js\":\"fdf8aa23b364a3cd\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/sort.js\":\"751b87a2d136e74d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/theme-toggle/effect.js\":\"7b44d2bc47df27d9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/theme-toggle/index.js\":\"d216ff135f41876b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/theme-toggle/theme.js\":\"0fb3fe5acdcb5dc8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/todo/actions.js\":\"cf9bb263fe497c38\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/todo/dataExtension.js\":\"674800cd81de8455\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/todo/index.js\":\"e14d5d331d57dcb5\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/todo/schema.js\":\"00961f44b4a9fb42\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/touch-selection/TouchSelectionLayer.js\":\"f903f6da5dba6353\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/touch-selection/actions.js\":\"cf471779eea43714\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/touch-selection/defaultItems.js\":\"d0c81d1dbca8be9e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/touch-selection/facet.js\":\"1706db28c2196208\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/touch-selection/holdRecognizer.js\":\"e351b46d8aa60f1a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/touch-selection/index.js\":\"a80fb26e23b66b92\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/update-indicator/UpdateIndicator.js\":\"1923a34088016c4a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/update-indicator/index.js\":\"c7b116010597b071\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/update-indicator/loadTimes.js\":\"b6872f8f48a7a6ab\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/video-player/VideoNotesRenderer.js\":\"a61ac16fff4e3477\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/video-player/VideoPlayerRenderer.js\":\"1ab74a7eb3ddb596\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/video-player/VideoTimeStamp.js\":\"8ca59defd398e726\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/video-player/actions.js\":\"32fe2614ad4b3aff\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/video-player/index.js\":\"32eacf87a1b72aed\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/video-player/markdown.js\":\"77db7ddcfbea0430\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/video-player/notes.js\":\"7b9e579534f957f3\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/video-player/registry.js\":\"a2b0123adce3587b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/video-player/remark-timestamps.js\":\"6520027e4291d2b9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/video-player/view.js\":\"1a1170c079a5cdfe\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/vim-link-hints/LinkHints.js\":\"e1153661fc2e51dc\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/vim-link-hints/index.js\":\"e97a80b6ce9d256e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/vim-link-hints/model.js\":\"9a320e44bf51b3b6\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/vim-link-hints/settings.js\":\"9508ddc93a2ec9d0\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/vim-normal-mode/actions.js\":\"e102eccd4f9734e8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/vim-normal-mode/index.js\":\"63112deeeaa8a704\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/vim-normal-mode/interactions.js\":\"111ed31d0d3a3484\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/workspace-header/index.js\":\"279c0fa048c18962\",\"/knowledge-medium/pr-preview/pr-1936/src/registerServiceWorker.js\":\"7666a596338b7aff\",\"/knowledge-medium/pr-preview/pr-1936/src/requestPersistentStorage.js\":\"1bf59b06235e63b4\",\"/knowledge-medium/pr-preview/pr-1936/src/services/authRequestDeadline.js\":\"275e85a20e8a3c67\",\"/knowledge-medium/pr-preview/pr-1936/src/services/authStorage.js\":\"7740b55ecf9b2f98\",\"/knowledge-medium/pr-preview/pr-1936/src/services/powersync.js\":\"61412e57f9d2c1e9\",\"/knowledge-medium/pr-preview/pr-1936/src/services/supabase.js\":\"32c29f69f5167fd0\",\"/knowledge-medium/pr-preview/pr-1936/src/services/uploadErrorClassifier.js\":\"94badd277e52d47e\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/ActiveContexts.js\":\"08dc93e42bbd5a4f\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/HotkeyReconciler.js\":\"bb129f6f0ba9ed5c\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/WipeLocalDataDialog.js\":\"43c8fddc735e5abf\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/actionDispatch.js\":\"0d9a7c1468e8e6a6\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/actionKeyHints.js\":\"c9060358e479a2e1\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/actionRefItems.js\":\"49d4b3df1942aa8b\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/applyKeybindingOverrides.js\":\"e5e5cd683529792b\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/blockActions.js\":\"44a2a25330ec3be1\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/blockMergeGesture.js\":\"00253ead1d1abf3d\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/canonicalizeChord.js\":\"8d49aa973ace06af\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/defaultContexts.js\":\"7e1d3ff1094d324b\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/defaultShortcuts.js\":\"4fc32735a9e29119\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/effectiveActions.js\":\"e5cf57f65ad2318f\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/formatChord.js\":\"903ca988a04625c1\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/gestureAction.js\":\"fce1fdbbc1ff32c4\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/gestureBinding.js\":\"6c51f790a74fd701\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/holdRegistry.js\":\"75473a7a10791e69\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/keybindingConflicts.js\":\"9974540f8fbcda01\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/keybindingOverrides.js\":\"061c93dbd9e0fe4a\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/pointerAction.js\":\"fdc56afb4f775dd3\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/resolve.js\":\"8adb1d0f51431403\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/runAction.js\":\"013630671cd9f24f\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/sequenceMatcher.js\":\"31bc563e76fa91eb\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/types.js\":\"b228a03e03029f75\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/useActionContext.js\":\"7f4cc0abdea95e3f\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/useActionDiscovery.js\":\"cf236bf0ff0f79a3\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/utils.js\":\"20d8c809f734bcc0\",\"/knowledge-medium/pr-preview/pr-1936/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1936/src/sw/bootStore.js\":\"b26f2f2e944bbcb4\",\"/knowledge-medium/pr-preview/pr-1936/src/sw/previewDatabases.js\":\"70c293e3aa801d41\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/byteTransform.js\":\"38e05c42ef91093c\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/attachmentCleaner.js\":\"ce94d763bfcead2c\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/bundle/attachmentParts.js\":\"440be8dd16c51b7b\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/bundle/bundleParts.js\":\"887354095c70e521\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/bundle/bundleRecord.js\":\"fb392a94b47da372\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/bundle/manifest.js\":\"1515eaac51fec537\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/bundle/takeBundle.js\":\"2debeb58bec6545c\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/bundle/verifyBundle.js\":\"75d3889179f64de7\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/cleaningStage.js\":\"8590d6ca199eb8ab\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/conversionKey.js\":\"4585601d4ab77c20\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/conversionServer.js\":\"21eb2e742e310359\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/flip.js\":\"78eeb479a34d996a\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/flipAttempts.js\":\"b8fa697eb4e7f72a\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/pages.js\":\"6314ec4b9c3edff6\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/preflight.js\":\"3345cfcdfd983268\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/reseal.js\":\"9bccbac1e14a04e6\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/runConversion.js\":\"2f3dc67512f09381\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/runLock.js\":\"c6994d4e30ef0462\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/sealing.js\":\"0fb775f3a3ffc048\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/sealingStage.js\":\"fd8757734e29a4ea\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/stage.js\":\"0800b38eb2d34cd6\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/verifyReseal.js\":\"e6ea093610aaa4e6\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/crypto/aad.js\":\"a99cd25f20899d08\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/crypto/aead.js\":\"34a32c24e03c807e\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/crypto/base32.js\":\"a2e2d958283d88fe\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/crypto/base64url.js\":\"e806b3d4b125bd33\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/crypto/binaryEnvelope.js\":\"e01c76549754ed1d\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/crypto/byteAead.js\":\"f0191ede96868bbc\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/crypto/canary.js\":\"e4c647dc65b67c87\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/crypto/contentHash.js\":\"6bb7241140353a18\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/crypto/contentKey.js\":\"6926586592a2f5c1\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/crypto/derivedIdNamespace.js\":\"06de91d44afef4ad\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/crypto/envelope.js\":\"61d48979f4ee76bb\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/crypto/hex.js\":\"656f8e2b70b1b843\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/crypto/sha256Hex.js\":\"57b264076c8fa774\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/crypto/workspaceKey.js\":\"a0d7c15fc61f3ec6\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/keys/conversionState.js\":\"2b29c33230af8dcc\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/keys/flows/createEncryptedWorkspace.js\":\"6af55c86b20cc52b\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/keys/flows/pastedKey.js\":\"65f3bc92d38f070d\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"199feceff9180c87\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/keys/flows/upgradeWorkspacePin.js\":\"c2426f297fc68eac\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/keys/keyStore.js\":\"4bba0418c78c762c\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/keys/mintWorkspaceKey.js\":\"4e5470b883af9c8c\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/keys/modePin.js\":\"60e7feefe04a9da2\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/keys/openWorkspaceKeys.js\":\"485b21103306f510\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/keys/resolveWorkspaceEntry.js\":\"74b441460ddfdf14\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/keys/resolver.js\":\"01cce7deebeb1bba\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/keys/workspaceAccess.js\":\"3f6b5cf00ace8ae0\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/transform.js\":\"caf10c0b67f8291c\",\"/knowledge-medium/pr-preview/pr-1936/src/themeBootDefaults.js\":\"5ac4f8a23d23b2eb\",\"/knowledge-medium/pr-preview/pr-1936/src/types.js\":\"b561b973892c78e5\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/ClientLocalSettings.js\":\"50fee96bfb0739c2\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/abortableSleep.js\":\"30d964df0b122bba\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/array.js\":\"b21c74534517254b\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/backlinkAutocomplete.js\":\"d28b030c2d1efc77\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/blockCrumbs.js\":\"33080d8c330cd420\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/blockrefAutocomplete.js\":\"cbb15b554ed8221f\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/cadencedIdleJob.js\":\"fc64aa78c81b0e1b\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/callbackSet.js\":\"9406f89bac9783ba\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/clientId.js\":\"592c2e0908370bd0\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/codemirror.js\":\"7aa7e3ac466d2a85\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/codemirrorCompletion.js\":\"cc5865a23af55260\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/copy.js\":\"77b61e3651919fd5\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/dailyPage.js\":\"e27302a9f5711f62\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/dbForensics.js\":\"ca6a5dd8bec1b926\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/dbForensicsHooks.js\":\"f9e5b5f2cda2a2df\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/deleteBlockThroughUi.js\":\"58a9eb9799d4d5cb\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/dialogs.js\":\"81ee134d08d8e8df\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/dom.js\":\"184fc65b90a93ee7\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/downloadBlob.js\":\"edb82c514ccd72c4\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/drawnWalk.js\":\"6c6a4e56cec2d939\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/exportSqliteDb.js\":\"bd7945633b506869\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/fileSystemAccess.js\":\"7f40829408773a64\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/flipSlide.js\":\"538442b41a21e012\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/fnv1a.js\":\"cefb83b1164387cb\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/formatBytes.js\":\"e530317bfe073a40\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/fuzzyRank.js\":\"7ee52579ce723cdb\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/idbKeyedStore.js\":\"251e152fe216ea9e\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/idleCallbackPolyfill.js\":\"7c9030f598171444\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/keyboardAwareScroll.js\":\"65a50def943c2d3a\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/keyboardViewport.js\":\"05adf1379e785a4c\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/lastWorkspace.js\":\"f816682cab36d8a1\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/layoutColumns.js\":\"ad2d76a5a4d5133c\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/layoutSessionDom.js\":\"9355689dcca07061\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/layoutSessionId.js\":\"bb353b54b443a382\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/linkClickGestures.js\":\"7d6fa2e20e41ee9b\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/linkTargetAutocomplete.js\":\"2021df9fc10df5d9\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/localDbCorruption.js\":\"dabc217402ea93ce\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/localDbRecovery.js\":\"4327b6037faebe64\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/markdownParser.js\":\"0117f380311ac6fc\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/memoize.js\":\"ab16754ba3443802\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/nameFieldCommit.js\":\"a15ea1182c374e57\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/nameList.js\":\"cf7fdd5c1353ae06\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/navigation.js\":\"efb38863e8c2a678\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/omnilinerNamespace.js\":\"bdfe71bf79573301\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/opfsPageScan.js\":\"98f12f24e154518d\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/panelClearance.js\":\"fb8ab9b11e3665ee\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/panelHistory.js\":\"e0f731dab6a3234d\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/panelLanes.js\":\"98f7c78f0e5b45c0\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/panelLayoutProjection.js\":\"be0fbcf8581af3c9\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/panelScrollAnchor.js\":\"3dd5b37de4f180a9\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/panelUrlFlags.js\":\"430f08cad4810651\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/platform.js\":\"bd64d78b11d3c5ac\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/pluralize.js\":\"b2c9b8363dd6da88\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/propertyCreation.js\":\"c42a49173c356101\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/propertyNavigation.js\":\"5a12c787f1f3efdc\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/propertyValueContext.js\":\"a300652f6723cfee\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/react.js\":\"076da6491aab5c7b\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/relativeDate.js\":\"624d6d3e5a3e8df5\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/relativeTime.js\":\"23784d537c787de0\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/renderScope.js\":\"405faf7c27511e02\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/resolvedThenable.js\":\"c6a80caf152b7e28\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/routing.js\":\"f02a24cf05758ed7\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/safeMode.js\":\"fed6f2ed21ccc95d\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/scheduleIdle.js\":\"5dace1e870c075b5\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/screenWakeLock.js\":\"2231f478dbc6e4e8\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/selection.js\":\"aef2ed51fed9f5ba\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/softKeyboardGrab.js\":\"ef9c1551ad390324\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/startupTimeline.js\":\"cb463d12a250b764\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/state.js\":\"f7f37c377007719d\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/string.js\":\"68d032a6cc18bc4e\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/surfaceZoom.js\":\"9bcd200cd3d653c0\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/time.js\":\"1edf671b1c16e8a8\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/toast.js\":\"b7a54c46324c4c05\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/toggleStore.js\":\"34e755d277b9020d\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/untilStopped.js\":\"9bd00e2d0da2a84f\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/userActivity.js\":\"32c09a9e44c93d6c\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/viewTransition.js\":\"e27167aacffb08ed\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/viewport.js\":\"b56ae9fd9a94f24d\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/webLock.js\":\"7348fb3fb5f0f401\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/workspaceRecovery.js\":\"75a3adf9a105c4fb\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/workspaceSnapshotStore.js\":\"c7e6844a4fc947c1\",\"/knowledge-medium/pr-preview/pr-1936/src/vendor/react-compiler-runtime.js\":\"8ab68aee07a6b46d\",\"/knowledge-medium/pr-preview/pr-1936/src/vendor/react-dom-client.js\":\"5bd6f0cdeed03023\",\"/knowledge-medium/pr-preview/pr-1936/src/vendor/react-dom-server-edge.js\":\"d4b5be68e054ac8f\",\"/knowledge-medium/pr-preview/pr-1936/src/vendor/react-dom-server.js\":\"38d605eab486e1b5\",\"/knowledge-medium/pr-preview/pr-1936/src/vendor/react-dom-static-edge.js\":\"f5b51259ac5adc31\",\"/knowledge-medium/pr-preview/pr-1936/src/vendor/react-dom-static.js\":\"298b72cd9f6ab22d\",\"/knowledge-medium/pr-preview/pr-1936/src/vendor/react-dom-test-utils.js\":\"5b4b7a9ce5c3862a\",\"/knowledge-medium/pr-preview/pr-1936/src/vendor/react-dom.js\":\"0f23f8354bc2f065\",\"/knowledge-medium/pr-preview/pr-1936/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1936/src/vendor/react-jsx-runtime.js\":\"592c21a2ddac8111\",\"/knowledge-medium/pr-preview/pr-1936/src/vendor/react.js\":\"35ae402f1d73632b\",\"/knowledge-medium/pr-preview/pr-1936/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1936/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1936/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

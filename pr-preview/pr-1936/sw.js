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
		buildId: "e87d52ef63b3-7461a9df",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1936/\":\"00dc506c3221e81b\",\"/knowledge-medium/pr-preview/pr-1936/index.html\":\"00dc506c3221e81b\",\"/knowledge-medium/pr-preview/pr-1936/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1936/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1936/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1936/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1936/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1936/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1936/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1936/assets/FacadeVFS-D0ueqoKc.js\":\"ebb891105daeb7d4\",\"/knowledge-medium/pr-preview/pr-1936/assets/OPFSCoopSyncVFS-DSlsib3u.js\":\"ab690645281a56df\",\"/knowledge-medium/pr-preview/pr-1936/assets/OPFSWriteAheadVFS-jqmw0dRp.js\":\"b161fc0fb189876b\",\"/knowledge-medium/pr-preview/pr-1936/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1936/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1936/assets/wa-sqlite-async-DSdgMkS2.js\":\"6021bb9f868a12c7\",\"/knowledge-medium/pr-preview/pr-1936/assets/wa-sqlite-n2yFAc89.js\":\"bc9a7181745cabb6\",\"/knowledge-medium/pr-preview/pr-1936/assets/worker-BfMxRRJw.js\":\"c382a1e5df37704b\",\"/knowledge-medium/pr-preview/pr-1936/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1936/chunks/app-Cto-8ri4.js\":\"94b462a6216eddca\",\"/knowledge-medium/pr-preview/pr-1936/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1936/index.js\":\"c9c19d3646d64978\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1936/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1936/assets/AccessHandlePoolVFS-BbWmckh5.js\":\"177c08a269c0c971\",\"/knowledge-medium/pr-preview/pr-1936/assets/IDBBatchAtomicVFS-2B5YQibg.js\":\"07018de37877ae7a\",\"/knowledge-medium/pr-preview/pr-1936/assets/MemoryVFS-6KcoeA56.js\":\"48f1b0c5193bcb4e\",\"/knowledge-medium/pr-preview/pr-1936/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1936/assets/mc-wa-sqlite-Yj4iTyuM.js\":\"69d07a3cd069caf4\",\"/knowledge-medium/pr-preview/pr-1936/assets/mc-wa-sqlite-async-210M799w.js\":\"48a68dc5f6b7994f\",\"/knowledge-medium/pr-preview/pr-1936/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1936/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1936/chunks/AccessHandlePoolVFS-CGFG3Zyu.js\":\"87dbac6a504d4db9\",\"/knowledge-medium/pr-preview/pr-1936/chunks/FacadeVFS-Cy46A8BB.js\":\"e8ed85be939871d0\",\"/knowledge-medium/pr-preview/pr-1936/chunks/IDBBatchAtomicVFS-B6Z_LtSF.js\":\"e354c957d16dbdcf\",\"/knowledge-medium/pr-preview/pr-1936/chunks/MemoryVFS-DjH1X5Lf.js\":\"c44cef5e8afe6c20\",\"/knowledge-medium/pr-preview/pr-1936/chunks/OPFSCoopSyncVFS-OGTPRosa.js\":\"2e4f8d4c972a1df6\",\"/knowledge-medium/pr-preview/pr-1936/chunks/OPFSWriteAheadVFS-DWi37x66.js\":\"8669a13cecf39ffc\",\"/knowledge-medium/pr-preview/pr-1936/chunks/Preview-RdR81mIm.js\":\"f9fdd3cb783487ec\",\"/knowledge-medium/pr-preview/pr-1936/chunks/babel-BHJmTJNa.js\":\"e63d95d8ac2f299c\",\"/knowledge-medium/pr-preview/pr-1936/chunks/card-DHfuaJgG.js\":\"0a70b8ea2bb6bfc4\",\"/knowledge-medium/pr-preview/pr-1936/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1936/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1936/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1936/chunks/dist-D5GJ_QaE.js\":\"ce58aa4d2963369e\",\"/knowledge-medium/pr-preview/pr-1936/chunks/freezeExtensionImports-ME_RrjR1.js\":\"8602a75617c2a3dc\",\"/knowledge-medium/pr-preview/pr-1936/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1936/chunks/lib-sLsWaEIT.js\":\"54ea87940a765649\",\"/knowledge-medium/pr-preview/pr-1936/chunks/mc-wa-sqlite-BWvXg1BU.js\":\"09d6e95512a453ca\",\"/knowledge-medium/pr-preview/pr-1936/chunks/mc-wa-sqlite-async-C9B5s4Ee.js\":\"9615548dca8e5a7d\",\"/knowledge-medium/pr-preview/pr-1936/chunks/react-CCGtVzS2.js\":\"48aec3a9150bf010\",\"/knowledge-medium/pr-preview/pr-1936/chunks/react-Cj6fcnI3.js\":\"d09ee524255056de\",\"/knowledge-medium/pr-preview/pr-1936/chunks/react-D2xvn5_J.js\":\"9e79b5fc8155536b\",\"/knowledge-medium/pr-preview/pr-1936/chunks/react-DMeqSeKs.js\":\"c219a705089a68c2\",\"/knowledge-medium/pr-preview/pr-1936/chunks/react-DXcgTDm-.js\":\"06b26867e771bf38\",\"/knowledge-medium/pr-preview/pr-1936/chunks/react-DXfBTUfH.js\":\"4970e63c626c8c2f\",\"/knowledge-medium/pr-preview/pr-1936/chunks/react-Dq4rgCq3.js\":\"b94e955b0bb2ce10\",\"/knowledge-medium/pr-preview/pr-1936/chunks/react-dom-server-legacy.browser.production-C8Wizasu.js\":\"18660df541e80be8\",\"/knowledge-medium/pr-preview/pr-1936/chunks/react-dom-server.browser.production-BEMoGFyY.js\":\"21f4a4f6976ee227\",\"/knowledge-medium/pr-preview/pr-1936/chunks/react-dom-server.edge.production-DGvLJ1fl.js\":\"5774d71bab3dbdaf\",\"/knowledge-medium/pr-preview/pr-1936/chunks/react-sAR1KgqK.js\":\"6f31f1d05492d6ee\",\"/knowledge-medium/pr-preview/pr-1936/chunks/server.browser-AvL6Am3Y.js\":\"2d4a7726937e3238\",\"/knowledge-medium/pr-preview/pr-1936/chunks/textarea-2CwSQVwr.js\":\"96bfeb1c8248762a\",\"/knowledge-medium/pr-preview/pr-1936/chunks/ui-BJHp1p3c.js\":\"dbc5c351113e74ad\",\"/knowledge-medium/pr-preview/pr-1936/chunks/wa-sqlite-async-COrihOhz.js\":\"10f25c44d58fab34\",\"/knowledge-medium/pr-preview/pr-1936/chunks/wa-sqlite-bAlqoZHf.js\":\"87c12970d0a97b5a\",\"/knowledge-medium/pr-preview/pr-1936/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1936/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1936/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1936/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1936/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1936/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1936/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1936/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1936/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1936/src/App.js\":\"81a2eb0c50953027\",\"/knowledge-medium/pr-preview/pr-1936/src/appUpdate.js\":\"2bb5f54242a50644\",\"/knowledge-medium/pr-preview/pr-1936/src/appVersion.js\":\"f31383337829eef2\",\"/knowledge-medium/pr-preview/pr-1936/src/bootstrap/initialLayout.js\":\"0b528dacc176bf83\",\"/knowledge-medium/pr-preview/pr-1936/src/bootstrap/openWorkspaceData.js\":\"555a376849684ca1\",\"/knowledge-medium/pr-preview/pr-1936/src/bootstrap/resolveWorkspace.js\":\"4e46061b003bbb00\",\"/knowledge-medium/pr-preview/pr-1936/src/bootstrap/workspaceBootstrap.js\":\"cb32a5f811665d4f\",\"/knowledge-medium/pr-preview/pr-1936/src/components/BlockComponent.js\":\"2167418bdfe3e350\",\"/knowledge-medium/pr-preview/pr-1936/src/components/BlockCrumbs.js\":\"a20ceac138713784\",\"/knowledge-medium/pr-preview/pr-1936/src/components/BlockEditor.js\":\"7121f0c7baa7c5ec\",\"/knowledge-medium/pr-preview/pr-1936/src/components/BlockLoadingPlaceholder.js\":\"a4ba7a4cdb9111a7\",\"/knowledge-medium/pr-preview/pr-1936/src/components/BlockProperties.js\":\"8ea5181ba579822b\",\"/knowledge-medium/pr-preview/pr-1936/src/components/BlockSearchPicker.js\":\"c12222abc8938425\",\"/knowledge-medium/pr-preview/pr-1936/src/components/ConfirmBulkDeleteDialog.js\":\"c13b4f7b1bf49b4a\",\"/knowledge-medium/pr-preview/pr-1936/src/components/DividerHandle.js\":\"ba1ff8857398f076\",\"/knowledge-medium/pr-preview/pr-1936/src/components/DraftEditor.js\":\"b8e5a96b7957e456\",\"/knowledge-medium/pr-preview/pr-1936/src/components/GutterPill.js\":\"96165f926b4fae42\",\"/knowledge-medium/pr-preview/pr-1936/src/components/Header.js\":\"476a36e0d1b0ee1d\",\"/knowledge-medium/pr-preview/pr-1936/src/components/LazyBlockComponent.js\":\"b643b58f1567ae0e\",\"/knowledge-medium/pr-preview/pr-1936/src/components/Login.js\":\"8b619d9341669296\",\"/knowledge-medium/pr-preview/pr-1936/src/components/ZoomableSurface.js\":\"5c143877ed4796ab\",\"/knowledge-medium/pr-preview/pr-1936/src/components/editModeKeepalive.js\":\"a474b642f2784a16\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyDisplay/PropertyDisplayScope.js\":\"b51fbbb624aeb047\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"9cb00ffebe40ae75\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyEditors/RefPropertyEditor.js\":\"d59c7e97534ac3dc\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyEditors/RefTargetTypePicker.js\":\"bf4859a604bfa076\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyEditors/SelectPropertyEditor.js\":\"2e00787014a4c7c9\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyEditors/TypesPropertyEditor.js\":\"1bb543077b3938dc\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyEditors/defaults.js\":\"0ace8f9dcfe8fdac\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyEditors/kernelValuePresets.js\":\"90c85b21050d5ad5\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyEditors/selectablePresets.js\":\"24a63b9e2d520d9d\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyEditors/typesPropertyUi.js\":\"56090cacb4be9b33\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyPanel/AddPropertyForm.js\":\"ef42194c56250a74\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyPanel/PropertyPicker.js\":\"206cea1569478368\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyPanel/PropertyRow.js\":\"2b27caa1ca0a2b1d\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyPanel/Rows.js\":\"03c1371a3b5014d7\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyPanel/actions.js\":\"bdec04b2c2e3a14b\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyPanel/declarationOnly.js\":\"e5e26a10efb2ada7\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyPanel/layout.js\":\"734da230f35f0fe5\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyPanel/model.js\":\"a510a4cec574d9c9\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyPanel/shapeUi.js\":\"bc2e86ea81d54187\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyPanel/shapes.js\":\"3d811d90b1a21afd\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyPanel/usePropertyEditingActivation.js\":\"374a043e9af2f941\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyPanel/visibility.js\":\"676dfc5dc6020f77\",\"/knowledge-medium/pr-preview/pr-1936/src/components/propertyPanelSections.js\":\"dcbcddd22a9d8d74\",\"/knowledge-medium/pr-preview/pr-1936/src/components/references/BlockEmbed.js\":\"c24bb338b391b990\",\"/knowledge-medium/pr-preview/pr-1936/src/components/references/BlockLink.js\":\"54acacba6e01da19\",\"/knowledge-medium/pr-preview/pr-1936/src/components/references/BlockRef.js\":\"80732acd9ead008e\",\"/knowledge-medium/pr-preview/pr-1936/src/components/references/CompactReferenceLink.js\":\"5106989faad15d17\",\"/knowledge-medium/pr-preview/pr-1936/src/components/references/ReferenceLink.js\":\"4a66f1f6095a9cc7\",\"/knowledge-medium/pr-preview/pr-1936/src/components/references/cycleGuard.js\":\"f3d9b6869565c14a\",\"/knowledge-medium/pr-preview/pr-1936/src/components/references/cycleGuardContext.js\":\"67f16f82c3dbccba\",\"/knowledge-medium/pr-preview/pr-1936/src/components/references/linkInteraction.js\":\"743ab3717c51807c\",\"/knowledge-medium/pr-preview/pr-1936/src/components/references/referenceLayout.js\":\"223005c4fcdbaaa5\",\"/knowledge-medium/pr-preview/pr-1936/src/components/references/useBlockRefAncestors.js\":\"df1422f63b5fdcfe\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/BlockGutter.js\":\"93b32287cf5a150c\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/BlockInfoDialog.js\":\"8991da5038e831d2\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/BlockReadText.js\":\"15846a20ddbd982d\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/BlockTypeBlockRenderer.js\":\"4b80b59402649a3a\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/BulletHoverCard.js\":\"83cda7cfbf681aed\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/CodeMirrorContentRenderer.js\":\"78ca9eb2eec0c8b5\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"9916e061f5a94780\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/ColumnResizeHandles.js\":\"ec26f9d0d1209fa2\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"39e876bcca3d11ef\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/DefaultBlockRenderer.js\":\"1f243dafa6edd118\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/LayoutRenderer.js\":\"a5aa8c501a387db6\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/MarkdownContentRenderer.js\":\"090e81e11df87e8c\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/MissingDataRenderer.js\":\"20b5596e21e5d024\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/PanelRenderer.js\":\"29c76bdf64dc898d\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/PropertySchemaBlockRenderer.js\":\"03ac49edd09b8b0f\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/TopLevelRenderer.js\":\"d92a454c3a16e7c5\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/blockGutterMode.js\":\"c9dbe91372c812aa\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/blockTitleText.js\":\"32f6658044af2ac6\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/fieldCreationKeydown.js\":\"64e1024bfe8a333c\",\"/knowledge-medium/pr-preview/pr-1936/src/components/renderer/layoutRootContext.js\":\"37492f9728a9e250\",\"/knowledge-medium/pr-preview/pr-1936/src/components/typeChip/TypeChip.js\":\"96b746dadea1629b\",\"/knowledge-medium/pr-preview/pr-1936/src/components/typeChip/chipStyle.js\":\"05790fc4b72d3d91\",\"/knowledge-medium/pr-preview/pr-1936/src/components/ui/anchored-floating.js\":\"7d80daf329a097e1\",\"/knowledge-medium/pr-preview/pr-1936/src/components/ui/button.js\":\"e659dc7a223000d0\",\"/knowledge-medium/pr-preview/pr-1936/src/components/ui/card.js\":\"29b5284351ae7447\",\"/knowledge-medium/pr-preview/pr-1936/src/components/ui/checkbox.js\":\"52970d2880e74541\",\"/knowledge-medium/pr-preview/pr-1936/src/components/ui/collapsible.js\":\"39b395f4fab6fae9\",\"/knowledge-medium/pr-preview/pr-1936/src/components/ui/command.js\":\"c7403677c812b9a8\",\"/knowledge-medium/pr-preview/pr-1936/src/components/ui/context-menu.js\":\"51e92bf073d36596\",\"/knowledge-medium/pr-preview/pr-1936/src/components/ui/dialog.js\":\"5cc9b611e96a7d1d\",\"/knowledge-medium/pr-preview/pr-1936/src/components/ui/dropdown-menu.js\":\"250c55ddf04c7ab5\",\"/knowledge-medium/pr-preview/pr-1936/src/components/ui/floating-listbox.js\":\"8d8e7444acd22df8\",\"/knowledge-medium/pr-preview/pr-1936/src/components/ui/index.js\":\"542e8ba4985e3796\",\"/knowledge-medium/pr-preview/pr-1936/src/components/ui/input.js\":\"05276eb83284ae6a\",\"/knowledge-medium/pr-preview/pr-1936/src/components/ui/kbd.js\":\"1c23252cd0972ab1\",\"/knowledge-medium/pr-preview/pr-1936/src/components/ui/label.js\":\"416a7298ed6888c7\",\"/knowledge-medium/pr-preview/pr-1936/src/components/ui/textarea.js\":\"cc0f397072d8404f\",\"/knowledge-medium/pr-preview/pr-1936/src/components/useEditModeYieldKeepalive.js\":\"4c9019b20e6fa195\",\"/knowledge-medium/pr-preview/pr-1936/src/components/util/BootFallback.js\":\"5bfc07755255d0c4\",\"/knowledge-medium/pr-preview/pr-1936/src/components/util/FocusedRowLazyMount.js\":\"c24fe4e1376fc0b5\",\"/knowledge-medium/pr-preview/pr-1936/src/components/util/LazyViewportMount.js\":\"90e370fe7286a15c\",\"/knowledge-medium/pr-preview/pr-1936/src/components/util/LocalDbCorruptionFallback.js\":\"400e1083d3e37715\",\"/knowledge-medium/pr-preview/pr-1936/src/components/util/error.js\":\"308995274a19d5b0\",\"/knowledge-medium/pr-preview/pr-1936/src/components/util/lazyMountRegistry.js\":\"1861afd3afb37126\",\"/knowledge-medium/pr-preview/pr-1936/src/components/util/suspense.js\":\"8f3d8510923bcda7\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/CreateWorkspaceDialog.js\":\"0c34b09350fdb8ce\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/PendingInvitations.js\":\"c69ed56e3b5abe51\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/SyncProgress.js\":\"67b5dd86dfca03be\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/UnlockProgress.js\":\"ddaf0903e8d3951e\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/WorkspaceKeyGate.js\":\"61170ddaf6bf3bdc\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/WorkspaceSettingsDialog.js\":\"fddc6fe4ada09cf3\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/WorkspaceSwitcher.js\":\"b85139eb7b659c2f\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/WorkspaceSyncGate.js\":\"aebb97d34603ff8a\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/conversion/ConversionFlow.js\":\"6e36354ee29e68bf\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/conversion/ConversionFlowHost.js\":\"6492e2eea8e0ba67\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/conversion/EncryptionSection.js\":\"a710c677f3381411\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/conversion/attachmentPrompts.js\":\"ee1929b6b02fcd76\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/conversion/bundleFolderPrompts.js\":\"2c7e35a32f347c28\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/conversion/conversionFlowDeps.js\":\"5106f80e3aa8c754\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/conversion/conversionFlowStore.js\":\"cfff53f49b35cf22\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/conversion/flowUi.js\":\"bb4e0cfb4848f6d6\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/conversion/useConversionRun.js\":\"d163b763cab87c4e\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/keyUi.js\":\"bd19578d82ec4a8b\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/useCloseOnKeyLoss.js\":\"9b97286c1e35a6ff\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/useCloseOnServerE2ee.js\":\"e74b5c690b900825\",\"/knowledge-medium/pr-preview/pr-1936/src/components/workspace/workspaceUnlocked.js\":\"4cbf63e199926b59\",\"/knowledge-medium/pr-preview/pr-1936/src/context/backgroundSubtree.js\":\"206ebe6e50ca84d3\",\"/knowledge-medium/pr-preview/pr-1936/src/context/block.js\":\"74dfc7746b3dfd6b\",\"/knowledge-medium/pr-preview/pr-1936/src/context/layoutWsContext.js\":\"67eb97c293a511bc\",\"/knowledge-medium/pr-preview/pr-1936/src/context/propertyDisplay.js\":\"6a6c0e29a09d6983\",\"/knowledge-medium/pr-preview/pr-1936/src/context/repo.js\":\"0d7e9d8a4661881b\",\"/knowledge-medium/pr-preview/pr-1936/src/data/aliasClaim.js\":\"b07bcba52cc03a7f\",\"/knowledge-medium/pr-preview/pr-1936/src/data/aliasSeatNamespace.js\":\"faa73d1d5b972a4f\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/blockData.js\":\"7ed77ebb037e3bb6\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/blockType.js\":\"40a264563f7ecb6c\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/changeScope.js\":\"bfc1d0640105e2a4\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/codecs.js\":\"186ae680dce5ca50\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/derivedData.js\":\"6e63bb0b97f27043\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/errors.js\":\"dddb4c4e01260957\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/events.js\":\"084ff885f7135f55\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/handle.js\":\"2d45689a22b6e269\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/index.js\":\"c0cdf5149c79fdae\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/mutator.js\":\"816e4692da8420ab\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/processor.js\":\"579cc1218487c727\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/propertySchema.js\":\"2bf2c01145d33597\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/query.js\":\"49d421b331282668\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/sameTxProcessor.js\":\"485ac16225e089e5\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/schema.js\":\"2d45689a22b6e269\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/tx.js\":\"2d45689a22b6e269\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/typedBlockQuery.js\":\"83cec950b79aaa23\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/user.js\":\"bd5c53ac96c9fc82\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/valuePresetCore.js\":\"dfeda462a1cfd6ea\",\"/knowledge-medium/pr-preview/pr-1936/src/data/api/valuePresets.js\":\"ea28183e0086c5d2\",\"/knowledge-medium/pr-preview/pr-1936/src/data/attachmentCleanerIOVerb.js\":\"16e5c27974313dd7\",\"/knowledge-medium/pr-preview/pr-1936/src/data/block.js\":\"62d5b87b32c76581\",\"/knowledge-medium/pr-preview/pr-1936/src/data/blockCache.js\":\"82d195d78e2af03e\",\"/knowledge-medium/pr-preview/pr-1936/src/data/blockId.js\":\"a6c22c195891da0d\",\"/knowledge-medium/pr-preview/pr-1936/src/data/blockLiveness.js\":\"72ac498c473c35cc\",\"/knowledge-medium/pr-preview/pr-1936/src/data/blockMerge.js\":\"0a3b61387c820ef3\",\"/knowledge-medium/pr-preview/pr-1936/src/data/blockSchema.js\":\"5c1a11ca406ab523\",\"/knowledge-medium/pr-preview/pr-1936/src/data/blockTypeLookup.js\":\"83bb659c0cf560de\",\"/knowledge-medium/pr-preview/pr-1936/src/data/blockTypes.js\":\"f62ec7e03e087991\",\"/knowledge-medium/pr-preview/pr-1936/src/data/childrenView.js\":\"a0c465adad0ef2a8\",\"/knowledge-medium/pr-preview/pr-1936/src/data/clientContext.js\":\"919ee1539b489673\",\"/knowledge-medium/pr-preview/pr-1936/src/data/dbFileSiblings.js\":\"e9fae3b1eb155af6\",\"/knowledge-medium/pr-preview/pr-1936/src/data/definitionSeeds.js\":\"668856f3866b8c5f\",\"/knowledge-medium/pr-preview/pr-1936/src/data/derivedIds.js\":\"b6d80f762f960e42\",\"/knowledge-medium/pr-preview/pr-1936/src/data/drawnSubtree.js\":\"9e53f4bdb306d283\",\"/knowledge-medium/pr-preview/pr-1936/src/data/facetBridge.js\":\"2edb33a9efb71bdc\",\"/knowledge-medium/pr-preview/pr-1936/src/data/facets.js\":\"925ad2a1ae47010c\",\"/knowledge-medium/pr-preview/pr-1936/src/data/globalState.js\":\"5b1c0bb68cade1f8\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/aliasClaimRederiveProcessor.js\":\"99cbf633a988d532\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/ancestorBatch.js\":\"c52bd26d79f4362a\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/blockTypeTypeifyProcessor.js\":\"e3a5c5d35ae70354\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/clientSchema.js\":\"74ce5b5889f52781\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/commitPipeline.js\":\"0cc1a7e560ce5966\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/devAssertions.js\":\"8f36d7b64eb1cf52\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/firstSync.js\":\"41dde74f9265c7e9\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/freshInitialLoad.js\":\"effda5ebc2d185ff\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/graphBackfillClaim.js\":\"aefe9cfda3d08feb\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/handleStore.js\":\"035175bff05fd13d\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/idleMarkerJobs.js\":\"a8fedb6475129958\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/initialDownload.js\":\"d4ec399eb22a1d90\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/initializeClientDatabase.js\":\"a96a7fe9a20a5b47\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/jsonCanonical.js\":\"f94dc1049d73d524\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/kernelInvalidation.js\":\"3e12dc5ee33556d1\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/kernelProcessors.js\":\"602911cd30d5cb20\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/kernelQueries.js\":\"6b1cf02f78200551\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/mergeTypeMembershipProcessor.js\":\"a0e30361a13a0f9e\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/normalizeReferencesProcessor.js\":\"2d53e0caed30a57e\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/poolInstrumentation.js\":\"b5a986e0b751024d\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/processorRunner.js\":\"fdaef13007fd1be9\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/propertyCellBackfill.js\":\"e4c8ea456c67a14d\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/propertyChildMint.js\":\"ef7ea41a47caffbc\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/propertyChildrenProcessor.js\":\"e846f313f31e4b0b\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/propertyDefinitionChangeProcessor.js\":\"1b38143e485f5eaa\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/propertyDefinitionSynthesis.js\":\"87e598bd3acfa706\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/propertyKeyScan.js\":\"15861206c359115a\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/propertySchemaResolution.js\":\"3c1bd97b27f203a3\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/propertyValueEdits.js\":\"5585adba676c5c2b\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/raiseProtocol.js\":\"ef492e94e06633c8\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/readBatch.js\":\"ab164026ec24c000\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/refProjection.js\":\"6008f2d59825ed2f\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/referenceTargetLookups.js\":\"a427d76f8771345a\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/referenceTargetProcessor.js\":\"e98470abccb0ae4f\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/replayMerge.js\":\"58b45fb6fb808798\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/sqlBinds.js\":\"997d252f657b2c31\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"6668aea3a644e4fd\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/syncObserver/arrivalProcessors.js\":\"7d2c8d4692fa1e7c\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/syncObserver/invalidate.js\":\"7859591a4c69676d\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/syncObserver/materialize.js\":\"f69a1f15164b7396\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/syncObserver/observer.js\":\"61cb96ac4003961c\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/syncObserver/reconcile.js\":\"52a43539e9f28d84\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/timingMetrics.js\":\"804fa9c8c7c8976c\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/treeQueries.js\":\"0ddc76951245aa5f\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/txEngine.js\":\"c9825773009df9cd\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/txSnapshots.js\":\"f034f7d5dd30cd59\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/typedBlockQuery.js\":\"d672a2b211728177\",\"/knowledge-medium/pr-preview/pr-1936/src/data/internals/undoManager.js\":\"2014876d89d9c2ab\",\"/knowledge-medium/pr-preview/pr-1936/src/data/invalidation.js\":\"75ea059c8773617e\",\"/knowledge-medium/pr-preview/pr-1936/src/data/kernelDataExtension.js\":\"ee1b71884ff1b162\",\"/knowledge-medium/pr-preview/pr-1936/src/data/kernelPage.js\":\"dd6e0205afd3db73\",\"/knowledge-medium/pr-preview/pr-1936/src/data/kernelValuePresetCores.js\":\"9756897db956b7ea\",\"/knowledge-medium/pr-preview/pr-1936/src/data/localDbCorruptionSignal.js\":\"2b3488a4cbf95883\",\"/knowledge-medium/pr-preview/pr-1936/src/data/localDbStorage.js\":\"ba66577e188e08cd\",\"/knowledge-medium/pr-preview/pr-1936/src/data/localDbVfs.js\":\"c13f017a524149d5\",\"/knowledge-medium/pr-preview/pr-1936/src/data/localSchema.js\":\"805c410f0ac16fe9\",\"/knowledge-medium/pr-preview/pr-1936/src/data/maintenance.js\":\"53586287a28d2e49\",\"/knowledge-medium/pr-preview/pr-1936/src/data/mergeProperties.js\":\"64ed1491516ea496\",\"/knowledge-medium/pr-preview/pr-1936/src/data/metricsConsoleHook.js\":\"20e0087cc8f69d3e\",\"/knowledge-medium/pr-preview/pr-1936/src/data/migrationsPage.js\":\"07981f44c66f4152\",\"/knowledge-medium/pr-preview/pr-1936/src/data/mutators.js\":\"d66ddb3cbd08fd95\",\"/knowledge-medium/pr-preview/pr-1936/src/data/orderKey.js\":\"b575f371d7d39a76\",\"/knowledge-medium/pr-preview/pr-1936/src/data/orderKeyPlacement.js\":\"6ffd903e9e2c6766\",\"/knowledge-medium/pr-preview/pr-1936/src/data/outlineSurface.js\":\"79849d64391beb24\",\"/knowledge-medium/pr-preview/pr-1936/src/data/pendingEditorContent.js\":\"231b1053926901ec\",\"/knowledge-medium/pr-preview/pr-1936/src/data/pendingUploadsSql.js\":\"898d692356def80c\",\"/knowledge-medium/pr-preview/pr-1936/src/data/pluginStateExtensions.js\":\"cac29a3417403653\",\"/knowledge-medium/pr-preview/pr-1936/src/data/powerSyncLogger.js\":\"c3d6d3c155a71cc9\",\"/knowledge-medium/pr-preview/pr-1936/src/data/projectorRuntime.js\":\"7cd5973b74a4ce08\",\"/knowledge-medium/pr-preview/pr-1936/src/data/properties.js\":\"566891dde19bd471\",\"/knowledge-medium/pr-preview/pr-1936/src/data/propertiesPage.js\":\"62af55bfa68f5a52\",\"/knowledge-medium/pr-preview/pr-1936/src/data/propertyChildren.js\":\"b51cea8d547c7c26\",\"/knowledge-medium/pr-preview/pr-1936/src/data/propertyDefinitionFanout.js\":\"c5ab45e6ac929b83\",\"/knowledge-medium/pr-preview/pr-1936/src/data/propertyDefinitionMetadata.js\":\"9461187562179345\",\"/knowledge-medium/pr-preview/pr-1936/src/data/propertyDefinitionRegistry.js\":\"1ff626a1262cd700\",\"/knowledge-medium/pr-preview/pr-1936/src/data/propertyDisplayMode.js\":\"4ee9273c1192bef4\",\"/knowledge-medium/pr-preview/pr-1936/src/data/propertyRowCreation.js\":\"8ef9e61e87ff7210\",\"/knowledge-medium/pr-preview/pr-1936/src/data/propertySchemaCreation.js\":\"43aa6b89cc4db315\",\"/knowledge-medium/pr-preview/pr-1936/src/data/propertySeeds.js\":\"8ec2bb831c4829d5\",\"/knowledge-medium/pr-preview/pr-1936/src/data/recentsPage.js\":\"a6a5f32cb2f21b9b\",\"/knowledge-medium/pr-preview/pr-1936/src/data/refTargetComparableProperty.js\":\"f9b389c9a036fa72\",\"/knowledge-medium/pr-preview/pr-1936/src/data/referenceBlock.js\":\"c52d16521eff0450\",\"/knowledge-medium/pr-preview/pr-1936/src/data/rejectedUploads.js\":\"ee25f8bb6d8f9d56\",\"/knowledge-medium/pr-preview/pr-1936/src/data/releasePowerSyncConnection.js\":\"fba4b3ae2ebcfb69\",\"/knowledge-medium/pr-preview/pr-1936/src/data/repo.js\":\"58ac92e6f869e5cf\",\"/knowledge-medium/pr-preview/pr-1936/src/data/repoProvider.js\":\"65195b875a19d1c8\",\"/knowledge-medium/pr-preview/pr-1936/src/data/rowProperty.js\":\"9ccd35d3f72f0418\",\"/knowledge-medium/pr-preview/pr-1936/src/data/searchFilter.js\":\"9ab35ca6ea710d37\",\"/knowledge-medium/pr-preview/pr-1936/src/data/seedIdentityLedger.js\":\"0475b55deabea87c\",\"/knowledge-medium/pr-preview/pr-1936/src/data/stateBlocks.js\":\"f5c575613d16e2a6\",\"/knowledge-medium/pr-preview/pr-1936/src/data/structuralEditPolicy.js\":\"f53c1e6d82f3f957\",\"/knowledge-medium/pr-preview/pr-1936/src/data/structuralInsert.js\":\"c41c01758ae6561e\",\"/knowledge-medium/pr-preview/pr-1936/src/data/subtreeDelete.js\":\"ff2e88682f8331b7\",\"/knowledge-medium/pr-preview/pr-1936/src/data/syncStreamLock.js\":\"7436698cddd90b77\",\"/knowledge-medium/pr-preview/pr-1936/src/data/syncedTableSqlRecognizer.js\":\"7dc587ee2f432dd1\",\"/knowledge-medium/pr-preview/pr-1936/src/data/syncedTableWriteGuard.js\":\"6ca4fc07a7671e5f\",\"/knowledge-medium/pr-preview/pr-1936/src/data/targets.js\":\"f2939593614fd65e\",\"/knowledge-medium/pr-preview/pr-1936/src/data/typeColors.js\":\"a620864c8ee5d6d8\",\"/knowledge-medium/pr-preview/pr-1936/src/data/typeDefinitionMetadata.js\":\"d8d70eb836eb5574\",\"/knowledge-medium/pr-preview/pr-1936/src/data/typeDefinitionRegistry.js\":\"d7940e7cc3bf592e\",\"/knowledge-medium/pr-preview/pr-1936/src/data/typeExtraction.js\":\"76a2d36daae74d51\",\"/knowledge-medium/pr-preview/pr-1936/src/data/typeInitialValues.js\":\"07f56b65797721f2\",\"/knowledge-medium/pr-preview/pr-1936/src/data/typePropertyGroups.js\":\"d48f8cf449607ba4\",\"/knowledge-medium/pr-preview/pr-1936/src/data/typeSeeds.js\":\"e34fab047c44486c\",\"/knowledge-medium/pr-preview/pr-1936/src/data/typeTagger.js\":\"14f15ce99807b524\",\"/knowledge-medium/pr-preview/pr-1936/src/data/typedRecords.js\":\"1753c9ebe9c4137c\",\"/knowledge-medium/pr-preview/pr-1936/src/data/typesPage.js\":\"c2560d65afea3598\",\"/knowledge-medium/pr-preview/pr-1936/src/data/userPrefs.js\":\"385e2e57a3a74b61\",\"/knowledge-medium/pr-preview/pr-1936/src/data/userSchemasService.js\":\"8303dc36155bc55e\",\"/knowledge-medium/pr-preview/pr-1936/src/data/userTypesService.js\":\"e16846f204818587\",\"/knowledge-medium/pr-preview/pr-1936/src/data/valuePresetRegistry.js\":\"283861213f3f2b59\",\"/knowledge-medium/pr-preview/pr-1936/src/data/visibleChildren.js\":\"057bb4da5ca3c7fc\",\"/knowledge-medium/pr-preview/pr-1936/src/data/workspaceConversion.js\":\"7d3681f72ed0bf7c\",\"/knowledge-medium/pr-preview/pr-1936/src/data/workspaceFirstSync.js\":\"b6df438ef05eb5d9\",\"/knowledge-medium/pr-preview/pr-1936/src/data/workspaceIdNamespace.js\":\"43d283e60687ff33\",\"/knowledge-medium/pr-preview/pr-1936/src/data/workspaceSchema.js\":\"f26a446c796caff2\",\"/knowledge-medium/pr-preview/pr-1936/src/data/workspaces.js\":\"0014a39b8afc3896\",\"/knowledge-medium/pr-preview/pr-1936/src/data/writeAheadLog.js\":\"8bc7fc1aad171557\",\"/knowledge-medium/pr-preview/pr-1936/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1936/src/editor/BlockPasteShellDecorator.js\":\"751c097ed4c50586\",\"/knowledge-medium/pr-preview/pr-1936/src/editor/atTrigger.js\":\"10799d8894d9122b\",\"/knowledge-medium/pr-preview/pr-1936/src/editor/autocomplete.js\":\"7624e4c442d707f8\",\"/knowledge-medium/pr-preview/pr-1936/src/editor/codeMirrorExtensions.js\":\"8656caf28b3582a7\",\"/knowledge-medium/pr-preview/pr-1936/src/editor/contentFlush.js\":\"101ecd48559b807a\",\"/knowledge-medium/pr-preview/pr-1936/src/editor/defaultInteractions.js\":\"2a1809f9ec8d7f81\",\"/knowledge-medium/pr-preview/pr-1936/src/editor/editSettleSignal.js\":\"a0d10ba88617722f\",\"/knowledge-medium/pr-preview/pr-1936/src/editor/insertImage.js\":\"ab3ea1d4bc4496f1\",\"/knowledge-medium/pr-preview/pr-1936/src/editor/referenceCompletionRange.js\":\"e520d86b6fcd3795\",\"/knowledge-medium/pr-preview/pr-1936/src/editor/referenceTargetTypes.js\":\"adef2ff51cc7faf2\",\"/knowledge-medium/pr-preview/pr-1936/src/editor/syntaxContext.js\":\"4b81d2edfce5b7b7\",\"/knowledge-medium/pr-preview/pr-1936/src/editor/triggerMatch.js\":\"eb5a6b10c9a5dfd9\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/AppRuntimeProvider.js\":\"27708fae3f2acd6f\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/BlockFocusShellDecorator.js\":\"3241287cd3473b12\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/ExtensionRenderBoundary.js\":\"f24e139ca937eeaf\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/PanelContentRecovery.js\":\"3290cbb43c3b11d8\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/apiCatalog.js\":\"24d94a6ed121f991\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/appRuntimeController.js\":\"c05eee4119abd2fa\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/approveExtensionHere.js\":\"ef1bff8cf314c49d\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/armedCutAppMount.js\":\"cff56718ea018110\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/batchableKeyedStore.js\":\"6de7ba80e69d110b\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/blockInteraction.js\":\"475fe413bfb51060\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/blockSelectionAction.js\":\"12d1271157c9b13e\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/buildApprovalRecord.js\":\"144d469eef9a609e\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/compileExtensionModule.js\":\"3b53c15492ac3a81\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/compiledModuleCache.js\":\"202c927c430530fa\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/continuousGestures.js\":\"98853672b5845da6\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/core.js\":\"4da073dcfc41a2c1\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/defaultRenderers.js\":\"04c9fdb32610d48d\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/definitionFanoutAppMount.js\":\"f0de846f586b2a6d\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/dialogAppMount.js\":\"cb33bac8d999fb2d\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/dynamicExtensionSeeds.js\":\"c56f3dd667493320\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/dynamicExtensions.js\":\"1c1d401ed5dc7fcd\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/exampleExtensions.js\":\"10b264a789081938\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/extensionApprovalStatus.js\":\"7d019219bc6f9b8d\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/extensionImportPolicy.js\":\"f35aa4c6d72ccbb0\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/extensionLoadErrorToast.js\":\"eef5df5e087c8296\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/extensionLoadErrors.js\":\"5f199cf7a59ece33\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/extensionLookup.js\":\"76ae79929c8bab69\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/extensionToggles.js\":\"c200dc5bd16680fa\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/extensionUtilitiesCss.js\":\"24ad5d98b076ce9b\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/kernelPageDeletionGuard.js\":\"a2ce461d6219a14f\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/liveRuntime.js\":\"9645dc7301838d3c\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/normalizeExtensionSource.js\":\"f4130f333b50c70d\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/openExtensionsSettings.js\":\"1b891b8866a20a00\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/overridesCache.js\":\"a2cd53be193409da\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/pluginIds.js\":\"d0e24f26e4b58bcb\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/processorRejectionToast.js\":\"c71763d1d25c395f\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/runtimeActions.js\":\"5fceb581c0c3e081\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/runtimeContext.js\":\"84fdae1341e5fea6\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/staticAppExtensions.js\":\"845c91051cefeb7d\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/staticDataExtensions.js\":\"5697906d44a2541e\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/toastAppMount.js\":\"49872ae690315e34\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/transpileExtension.js\":\"37dd35e2b7274b95\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/useOverrides.js\":\"7e496d000304ebad\",\"/knowledge-medium/pr-preview/pr-1936/src/extensions/useShortcutSurfaceActivations.js\":\"6bcbd6253706bee5\",\"/knowledge-medium/pr-preview/pr-1936/src/facets/discoverToggleTree.js\":\"9faa7602ec9fb346\",\"/knowledge-medium/pr-preview/pr-1936/src/facets/facet.js\":\"c72f4b1be16e1bcf\",\"/knowledge-medium/pr-preview/pr-1936/src/facets/resolveAppRuntime.js\":\"6433f5589a7721a2\",\"/knowledge-medium/pr-preview/pr-1936/src/facets/runtimeEvents.js\":\"a0c7fd508d94b4e4\",\"/knowledge-medium/pr-preview/pr-1936/src/facets/togglable.js\":\"13925089f0a06d6a\",\"/knowledge-medium/pr-preview/pr-1936/src/facets/variantFacet.js\":\"82b1310512b3f930\",\"/knowledge-medium/pr-preview/pr-1936/src/facets/verbFacet.js\":\"f7201d1b01a628f4\",\"/knowledge-medium/pr-preview/pr-1936/src/hooks/block.js\":\"edf633e8bb0ad8be\",\"/knowledge-medium/pr-preview/pr-1936/src/hooks/focusedChild.js\":\"ba9292780f8387a8\",\"/knowledge-medium/pr-preview/pr-1936/src/hooks/propertySchemas.js\":\"d0d04a922c905f95\",\"/knowledge-medium/pr-preview/pr-1936/src/hooks/typeRegistry.js\":\"72c0093d72970a4a\",\"/knowledge-medium/pr-preview/pr-1936/src/hooks/useAncestorCrumbs.js\":\"0a096fb91618a855\",\"/knowledge-medium/pr-preview/pr-1936/src/hooks/useAutocompleteListbox.js\":\"94761734b2592215\",\"/knowledge-medium/pr-preview/pr-1936/src/hooks/useDebouncedSearch.js\":\"0153f8341d53d527\",\"/knowledge-medium/pr-preview/pr-1936/src/hooks/useDebouncedValue.js\":\"e56516bbf1a38fac\",\"/knowledge-medium/pr-preview/pr-1936/src/hooks/useFacetValue.js\":\"0572deffede85caa\",\"/knowledge-medium/pr-preview/pr-1936/src/hooks/useIsFocalRender.js\":\"9d62a35d60ee612d\",\"/knowledge-medium/pr-preview/pr-1936/src/hooks/useIsReadOnly.js\":\"c6ce4ac8a903c3c9\",\"/knowledge-medium/pr-preview/pr-1936/src/hooks/useMaterializeBacklog.js\":\"315ea4e54e38c930\",\"/knowledge-medium/pr-preview/pr-1936/src/hooks/useMinuteClock.js\":\"3211acb6737ebe5e\",\"/knowledge-medium/pr-preview/pr-1936/src/hooks/usePanelLayoutProjection.js\":\"333760cfee702db8\",\"/knowledge-medium/pr-preview/pr-1936/src/hooks/usePendingInvitations.js\":\"bd09a3c3945fa472\",\"/knowledge-medium/pr-preview/pr-1936/src/hooks/useRendererRegistry.js\":\"61e065d8d75696c9\",\"/knowledge-medium/pr-preview/pr-1936/src/hooks/useRetainedFieldRows.js\":\"4ebd1c542a2282e2\",\"/knowledge-medium/pr-preview/pr-1936/src/hooks/useWorkspaces.js\":\"3ce3f4c3a2920938\",\"/knowledge-medium/pr-preview/pr-1936/src/lib/utils.js\":\"901572a6b49579a4\",\"/knowledge-medium/pr-preview/pr-1936/src/main.js\":\"99893403e942bcda\",\"/knowledge-medium/pr-preview/pr-1936/src/markdown/MarkdownImage.js\":\"710b89c6240914ad\",\"/knowledge-medium/pr-preview/pr-1936/src/markdown/blockSeparators.js\":\"146d7676dcadbd19\",\"/knowledge-medium/pr-preview/pr-1936/src/markdown/context.js\":\"ab07da6b6f76d492\",\"/knowledge-medium/pr-preview/pr-1936/src/markdown/defaultMarkdownExtension.js\":\"019c09cbc6d68343\",\"/knowledge-medium/pr-preview/pr-1936/src/markdown/extensions.js\":\"a7586b53aaed423a\",\"/knowledge-medium/pr-preview/pr-1936/src/markdown/renderMarkdownHtml.js\":\"bd8ccaccb81330c7\",\"/knowledge-medium/pr-preview/pr-1936/src/minimal-editor.js\":\"829c135d0eecc213\",\"/knowledge-medium/pr-preview/pr-1936/src/paste/armedCut.js\":\"f30d79a43f6e9bee\",\"/knowledge-medium/pr-preview/pr-1936/src/paste/captureMediaVerb.js\":\"05d6f3e14273e99a\",\"/knowledge-medium/pr-preview/pr-1936/src/paste/clipboard.js\":\"7102f566b91e8c99\",\"/knowledge-medium/pr-preview/pr-1936/src/paste/decision.js\":\"37708f54f8c37c2c\",\"/knowledge-medium/pr-preview/pr-1936/src/paste/operations.js\":\"24bcc64899a72a96\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/account-header/AccountHeaderItem.js\":\"046096c9e74a3af2\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/account-header/index.js\":\"a53c6cd24cb4d58a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"96f92c9a9d7374b3\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-dispatch-companion/askAgent.js\":\"d7860516f6af7fb8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-dispatch-companion/askedStore.js\":\"9718da49b1a20297\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"6955e605ff0a8137\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-dispatch-companion/chipState.js\":\"2172255a7f82aaa1\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-dispatch-companion/dataExtension.js\":\"e44713c5e54c18bf\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-dispatch-companion/index.js\":\"1b4df05f5633ef34\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"7c92b31725d37f0c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-dispatch-companion/retryAgent.js\":\"f71433908b31af91\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-dispatch-companion/schema.js\":\"645964706132bda6\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/AgentTokensDialog.js\":\"f8236842fef0708a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/BridgePairingDialog.js\":\"b0f38b1eafc65f3e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/addMedia.js\":\"4ea645a2feb07fb4\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/agentViews/backlinks.js\":\"854bb1fa5318b6a0\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/agentViews/block.js\":\"b2f9ef34ce0f4fec\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/agentViews/context.js\":\"a620bf8586f9d58b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/agentViews/displayIds.js\":\"b5dc54c73f6e26a1\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/agentViews/index.js\":\"b08b051f0edad2b5\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/agentViews/outline.js\":\"9a430ecc7a0469f0\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/agentViews/properties.js\":\"136bee6e445843c0\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/agentViews/refs.js\":\"baf7d24304d85512\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"8e72bd1881704e8d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/agentViews/search.js\":\"a172186b68766de5\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/agentViews/shared.js\":\"0cd430951f7173f3\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"7274ed65e924d261\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/agentViews/text.js\":\"144dcfada36ede0f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/agentWrites.js\":\"34dc61dba889b5a5\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/authoringCatalog.js\":\"0ea606dd3f60a4b2\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/blockRefTargets.js\":\"b3269cf96b22a1b6\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/bridge.js\":\"bb83650fa036493f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/bridgeLoop.js\":\"f31c4ffeba8131a8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/changeHistory.js\":\"ac0a632dca4e2c4d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/commands.js\":\"de2da47f8e16d1c9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/commentsCommands.js\":\"f2f4cf4fa6b283a3\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/dataExtension.js\":\"e5b0563c74036676\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/dataModelGuide.js\":\"639aaeb95276052e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/dayPropertyInputs.js\":\"ef6550cb121c7ef3\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/describeRuntime.js\":\"aaf824a450af999d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/extensionLint.js\":\"5159934a4ae599ab\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/grainAudit.js\":\"a5bee9737d3c8dfe\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/healthCommand.js\":\"3c9d66eeab6ce50e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/index.js\":\"dd66393671649bac\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/presetIdentity.js\":\"613da38329a665db\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"14bca7c07e3911c0\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/readMedia.js\":\"6178adcc5cb4c343\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/schema.js\":\"6051cf12306b4ac4\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/serialization.js\":\"92bff491062749ec\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/targets.js\":\"ac4d653ad96eb6a5\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/tokens.js\":\"4931c99cf1d59c18\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/watchEvents.js\":\"01614d8a9252f0ce\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/workspaceGuard.js\":\"0789c5a2f03b8449\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/agent-runtime/writeCommands.js\":\"7521ba7ac71c55cc\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/alias/AliasCollisionToast.js\":\"bb35090e27d81a03\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/alias/DuplicateNameBanner.js\":\"601d8f0c01fa2317\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/alias/collisionMerge.js\":\"c2484048b002e3f1\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/alias/dataExtension.js\":\"c8316492c691b306\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/alias/index.js\":\"4678f140743e04f3\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/alias/mergeCollisionAction.js\":\"ca0e0b7efdedf1d3\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/alias/pageStyling.js\":\"1bb4363ef62e680d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/alias/rejectionToast.js\":\"5607b46898e203c2\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/alias/syncProcessor.js\":\"72790a2fe4d4f8e4\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/actions.js\":\"4ea4a9e28313a88a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/addComment.js\":\"7edf9704144df912\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/anchor.js\":\"8a416d5ce3928776\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/anchorState.js\":\"fc7e8e9356918cd7\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/commentCard.js\":\"4213ae225b75720c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/commentLinks.js\":\"2ea19778e64ef4b1\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/commentMoveActions.js\":\"0185c71e83a14178\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/commentTargetPicker.js\":\"1b7030b4e436d5c0\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/confirmThreadDeletion.js\":\"f6d8680cce2e9b1b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/container.js\":\"7483ba2d85a9a31f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/dataExtension.js\":\"e417e13cf88282c8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/deleteComment.js\":\"294f2b492ab13781\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/highlights.js\":\"cc1038712f1ab1e6\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/index.js\":\"60b9f99ce1b3f4f7\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/linkedCommentsPill.js\":\"404300e5307c9634\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/margin.js\":\"8d02ea260ebbc8d3\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/marginAnchorLinks.js\":\"666b8ff8e6089ee8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/marginSchema.js\":\"1cedb3677fb2797a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/newComment.js\":\"d98005c4b7e63983\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/placement.js\":\"d91230824b9e2843\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/queries.js\":\"6a25b83427fbde79\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/quotePosition.js\":\"cc0bc1e02140cef7\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/quotedIn.js\":\"ae6338952a84e405\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/quotedRange.js\":\"47dc301f5826a634\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/rangeRefs.js\":\"348d07dd445b11c1\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/readHighlights.js\":\"ba20c84b27ec2bd5\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/readSelection.js\":\"c8242f1cf74804a1\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/readSelectionUi.js\":\"25193e5256f60191\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/reanchor.js\":\"a4c342d2d65c5d9c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/schema.js\":\"4eaeb5faee2a7c50\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/scope.js\":\"85766051782dc358\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/scopeThreads.js\":\"15261163d1be1706\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/splitRetarget.js\":\"149c1904177286aa\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/suggestionCard.js\":\"8622cc0e726f4caa\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/suggestions.js\":\"aa68993cb12e7dc4\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/summaries.js\":\"753b3119143d96fb\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/summaryBatch.js\":\"49ff8f8da80cf8c6\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/surface.js\":\"2e746e4103c93801\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/threadNavigation.js\":\"0876403c162231c7\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/threads.js\":\"4c78b1070021fd2a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/ui.js\":\"aa0826e5fef99c42\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/annotations/uiStore.js\":\"5590239fb2f2ad3d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/app-intents/appIntents.js\":\"6bdb0e71a8ab5d65\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/app-intents/index.js\":\"503422bba6a23b98\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/app-update-prompt/index.js\":\"c27108e5827660f3\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/app-update-prompt/status.js\":\"397fa952e862d31f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"877021ec11383509\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/MediaBlockRenderer.js\":\"8e96b1204968f880\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/MediaDownLaneReplicator.js\":\"74819283dc3bcc14\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/MediaUploadReconciler.js\":\"010daac7d214e9b2\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/assetDownLane.js\":\"4952a73f4047797f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/assetResolver.js\":\"c5aa1d4e57dac789\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/assetUpload.js\":\"838c60febe20546d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/attachmentCleanerIO.js\":\"e5c3b5ab3c898524\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/audit/supabaseAuditIO.js\":\"a47e510b137a890d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/blobStore.js\":\"cafd54c833a5f982\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/browserMedia.js\":\"38547d6c09e08490\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/byteStore.js\":\"0eae18af1e6b2e7b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/cleanerIO.js\":\"ba1979f5341e8caa\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/cleanupAttachments.js\":\"546f340ea45a3b5b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/dataExtension.js\":\"7c55b15b01250076\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/downLane.js\":\"12dbe64a9391668c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/index.js\":\"48a9997f89a52292\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/insertImageContribution.js\":\"8bf240b52039edee\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/laneArming.js\":\"ac8d6a1c00069b0a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/laneLock.js\":\"ac8e0de2d7fea1f6\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/mediaBlock.js\":\"95e2d36f88e38203\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/mediaCapture.js\":\"c3647043387619c9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/mediaLanes.js\":\"9175941dab86991e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/mediaViewers.js\":\"606e5569d3a68501\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/mediaViewersFacet.js\":\"1f03c945ebd18b3e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/pasteCapture.js\":\"c9c26c16443fb269\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/resolver.js\":\"44e42464cf96bfe5\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/retryUploadsAction.js\":\"517863574767a505\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/storagePaths.js\":\"9120fdba95f56804\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/uploadDrain.js\":\"ce073f6ecef3e8b7\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/uploadLaneStatus.js\":\"37e0618375821e76\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/uploadReconcile.js\":\"6def82a20a64f4cb\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/uploadRecovery.js\":\"647db1901eab26ce\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/uploadStore.js\":\"bd7232c7514569d9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/attachments/useAssetObjectUrl.js\":\"7fa37cf90ecb7d51\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"e41c31b12b5e6ddd\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks-view/BacklinksViewSection.js\":\"5e1730066f5e5c05\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks-view/facet.js\":\"462b2ea5bfbe8013\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks-view/index.js\":\"214091369a454ded\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks-view/prop.js\":\"65d3ae36f8a91fce\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/BacklinkFilters.js\":\"62c7396c75a6b8b0\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"a5acf2e3099877ab\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/BlockEntry.js\":\"0a7bef5107750642\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/LinkedReferences.js\":\"5de250f5a653feb0\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"05c43c8c2e8f3a13\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/dailyNoteDefaults.js\":\"a9a155c729ea2401\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/dataExtension.js\":\"67b117be37dfdf15\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/edgeExclusions.js\":\"76ce018959d816ab\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/filterProperty.js\":\"664904bf7d1606d0\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/index.js\":\"d6809623f63229e6\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"974f2b1df98056de\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/inline-counts/applies.js\":\"ef2c95ba90f668eb\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/inline-counts/countQuery.js\":\"e3fba9f8e1aae4b1\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/inline-counts/expansionStore.js\":\"6a28d3e42a361e73\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/inline-counts/index.js\":\"c0b1e96826a6f4ce\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"ee3fe97efee3a43f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/presentationInvalidation.js\":\"b2368617c525f4fa\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/propertyEditorOverride.js\":\"9f7ae6090e6bae0c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/propertyFilter.js\":\"40810a63ca190b4a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/query.js\":\"6d6e80cece0ce774\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/resolveFilter.js\":\"4b4fac2189720242\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/sourceBatch.js\":\"02b76fea2a85ff54\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/sources.js\":\"8a197ea30ee49983\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/useBacklinks.js\":\"3aee12ebb414ce74\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"eb8aa1fe800513f9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/birthday/BirthdayCelebration.js\":\"39d5d0b36adb8287\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/birthday/BirthdayOverlay.js\":\"1b40f9c8deeb395b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/birthday/gate.js\":\"c93b04c1b908e4ff\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/birthday/index.js\":\"e77d6f770fd51bd8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/birthday/wolfTheme.js\":\"35ac4f3c48b9ce90\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/block-drag/BlockDragLayer.js\":\"701d8b7a666569e2\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/block-drag/dragController.js\":\"b3fe138b8cbcf9ac\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/block-drag/dropTarget.js\":\"d17d97f6a13712af\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/block-drag/index.js\":\"1e470cff06d37de2\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/block-drag/projection.js\":\"770ce4f92cf620e2\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/block-info/BlockMetaCard.js\":\"c0b24a32c5b2dc87\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/block-info/index.js\":\"d818cfd909bc92a6\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/block-tagging/AddTagDialog.js\":\"48b146b62b1ce424\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"3118a17e6c572845\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/block-tagging/TagNameIssueHint.js\":\"6d771386de02ab21\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/block-tagging/addTagAction.js\":\"d614c015ddb8591a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/block-tagging/appendTag.js\":\"c58ac1b0c299c29b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/block-tagging/config.js\":\"70e22d60930df248\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/block-tagging/dataExtension.js\":\"3430e2f3d0e4f122\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/block-tagging/index.js\":\"010867d43d2455e6\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/block-tagging/propertyEditorOverride.js\":\"5a1b45893005a1a0\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/breadcrumbs/BreadcrumbList.js\":\"d64b35e030e9d47b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"bd31d939e7409382\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/breadcrumbs/Breadcrumbs.js\":\"354a9c64bdd9f74e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"c6b62266e9f0c3ae\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"def5dfd6849c2fcd\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/breadcrumbs/index.js\":\"dc1a765d467df49d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"0395af589daa942a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/character-counter/CharacterCountItem.js\":\"3eaf6e2faf1afc18\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/character-counter/ProfilePropertyEditor.js\":\"6ef6f8c7b2fd33b9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/character-counter/actions.js\":\"8d0611ce2eb6d24c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/character-counter/blockType.js\":\"3fc1830b7a2f081a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/character-counter/charCount.js\":\"0aef26b1526f25fb\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/character-counter/dataExtension.js\":\"8bc8c640eb85823a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/character-counter/index.js\":\"457489420ae36907\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/character-counter/profiles.js\":\"d079e50c754ada6e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/character-counter/properties.js\":\"b27c421bce308592\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/character-counter/subtree.js\":\"2c8ad2c12899fcfc\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/character-counter/textCounts.js\":\"ac5c53724ed4889e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/colemak-keybindings/index.js\":\"8de912c52276debd\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/command-palette/CommandPalette.js\":\"dc3925290f30e9a3\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/command-palette/HeaderItem.js\":\"fb3a96edd349808d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/command-palette/context.js\":\"953d0e006960ad96\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/command-palette/index.js\":\"6c3ad28f6c045fff\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/command-palette/selection.js\":\"0f8f231981fee72c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/command-palette/toggleStore.js\":\"64230c1dfa60d5fd\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/command-palette/useCommandPaletteActions.js\":\"90e33bfac23b5d77\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/contributors/ContributorBadges.js\":\"f67f2e94c03bdb67\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/contributors/ProfilePicture.js\":\"6fffa239c371a294\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/contributors/author.js\":\"a3efcf54f14989f5\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/contributors/codeMirrorExtensions.js\":\"2656bd5d12c3101b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/contributors/dataExtension.js\":\"139578674d5dbd94\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/contributors/index.js\":\"4cfaeb4721abdca0\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/contributors/mentionAutocomplete.js\":\"3c0762dc49f36881\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/contributors/processor.js\":\"354142a9c106cabc\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/contributors/profiles.js\":\"c0ef022bd944ca65\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/contributors/queries.js\":\"78602ab05707cb59\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/contributors/schema.js\":\"31610231a6872c18\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/contributors/useCommentAuthor.js\":\"27b6c2055f15a1d5\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"4f58b31f0c0c0eec\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/cursor-follows-scroll/followOrigin.js\":\"e1fc11557607ba0d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/cursor-follows-scroll/index.js\":\"f47550a552ecacd2\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"0fc5a1a4cdcb8f3b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"920d188d5c4544f3\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/CalendarGrid.js\":\"ee2c8520b6f9706e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/DailyNotePicker.js\":\"94d6d32b511967b6\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"190c9e0a323323a5\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/DateNavDecorator.js\":\"8d93adef717f5d90\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/DateScrubOverlay.js\":\"11e73ea823491e0f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/DayPropertyControl.js\":\"4817e639b8f22b69\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/DayValueReferenceControl.js\":\"e5df8cc7b67323f4\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/HeaderItem.js\":\"ad95e39aa2e75c15\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/ReschedulePicker.js\":\"d30c4859e1a70efb\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/SpreadDatesDialog.js\":\"96dbc0ea9c3f274d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/actions.js\":\"3d62211b371ed7d2\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/blockDateAdapter.js\":\"a184549ee8d582c9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/calendar.js\":\"92a26fefbcadaca8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/dailyNotes.js\":\"0e8aaffb278243a9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/dataExtension.js\":\"c93a6c2348b20751\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/dateScrubActions.js\":\"52cc1f92a10a9ab4\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/dateScrubGesture.js\":\"63464ff291a3073f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/dateScrubGestureActions.js\":\"eeb6fbe38c9e6688\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/dateScrubRecognizer.js\":\"427af61930d51003\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/dayProperty.js\":\"3b25b14dda003da7\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"b15c5d4e233933c3\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/deletionGuard.js\":\"ba19fd5646a2a9e8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/dueQuery.js\":\"357a38365a2141ec\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/index.js\":\"8e481f4a6ddef418\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/landing.js\":\"984af06f68656f58\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/localSchema.js\":\"900eb3b54f898739\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/referenceDateAdapter.js\":\"83be7de51a9ce95b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/rescheduleAction.js\":\"a7bbfa3a896378a5\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/schema.js\":\"6c2e4678cc3b9d3f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/spreadBlockDates.js\":\"027e4bb048287f43\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/spreadDatesAction.js\":\"d52d9cfbaf581fde\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/today.js\":\"57b8f3364d5d92de\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"e7d83bc9dbd0492a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"59a3c2c1cd1c08db\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/data-integrity/audit.js\":\"8ce6f7912dc00577\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/data-integrity/auditAction.js\":\"c30239cec4d9d738\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/data-integrity/auditRanges.js\":\"8fd90aae2966e685\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/data-integrity/diagnosticsSource.js\":\"6a3f34d5334a8143\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/data-integrity/divergenceScan.js\":\"0405f202522e924b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/data-integrity/index.js\":\"3712f36e31fa32e3\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/data-integrity/propertyChildrenChecks.js\":\"a7701d44cf4cf9e1\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/data-integrity/referencesMirror.js\":\"0a840c52b10752b2\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/data-integrity/rowJson.js\":\"03fe24ac62f9fc18\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/data-integrity/schedule.js\":\"cdac577004594da9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/data-integrity/store.js\":\"d11853e06f52f391\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/db-maintenance/action.js\":\"f4b2c3f9f2631c36\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/db-maintenance/index.js\":\"27b92022c4de3a9d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/db-maintenance/plugin.js\":\"5f98b3a7edaa5844\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"f8345fc3db86970c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/db-mirror/actions.js\":\"72bc821eab619064\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/db-mirror/changeMarker.js\":\"7c22da25a18becbe\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/db-mirror/diagnostics.js\":\"7b322f9bfceb3a05\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/db-mirror/fileSystemAccess.js\":\"a6547d8a4bb037aa\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/db-mirror/filenames.js\":\"c4f48a55f48a0089\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/db-mirror/index.js\":\"95af047823941a54\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/db-mirror/mirror.js\":\"869dd4f0e1c31ee3\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/db-mirror/runLock.js\":\"6aceb8b63f1d5c03\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/db-mirror/runtimeHealth.js\":\"820d94db179e65ba\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/db-mirror/schedule.js\":\"0b39c4e94aba5777\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/db-mirror/store.js\":\"a3047d570fffab6e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/default-themes/index.js\":\"b7fe4a0df36094eb\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/default-themes/themes.js\":\"3168f7703a4a0918\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/diagnostics/facet.js\":\"2bee18686a6cd282\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/diagnostics/useDiagnostics.js\":\"e4ef70c4853a21c9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/extension-prompts/dismissals.js\":\"f59991bf143500ff\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/extension-prompts/index.js\":\"0d9d9eef573fdea4\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/extension-prompts/status.js\":\"285194be2d80f624\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/extension-prompts/store.js\":\"479dfde7dbf6e674\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"e6adc2b9ff3b7db7\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/extensions-settings/ExtensionsSettings.js\":\"d0bc9f5a48f889bf\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/extensions-settings/actions.js\":\"c8bc1a0455445c75\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/extensions-settings/config.js\":\"c788bd8aa797cd57\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/extensions-settings/dataExtension.js\":\"128861a7625aa8af\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/extensions-settings/effect.js\":\"5b2ba9d6655290ad\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/extensions-settings/index.js\":\"f7fd1a53edf0095e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/extensions-settings/propertyEditorOverride.js\":\"a169ef37cccea4f4\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/extensions-settings/useToggleTree.js\":\"8131b5a7121d43db\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/extract-type/ExtractTypeDialog.js\":\"ea25da6434c26fbf\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"dbe54adebe1b56f8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/extract-type/PropertyShapePicker.js\":\"0b844d4fbeaed4ff\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/extract-type/action.js\":\"d94df71934404749\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/extract-type/index.js\":\"382a483c10c16c90\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/find-replace/FindReplaceDialog.js\":\"05a10175101196c1\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/find-replace/HeaderItem.js\":\"5fcdb47839edcd5b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/find-replace/dataExtension.js\":\"e65b72015c581c26\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/find-replace/index.js\":\"0ab3f44498cfa957\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/find-replace/search.js\":\"ccd3596d6ec7164d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/find-replace/toggleStore.js\":\"025aa15fbb674190\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/LocationPropertyEditor.js\":\"0ee80d1bf41650b9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/MapView.js\":\"0672c9893bb2f189\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/blockTypes.js\":\"d536bc91a574399d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/codeMirrorExtensions.js\":\"85ec2d0f7357d540\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/createOrFindPlace.js\":\"eb5c6b3b1d799a30\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/currentLocation.js\":\"8bebe3cc1ac295be\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/dataExtension.js\":\"559dffb4ef1e99b7\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/geoContentDecorator.js\":\"db6ea394458dac78\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/googlePlacesClient.js\":\"c1474a1636a802cf\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/index.js\":\"f7884f15ada87dba\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/locationsPage.js\":\"ef8e976f1a5e5aa4\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/mapViewport.js\":\"e10b8fd5a6f03d4a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/pickCurrentLocation.js\":\"ec4f5ad2334f38a6\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/placeAutocomplete.js\":\"41486a204ddeaf42\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/placeNameCollision.js\":\"0ed5398826350c81\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/properties.js\":\"c19974180b60d4ee\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/propertyEditorOverrides.js\":\"f6f2cb29f83af488\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/query.js\":\"410e1ab3b30191c3\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/geo/usePlaceSearch.js\":\"f478f97be6f65e96\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"6e226038081d6980\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"689a144e8f3a2783\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"479a41323168eb40\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/grouped-backlinks/config.js\":\"f2e1173722d18e9c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/grouped-backlinks/dataExtension.js\":\"b822e91d76a46195\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/grouped-backlinks/facet.js\":\"76f491017ccd58a4\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/grouped-backlinks/grouping.js\":\"28f8714adaa0e87a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/grouped-backlinks/index.js\":\"9c568961e132d615\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"52fafe126d76a98d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/grouped-backlinks/query.js\":\"17f64d8a38084827\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/grouped-backlinks/resolveConfig.js\":\"ce180086f2a35f20\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"1d864887b52b2d1f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"17c8bb7f26695ee9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/html-document/HtmlDocumentContent.js\":\"e13edc49d632aba5\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/html-document/HtmlFrame.js\":\"6db12f3f68bfe033\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/html-document/actions.js\":\"e7e2a68a146cb345\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/html-document/blockType.js\":\"43d348ab3788b2b4\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/html-document/confirmRunScripts.js\":\"6c3395a26294f410\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/html-document/dataExtension.js\":\"fb6d162d706be621\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/html-document/frameAnnotations.js\":\"f4f584e85a765b58\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/html-document/frameDocument.js\":\"ee0398720a696395\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/html-document/frameTheme.js\":\"aad246456d750fbc\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/html-document/index.js\":\"d015df3915d36f87\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/html-document/scriptConsent.js\":\"af1b6fa975d603ff\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/html-document/sourceMap.js\":\"058f13b8dc9b30d4\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/html-document/useDocumentScripts.js\":\"90292e876a7b2d4b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/interaction-metrics/index.js\":\"fdfa83e80a3a1f88\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/interaction-metrics/record.js\":\"f528f46638a92f7c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/interaction-metrics/recordStore.js\":\"3d8e287e56226cc1\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/interaction-metrics/responsiveness.js\":\"8aa54a0e364aff11\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/interaction-metrics/schedule.js\":\"717e50dae8c18e76\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/interaction-metrics/sessionContext.js\":\"c29d0ad4926681a9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"ecdbce7678423041\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"5d8e1769cb710dcf\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/keybindings-settings/actions.js\":\"a2c5a375590fe4ed\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/keybindings-settings/config.js\":\"0e606e7f6b3e36fd\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/keybindings-settings/dataExtension.js\":\"025879e8b9e1c706\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/keybindings-settings/effect.js\":\"3bec60e2511ef91c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/keybindings-settings/index.js\":\"a570b38b64571108\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/keybindings-settings/keyCapture.js\":\"ceb96ea7d6215fe3\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/keybindings-settings/overrideStore.js\":\"d9599dacfbf5aff2\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"52567340617cbf2b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/left-sidebar/HeaderItem.js\":\"21723c4ba333e96e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/left-sidebar/LeftSidebar.js\":\"d9586b4b782cf3c9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/left-sidebar/actions.js\":\"f5e21d7db8549478\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/left-sidebar/facet.js\":\"7fd6674e002adc85\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/left-sidebar/index.js\":\"17049d53f2b9d3eb\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/left-sidebar/shortcuts.js\":\"f409681b5e3ca3e0\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/left-sidebar/toggleStore.js\":\"0fc8c407b6aedc83\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/merge-blocks/MergePicker.js\":\"782d3d7ed328330e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/merge-blocks/index.js\":\"7612bd9ed83cafd5\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/merge-blocks/mergeAction.js\":\"48968fcd5666d38f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/merge-blocks/strategy.js\":\"b64b9f16ad7a0966\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/mobile-bottom-nav/Button.js\":\"b0d2b20a83a03fe0\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"7055f7114f16208c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/mobile-bottom-nav/defaultItems.js\":\"594f110fb9ccc19c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/mobile-bottom-nav/facet.js\":\"7c4510f7e58a12f8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/mobile-bottom-nav/index.js\":\"d090711fdde30244\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"6d3fbd454358039e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/mobile-keyboard-toolbar/actions.js\":\"837a839972eadb78\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"56b2e81d38fdd6d6\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/mobile-keyboard-toolbar/facet.js\":\"7a3bc67966f602df\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/mobile-keyboard-toolbar/index.js\":\"967096c8e4d99e0c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/move-blocks/MoveDestinationPicker.js\":\"77a759a4293637d3\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/move-blocks/blockSubtreeMembership.js\":\"723ec1c37b9ebd55\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/move-blocks/contextMenuItem.js\":\"a80695c2f74e8f0d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/move-blocks/index.js\":\"8783165654e14346\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/move-blocks/moveAction.js\":\"fbe4fca90c6869ed\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/move-blocks/moveBlocks.js\":\"3115a9e415fbf1cd\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/move-blocks/selectionAfterMove.js\":\"895733183b8ee2f2\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/onboarding/TutorialBanner.js\":\"ea7e3c2b1e6b5664\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/onboarding/action.js\":\"5d3073ca42f60dad\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/onboarding/bannerDismissal.js\":\"294884b83abfaa3c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/onboarding/documents/cheatSheet.js\":\"a254f0e280f042c4\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/onboarding/index.js\":\"d555c6685ca6f629\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/onboarding/keys.js\":\"61408188685ceb52\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/onboarding/landing.js\":\"a6d5ef7c4d059e2e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/onboarding/outline.js\":\"171a8abf57500e1b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/onboarding/seed.js\":\"f82f411b46d681a5\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/perf-monitor/PerfTrendDialog.js\":\"84270071b2f980f2\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/perf-monitor/analyze.js\":\"304e67e519a0b96a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/perf-monitor/diagnosticsSource.js\":\"4d2ab0c1ff6fcd14\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/perf-monitor/index.js\":\"aaf6a9b1a603e3a6\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/perf-monitor/load.js\":\"5435f471d01da871\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/perf-monitor/monitorRun.js\":\"8d59250c34d5debf\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/perf-monitor/schedule.js\":\"e4f3302649de8568\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/perf-monitor/series.js\":\"47c64f762f013594\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/perf-monitor/store.js\":\"a7e58edaf56438ec\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/perf-monitor/trendAction.js\":\"1245a04e107ba011\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/perf-monitor/verdict.js\":\"e32d727f6e6549f6\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/plain-outliner/clickToEditAction.js\":\"1fd55a4feadb6062\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/plain-outliner/index.js\":\"1afc41db85363bcf\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/plain-outliner/interactions.js\":\"857a1d2962ff82db\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"aad816accb0f01c5\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/properties-migration/MigrationGate.js\":\"849565a07e033646\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/properties-migration/MigrationGateDialog.js\":\"06d245a394858629\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/properties-migration/action.js\":\"d5c1ca2b2a2f230c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/properties-migration/index.js\":\"9800678bf78b359b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/properties-migration/localRunMessage.js\":\"9bcf9eef0e9bf4b3\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/properties-migration/plugin.js\":\"a1dff224280fd086\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/properties-migration/progressReport.js\":\"6dbe00b3e37a6a80\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/properties-migration/sweepProgress.js\":\"05e29d68585132b1\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/property-rows/FieldRowRenderer.js\":\"5a69bf4aa832bb4c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/property-rows/ValueRowRenderer.js\":\"26a3771425697f3c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/property-rows/actions.js\":\"7d826d84117467cf\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/property-rows/autocomplete.js\":\"6d674f6eb1622b31\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/property-rows/fieldRow.js\":\"51cb745f66642267\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/property-rows/index.js\":\"f4d08cdb71a5734f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/property-rows/referenceWarning.js\":\"4128218c9bcc613f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/property-rows/valueAutocomplete.js\":\"66cd6d892a870077\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/property-rows/valueSchema.js\":\"a8d0e04b2956a636\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/quick-find/HeaderItem.js\":\"488dc57454295dcf\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/quick-find/QuickFind.js\":\"0f4950f58afaae38\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/quick-find/index.js\":\"928c092fbab70c8c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/quick-find/recents.js\":\"f4396370c17023bf\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/quick-find/resultItems.js\":\"f541ca36737e2e37\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/quick-find/selection.js\":\"ffbbca6d72802bcf\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/quick-find/toggleStore.js\":\"37b33c0eed8a9354\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/recents/HeaderItem.js\":\"92241a00f83f0867\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/recents/RecentsPageBlockRenderer.js\":\"89daaee1e7c88ae3\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/recents/grouping.js\":\"05e9cb6e1559807c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/recents/index.js\":\"3cd23b0191059c5e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/recents/target.js\":\"16bf722170c02bb3\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/codeMirrorExtensions.js\":\"d2a567257e9aadb9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/contentPrefill.js\":\"0657e610fb5a08e6\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/dataExtension.js\":\"368eaf307ac6735d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/index.js\":\"856f05f0ad5d90f2\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"f2d8218c8baab830\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/invalidation.js\":\"7752ead1909f5342\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/localSchema.js\":\"21b4a9cee4083ef2\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/markdown/blockrefs/index.js\":\"29976645e1ae1129\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"d44d78586529be12\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/markdown/index.js\":\"d0b1d1e4fc724db2\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/markdown/referenceNode.js\":\"e1c3f71370656a22\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/markdown/remark-reference-occurrences.js\":\"a013b588e18b6e2f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"1d7295b33055eeeb\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/markdown/wikilinks/index.js\":\"304f6e6082f805b2\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"b52ee19b7ed87e0b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"0bcb7655befb37d7\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/mergeRetargetProcessor.js\":\"eedaae1fe3f5c9bc\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/parseFence.js\":\"89f79ba2b2bb6b82\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/referenceParser.js\":\"83a5eca18982861b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/referenceProjection.js\":\"8d11d16ea7365f61\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/referencesProcessor.js\":\"d21bfa8637f1717c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/renameProcessor.js\":\"4040f157896ae7ac\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/references/spanReplacement.js\":\"b4d0861c63c99c60\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/rich-paste/htmlToOutline.js\":\"fe5bfc36d0a096b7\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/rich-paste/index.js\":\"b802c3757a472cf1\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/rich-paste/normalizeClipboardDom.js\":\"c74cc53047a30657\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/rich-paste/pasteDecision.js\":\"4d0af13613f60983\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/action.js\":\"ca01eae9ca80abc1\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/blockIds.js\":\"e2b40c8d8ee6196c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/content.js\":\"f7781975efc53af8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/effect.js\":\"010eddb2d2f51698\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/ids.js\":\"724eb04326a028a8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/import.js\":\"235841a9060c1811\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/index.js\":\"48a641a67ac82792\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/plan.js\":\"400600d599fa9da7\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/plugin.js\":\"0b419de5cab03157\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/promotion.js\":\"7359b2997865d010\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/properties.js\":\"8b1c327cde18cdf3\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/references.js\":\"c361f65ee763e5cf\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/report.js\":\"b9b940e73ba4583f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/roamMemo.js\":\"0e7853211ce2a5da\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/runtime.js\":\"f9cba0a38e1d45e0\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/schemaReconciliation.js\":\"ecdabd941b8ce2e8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/srsMarkers.js\":\"214a13db62b61bcc\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/todo.js\":\"45a245c1a5bc8669\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/typeCandidates.js\":\"8990649d901a0ef5\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/roam-import/types.js\":\"c602140288549e00\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/search-health/index.js\":\"8a2a39d70d00ec49\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/search-health/store.js\":\"125ec3312a45faf1\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/shortcut-help/HeaderItem.js\":\"be17089c0b41a973\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"35cc650170f7b572\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/shortcut-help/index.js\":\"95936edbac1acf6a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/shortcut-help/model.js\":\"e55578a24e8473b9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/shortcut-help/toggleStore.js\":\"62469f69cdbfcd2d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/shortcut-help/useKeyInspector.js\":\"05ef6bb36ea82822\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"49a15e51a3d92c84\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/spatial-navigation/ShellDecorator.js\":\"68231ff2cd68c4d3\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/spatial-navigation/actions.js\":\"5a39b27616773d81\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/spatial-navigation/exclusionsFacet.js\":\"f6cd38ba1d5c146b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/spatial-navigation/index.js\":\"59545b77664d4833\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/spatial-navigation/shell.js\":\"fcddc0630cefc89a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/spatial-navigation/surface.js\":\"7d9713afeb6f4b99\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/spatial-navigation/walker.js\":\"9ef611c4cf5ad4de\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-rescheduling/RescheduleToast.js\":\"5fa83ac7131ece65\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-rescheduling/dataExtension.js\":\"625c4b511842e42d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-rescheduling/index.js\":\"c48a2b31ea63d60d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-rescheduling/indicator.js\":\"01d50a3f70e2b9d6\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-rescheduling/moveSrsState.js\":\"db9a8085c8722874\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"f24e8ae7384d2872\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-rescheduling/scheduler.js\":\"a5ddd917a070484b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-rescheduling/schema.js\":\"222a8ecd48563d20\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"b742922e4163b639\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-rescheduling/srsClipboard.js\":\"8c5488707b2c518f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"64e160eb9d1650bf\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-review/DailyNoteReviewHint.js\":\"8cf9065153a5eeeb\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-review/DeckPicker.js\":\"7d4a9bc663316b72\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-review/ReviewControls.js\":\"265178bcc1768133\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-review/ReviewDeckRenderer.js\":\"188e5bc1f85e9449\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-review/ReviewSession.js\":\"b4021e8ddd22aa26\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-review/actions.js\":\"41eb6b2963fe25f8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-review/archive.js\":\"8402471bbe5c41a7\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-review/dataExtension.js\":\"4fc9b8afafff67ba\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-review/deck.js\":\"95f7e3c28275754a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-review/dueQuery.js\":\"0456b3f0c821486d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-review/gradeDecision.js\":\"20186348f6ba5d10\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-review/index.js\":\"635d31371bdec8e8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-review/keyHints.js\":\"723fa02853dd2e38\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-review/reviewCardLayout.js\":\"2294d3edfc962488\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-review/reviewProgress.js\":\"6daed86a4d650a49\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-review/schema.js\":\"b3490f28ad41cef2\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/srs-review/useDueCards.js\":\"decbf42c92eab3ee\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/startup-metrics/index.js\":\"957fca5b6de27c65\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/startup-metrics/record.js\":\"c734a5a7c6009d44\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/storage-persistence/index.js\":\"51d850c990530904\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/storage-persistence/persistenceStatus.js\":\"554856b66caac3b8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/storage-persistence/requestAction.js\":\"9a2f50d8d6e1c8bc\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/supertags/TypeChipsDecorator.js\":\"2aef3fa25f30c0ab\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/supertags/codeMirrorExtensions.js\":\"8b79d6410f963ebb\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/supertags/index.js\":\"0648ac5a71d1aefe\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/supertags/typeAutocomplete.js\":\"b5856589a81fbdf4\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"062f6c40f847a010\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/swipe-quick-actions/actions.js\":\"ee7c9e254e5abfc9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/swipe-quick-actions/anchor.js\":\"a157b7fa7050d216\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/swipe-quick-actions/events.js\":\"7911f0211a87e31a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/swipe-quick-actions/gestureActions.js\":\"bb2603855058ec0c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/swipe-quick-actions/index.js\":\"7f20d080d6917f0f\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"3c2c4cbf8e371d5a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/sync-metrics/collect.js\":\"544825816883a10a\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/sync-metrics/index.js\":\"a4df67f923125f93\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/sync-metrics/record.js\":\"98024aa4d0d34ce5\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/system-status/RejectionDialog.js\":\"a2552b6f345253e4\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/system-status/SystemStatusHeaderItem.js\":\"dff45142f8a3329d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/system-status/index.js\":\"66f177fe640dc836\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/system-status/model.js\":\"4a5df8bc2dab901e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/system-status/queueCounts.js\":\"c44528be2d1a571b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/system-status/rejectedHelpers.js\":\"459c8447e430257c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/system-status/rematerializeAction.js\":\"a3d3ac17391cac22\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/system-status/useHysteresis.js\":\"e6b8de9dac053353\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/ColumnHeaders.js\":\"136ee085b891a8a3\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/QueryUi.js\":\"b972886e2dcf8bde\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/TableLayout.js\":\"25a6c735ff8958c9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/actions.js\":\"1ad85d9bdf5e307b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/cellEdits.js\":\"e85fb57c5d52b076\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/childrenViews.js\":\"c3d22c2b69b18aa3\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/columns.js\":\"559a97ca3ea8d0a0\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/controller.js\":\"4a0227015cacffd6\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/convert.js\":\"599ecb22b847b3fb\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/dataExtension.js\":\"9d2cd1fc8359bea3\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/index.js\":\"e11b8a17e78a8ee9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/keys.js\":\"3e693a6866ab880e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/model.js\":\"7b02d86280823c5b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/query/QueryText.js\":\"27a09e149cb165b8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/query/backfill.js\":\"2dec235a4a70fed2\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/query/completion.js\":\"4c18e66f049c481c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/query/format.js\":\"b6fb71868e686587\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/query/parse.js\":\"aeb798321e729f78\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/query/queryValue.js\":\"1971dff41f6792c4\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/query/registrations.js\":\"a35cdd86fcdf005b\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/query/source.js\":\"ae7ac4ed6ac09bd9\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/registry.js\":\"299c7c9e3de34d53\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/rowGutter.js\":\"03730cdba554579d\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/rowVerbs.js\":\"da287ff24c74580c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/schema.js\":\"7ae6c9e08b506df1\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/tables/sort.js\":\"24befc5802b9c8d8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/theme-toggle/effect.js\":\"58220a97fcf06172\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/theme-toggle/index.js\":\"6fdb35cf0885afe4\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/theme-toggle/theme.js\":\"95b6e57651534988\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/todo/actions.js\":\"52cf33da24224d87\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/todo/dataExtension.js\":\"b433e0a12a435930\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/todo/index.js\":\"b67c8b4461bf431e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/todo/schema.js\":\"438c518bbf16f172\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/touch-selection/TouchSelectionLayer.js\":\"e71a849b9e202748\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/touch-selection/actions.js\":\"fcfd14411b6f24d5\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/touch-selection/defaultItems.js\":\"96e822913dfdcad8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/touch-selection/facet.js\":\"92a008beaeba33d5\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/touch-selection/holdRecognizer.js\":\"4b228e9a7d6243de\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/touch-selection/index.js\":\"ac41946b2ca6a0ba\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/update-indicator/UpdateIndicator.js\":\"afa234675cb1b769\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/update-indicator/index.js\":\"cc47a33444cc252e\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/update-indicator/loadTimes.js\":\"92e72cdc7e25c9b8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/video-player/VideoNotesRenderer.js\":\"d07ae6a8ff4122b1\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/video-player/VideoPlayerRenderer.js\":\"91b318c8b0340bdc\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/video-player/VideoTimeStamp.js\":\"2faa83229c0ba1b7\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/video-player/actions.js\":\"a088178132b3fefd\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/video-player/index.js\":\"a8102846d310b8c1\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/video-player/markdown.js\":\"b1b01cb75f485104\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/video-player/notes.js\":\"cbbc1f783c505629\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/video-player/registry.js\":\"5ae2b7f7dc5e90b8\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/video-player/remark-timestamps.js\":\"d4182998610a37dd\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/video-player/view.js\":\"173f65d18b20e141\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/vim-link-hints/LinkHints.js\":\"7f4fad9987f70b66\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/vim-link-hints/index.js\":\"292a44b7aee01c66\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/vim-link-hints/model.js\":\"97a599ef37d86b9c\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/vim-link-hints/settings.js\":\"bf5d596b9effd784\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/vim-normal-mode/actions.js\":\"142b923f905cfc57\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/vim-normal-mode/index.js\":\"d65594d317906fa3\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/vim-normal-mode/interactions.js\":\"f761d50faab65dec\",\"/knowledge-medium/pr-preview/pr-1936/src/plugins/workspace-header/index.js\":\"a2a86ff3822ed7ba\",\"/knowledge-medium/pr-preview/pr-1936/src/registerServiceWorker.js\":\"e4812996fc8fe76d\",\"/knowledge-medium/pr-preview/pr-1936/src/requestPersistentStorage.js\":\"b849847743d1ce0e\",\"/knowledge-medium/pr-preview/pr-1936/src/services/authRequestDeadline.js\":\"94c28ff51bf03371\",\"/knowledge-medium/pr-preview/pr-1936/src/services/authStorage.js\":\"d2712a89d106db63\",\"/knowledge-medium/pr-preview/pr-1936/src/services/powersync.js\":\"19789c95e302c416\",\"/knowledge-medium/pr-preview/pr-1936/src/services/supabase.js\":\"ccfeefe26f97fb48\",\"/knowledge-medium/pr-preview/pr-1936/src/services/uploadErrorClassifier.js\":\"27423e54d79d18bc\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/ActiveContexts.js\":\"a09be97d93b646ac\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/HotkeyReconciler.js\":\"75a143de12c4dc06\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/WipeLocalDataDialog.js\":\"3370d298aae9337f\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/actionDispatch.js\":\"e1a5a365852b2d36\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/actionKeyHints.js\":\"5797f63574c8e35c\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/actionRefItems.js\":\"d57cf7243ee9c583\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/applyKeybindingOverrides.js\":\"c5b00d90e78317c7\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/blockActions.js\":\"1c146a58439557f1\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/blockMergeGesture.js\":\"482a5e24adb2ab17\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/canonicalizeChord.js\":\"2e0392bbff5da02e\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/defaultContexts.js\":\"8cd1a09f19eb6185\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/defaultShortcuts.js\":\"6e27ea17e1884726\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/effectiveActions.js\":\"002aebf3fd1cb96a\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/formatChord.js\":\"daa8f9d54b6f5d5d\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/gestureAction.js\":\"debc8f36833ce303\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/gestureBinding.js\":\"8b1e905064be612a\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/holdRegistry.js\":\"7ee743903790b992\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/keybindingConflicts.js\":\"337d84c275aa6e15\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/keybindingOverrides.js\":\"ae3b46c363d617d6\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/pointerAction.js\":\"7f382ec63f72d1de\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/resolve.js\":\"c74da37236ed9bdb\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/runAction.js\":\"2e336ab84ddecb06\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/sequenceMatcher.js\":\"16a8ded45b16ad09\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/types.js\":\"5ea37f69b44b89e3\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/useActionContext.js\":\"287f32f27d5c3f25\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/useActionDiscovery.js\":\"220877eb3011c81a\",\"/knowledge-medium/pr-preview/pr-1936/src/shortcuts/utils.js\":\"649bc15653108aab\",\"/knowledge-medium/pr-preview/pr-1936/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1936/src/sw/bootStore.js\":\"2e4bd6a15cdba093\",\"/knowledge-medium/pr-preview/pr-1936/src/sw/previewDatabases.js\":\"22104c6c576e71c5\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/byteTransform.js\":\"089df1ff23c0ceee\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/attachmentCleaner.js\":\"566b3934a6933d65\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/bundle/attachmentParts.js\":\"89a5936a3821c1ef\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/bundle/bundleParts.js\":\"c8712fb443e8a811\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/bundle/bundleRecord.js\":\"5ceea621d86af6ad\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/bundle/manifest.js\":\"836c7f64283bf42c\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/bundle/takeBundle.js\":\"c4c51ab2a8305818\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/bundle/verifyBundle.js\":\"eca015a1389c6be9\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/cleaningStage.js\":\"33c7cbaa639d7872\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/conversionKey.js\":\"16d3c4b21967eda6\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/conversionServer.js\":\"70b3503c654acf2f\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/flip.js\":\"69dc2f8700d3bf75\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/flipAttempts.js\":\"bda236ff81a2a958\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/pages.js\":\"a7ef044562ccd69e\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/preflight.js\":\"a8a3ae4088550099\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/reseal.js\":\"f575ab7e4a47eac4\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/runConversion.js\":\"998b3e6840503704\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/runLock.js\":\"1a3ed5f37912c95b\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/sealing.js\":\"9bbd78be7854a363\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/sealingStage.js\":\"42980423bf8f73d5\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/stage.js\":\"da11f378944e46fc\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/conversion/verifyReseal.js\":\"53034166aa7a82de\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/crypto/aad.js\":\"de9cde96827306c7\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/crypto/aead.js\":\"426620977ca17bed\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/crypto/base32.js\":\"f5570dc9fd322d99\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/crypto/base64url.js\":\"851bc4b7e36cdaab\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/crypto/binaryEnvelope.js\":\"f5b1f9e112bb25d8\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/crypto/byteAead.js\":\"729004d65ffd8fd9\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/crypto/canary.js\":\"6b904334714fc306\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/crypto/contentHash.js\":\"7483c6ea5305190e\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/crypto/contentKey.js\":\"afcfe15c6c0f0e9d\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/crypto/derivedIdNamespace.js\":\"420adfcd32fedfc7\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/crypto/envelope.js\":\"e344daf00361bd85\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/crypto/hex.js\":\"353d520156b01715\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/crypto/sha256Hex.js\":\"972639fce4d616e1\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/crypto/workspaceKey.js\":\"5fb9d80227f11b4c\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/keys/conversionState.js\":\"89ad430008e76ee4\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/keys/flows/createEncryptedWorkspace.js\":\"dd6a1fff70229e5e\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/keys/flows/pastedKey.js\":\"4f0d7db49b35a54c\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"ca9cac2f4104c8a4\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/keys/flows/upgradeWorkspacePin.js\":\"ba66b1be33d05cbb\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/keys/keyStore.js\":\"cff63ba3551b60a0\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/keys/mintWorkspaceKey.js\":\"c7226b00c682a6b6\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/keys/modePin.js\":\"2e3e8a72fb3cfceb\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/keys/openWorkspaceKeys.js\":\"adc1db2dddc6a6f5\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/keys/resolveWorkspaceEntry.js\":\"ffe2a1f6b2ef5f2d\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/keys/resolver.js\":\"e67cef4eda71c059\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/keys/workspaceAccess.js\":\"d2d5e57803c7458d\",\"/knowledge-medium/pr-preview/pr-1936/src/sync/transform.js\":\"fddedb7bd8ed3b14\",\"/knowledge-medium/pr-preview/pr-1936/src/themeBootDefaults.js\":\"097822ec40cefa3a\",\"/knowledge-medium/pr-preview/pr-1936/src/types.js\":\"978803769daf1e29\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/ClientLocalSettings.js\":\"8953c719b93a11aa\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/abortableSleep.js\":\"b026246e65640d88\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/array.js\":\"6889fea1b9307dd1\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/backlinkAutocomplete.js\":\"3bd0447525695373\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/blockCrumbs.js\":\"3a17106a9a57acb2\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/blockrefAutocomplete.js\":\"1a758a95799c1221\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/cadencedIdleJob.js\":\"ce7601f4e1f7206c\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/callbackSet.js\":\"cf94b90c39bf6cb2\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/clientId.js\":\"71cf18616f3c5aa5\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/codemirror.js\":\"3be435b28d5fcd9c\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/codemirrorCompletion.js\":\"7c7d02fefd7744f4\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/copy.js\":\"5320737f6b9884d0\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/dailyPage.js\":\"2c3650cc8aa285c8\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/dbForensics.js\":\"982b17b767b3dd2b\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/dbForensicsHooks.js\":\"c782dc48f2d34d25\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/deleteBlockThroughUi.js\":\"9a20afe0a8c5571a\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/dialogs.js\":\"20d4be32b4750230\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/dom.js\":\"a3fed7b42a3e2fe0\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/downloadBlob.js\":\"f5dd3c96db7047b5\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/drawnWalk.js\":\"41536090083d8ed4\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/exportSqliteDb.js\":\"b04e81d04d706ad1\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/fileSystemAccess.js\":\"59441e0e869551af\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/flipSlide.js\":\"7e43edd7070e944c\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/fnv1a.js\":\"354ed36735bd4e36\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/formatBytes.js\":\"32882b87bdd27b3c\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/fuzzyRank.js\":\"943f7bfdcf58bbb6\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/idbKeyedStore.js\":\"86e59975dd5acc75\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/idleCallbackPolyfill.js\":\"65bb6df372b99fef\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/keyboardAwareScroll.js\":\"f0eb0c54fb879574\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/keyboardViewport.js\":\"3d2fa77f755f1619\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/lastWorkspace.js\":\"cd0b0d4623c261c7\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/layoutColumns.js\":\"6e21c2c3fb3be7c9\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/layoutSessionDom.js\":\"54d9f37d15afd998\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/layoutSessionId.js\":\"016aa28d0486fa48\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/linkClickGestures.js\":\"1db1e8faf4234191\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/linkTargetAutocomplete.js\":\"d39f2ebacfa686c5\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/localDbCorruption.js\":\"94e9a80edd107f52\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/localDbRecovery.js\":\"a3e06210c679905d\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/markdownParser.js\":\"972770197d5d129b\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/memoize.js\":\"98ba0ab1f751f3b4\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/nameFieldCommit.js\":\"29daff6c65c562ae\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/nameList.js\":\"4c8e591ad5631a24\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/navigation.js\":\"d1c045a7832670fe\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/omnilinerNamespace.js\":\"b25dbddbcded7421\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/opfsPageScan.js\":\"3d6c729e0e070127\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/panelClearance.js\":\"3e703f386bbe9dbd\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/panelHistory.js\":\"8500fd543d9c50ea\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/panelLanes.js\":\"3da3c2729756833a\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/panelLayoutProjection.js\":\"bc053c87e7651b01\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/panelScrollAnchor.js\":\"d696b35191962756\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/panelUrlFlags.js\":\"fb2b7edc72ab9b46\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/platform.js\":\"c4243b1d6feacec4\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/pluralize.js\":\"4a0f4867867eec54\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/propertyCreation.js\":\"7cbbff0aa7d52d28\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/propertyNavigation.js\":\"6e9f66202e1a5e62\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/propertyValueContext.js\":\"9827b28e79733a89\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/react.js\":\"f5f635b481462104\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/relativeDate.js\":\"7440e5ae39f75826\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/relativeTime.js\":\"e897b3172cfdc207\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/renderScope.js\":\"17adb2c0ef42deda\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/resolvedThenable.js\":\"61946b9f4099df97\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/routing.js\":\"3f277cdaf7d8eb4d\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/safeMode.js\":\"6d3687d7c5f331b3\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/scheduleIdle.js\":\"2ee56e2ecba759c2\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/screenWakeLock.js\":\"eb8a700651804918\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/selection.js\":\"6c60e501b1a8ed9f\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/softKeyboardGrab.js\":\"f7978bfd0defaf2b\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/startupTimeline.js\":\"b9e0a4dccf9e725e\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/state.js\":\"e5fc8b7c3d5090c8\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/string.js\":\"a0e4ff828eb1c8a3\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/surfaceZoom.js\":\"713a654a52e20efa\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/time.js\":\"083c56f67cf464b1\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/toast.js\":\"b0a4f87f47fda22f\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/toggleStore.js\":\"f110c330288ff72e\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/untilStopped.js\":\"dc0b4706b13bb2f6\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/userActivity.js\":\"170983ca5301ae5c\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/viewTransition.js\":\"aeb86303d21a380f\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/viewport.js\":\"4c8e304db69b02cd\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/webLock.js\":\"1dcae1c171add657\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/workspaceRecovery.js\":\"b2bc0f3307bf5ab8\",\"/knowledge-medium/pr-preview/pr-1936/src/utils/workspaceSnapshotStore.js\":\"393df22084b4281b\",\"/knowledge-medium/pr-preview/pr-1936/src/vendor/react-compiler-runtime.js\":\"ebad726642d9d100\",\"/knowledge-medium/pr-preview/pr-1936/src/vendor/react-dom-client.js\":\"a1da61515539204f\",\"/knowledge-medium/pr-preview/pr-1936/src/vendor/react-dom-server-edge.js\":\"4bd81dc4dcb5f21d\",\"/knowledge-medium/pr-preview/pr-1936/src/vendor/react-dom-server.js\":\"44970ec860faca26\",\"/knowledge-medium/pr-preview/pr-1936/src/vendor/react-dom-static-edge.js\":\"503d5f83961caafc\",\"/knowledge-medium/pr-preview/pr-1936/src/vendor/react-dom-static.js\":\"8c806da7c6957056\",\"/knowledge-medium/pr-preview/pr-1936/src/vendor/react-dom-test-utils.js\":\"c6b5799e99c21bbe\",\"/knowledge-medium/pr-preview/pr-1936/src/vendor/react-dom.js\":\"2d3daeb2888374db\",\"/knowledge-medium/pr-preview/pr-1936/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1936/src/vendor/react-jsx-runtime.js\":\"65ff9fc21653b012\",\"/knowledge-medium/pr-preview/pr-1936/src/vendor/react.js\":\"537104ff09285038\",\"/knowledge-medium/pr-preview/pr-1936/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1936/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1936/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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
